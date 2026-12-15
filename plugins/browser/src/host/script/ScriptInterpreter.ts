import type {
    AnyNode,
    AssignmentExpression,
    BinaryExpression,
    CallExpression,
    Expression,
    ForOfStatement,
    Identifier,
    IfStatement,
    Literal,
    LogicalExpression,
    MemberExpression,
    Node,
    ObjectExpression,
    Statement,
    TemplateLiteral,
    UpdateExpression,
} from "acorn";
import {
    type CheckedScript,
    FORBIDDEN_PROPERTIES,
    fixedText,
    PARAMS_NAME,
} from "./ScriptLanguage.js";
import { callMethod, SCRIPT_METHODS } from "./ScriptMethods.js";

/**
 * A secret the script can pass on but never read: `secret("password")`,
 * `ask_code(…)`. Every operation on it except passing it to a host
 * function fails, so its value can never reach a text, a comparison or
 * the result.
 */
export class SecretRef {
    constructor(
        /** The variable whose value the driver inserts (`%name%`). */
        readonly variable: string,
    ) {}
}

/** A value a script works with. Objects have no prototype. */
export type ScriptValue =
    | string
    | number
    | boolean
    | null
    | undefined
    | SecretRef
    | readonly ScriptValue[]
    | ScriptObject;

/** A plain data object (created with `Object.create(null)`). */
export interface ScriptObject {
    readonly [key: string]: ScriptValue;
}

/** What a host function learns about its call. */
export interface CallSite {
    readonly name: string;
    readonly line: number;
    /** The fixed text of the first argument, when it is written as one (cacheable target). */
    readonly fixedTarget?: string;
}

/** A function the script can call. */
export type HostFunction = (args: readonly ScriptValue[], site: CallSite) => Promise<ScriptValue>;

/** Limits that keep a script from running away. */
export interface ScriptLimits {
    /** Evaluated nodes. */
    readonly steps: number;
    /** Calls of host functions. */
    readonly calls: number;
    readonly stringLength: number;
    readonly arrayLength: number;
}

/** Default limits. */
export const DEFAULT_LIMITS: ScriptLimits = {
    steps: 100_000,
    calls: 1000,
    stringLength: 100_000,
    arrayLength: 10_000,
};

/** A problem while running a script, with its line. */
export class ScriptRuntimeError extends Error {
    override readonly name = "ScriptRuntimeError";

    constructor(
        readonly line: number,
        message: string,
        options?: { readonly cause?: unknown },
    ) {
        super(`line ${line}: ${message}`, options);
    }
}

/** Raised by `fail("…")`: the script itself says the run failed. */
export class ScriptFailed extends Error {
    override readonly name = "ScriptFailed";
    /** Line of the fail(…) call, set by the interpreter. */
    line: number | undefined;
}

/** The run was stopped from outside. */
export class ScriptAborted extends Error {
    override readonly name = "ScriptAborted";
}

/** Input of {@link interpretScript}. */
export interface InterpretInput {
    readonly script: CheckedScript;
    readonly functions: ReadonlyMap<string, HostFunction>;
    readonly params: Readonly<Record<string, string>>;
    readonly limits?: Partial<ScriptLimits>;
    readonly signal?: AbortSignal;
    /** A block was entered (coverage). */
    readonly onBranch?: (branchId: string) => void;
}

/** What a finished script gave back. */
export interface InterpretResult {
    /** The text of `return`, or undefined when the script ended without one. */
    readonly result?: string;
}

/** How a statement ended. */
type Completion =
    | { readonly type: "normal" }
    | { readonly type: "break" }
    | { readonly type: "continue" }
    | { readonly type: "return"; readonly value: string };

const NORMAL: Completion = { type: "normal" };

/** A variable in a scope. */
interface Binding {
    value: ScriptValue;
    readonly isConst: boolean;
}

/** Marks an optional chain that hit null / undefined. */
const SHORT_CIRCUIT = Symbol("short-circuit");

/**
 * Run a checked script. The tree is walked here; nothing of it is ever
 * evaluated as JavaScript.
 *
 * @param input Script, host functions, parameters, limits.
 * @returns The result text.
 * @throws {ScriptRuntimeError} On a runtime problem (with line; host errors as `cause`).
 * @throws {ScriptFailed} When the script calls fail(…).
 * @throws {ScriptAborted} When the signal aborts.
 */
export async function interpretScript(input: InterpretInput): Promise<InterpretResult> {
    const interpreter = new Interpreter(input);
    const completion = await interpreter.run();
    return completion.type === "return" ? { result: completion.value } : {};
}

/** Tree-walking evaluator. */
class Interpreter {
    private readonly limits: ScriptLimits;
    private readonly scopes: Map<string, Binding>[] = [new Map()];
    private readonly params: ScriptObject;
    private steps = 0;
    private calls = 0;

    constructor(private readonly input: InterpretInput) {
        this.limits = { ...DEFAULT_LIMITS, ...input.limits };
        const params = Object.create(null) as Record<string, ScriptValue>;
        for (const [name, value] of Object.entries(input.params)) {
            params[name] = value;
        }
        this.params = Object.freeze(params);
    }

    async run(): Promise<Completion> {
        return this.statements(this.input.script.program.body as Statement[]);
    }

    private tick(node: Node): void {
        this.steps += 1;
        if (this.steps > this.limits.steps) {
            throw new ScriptRuntimeError(
                line(node),
                `the script took more than ${this.limits.steps} steps`,
            );
        }
        if (this.input.signal?.aborted) {
            throw new ScriptAborted("stopped");
        }
    }

    private async statements(list: readonly Statement[]): Promise<Completion> {
        for (const statement of list) {
            const completion = await this.statement(statement);
            if (completion.type !== "normal") {
                return completion;
            }
        }
        return NORMAL;
    }

    private async scoped(run: () => Promise<Completion>): Promise<Completion> {
        this.scopes.push(new Map());
        try {
            return await run();
        } finally {
            this.scopes.pop();
        }
    }

    private async block(node: Statement): Promise<Completion> {
        return this.scoped(() =>
            node.type === "BlockStatement" ? this.statements(node.body) : this.statement(node),
        );
    }

    private async statement(node: Statement): Promise<Completion> {
        this.tick(node);
        switch (node.type) {
            case "VariableDeclaration": {
                const declaration = node.declarations[0];
                if (declaration === undefined || declaration.id.type !== "Identifier") {
                    throw new ScriptRuntimeError(line(node), "invalid declaration");
                }
                const value = declaration.init
                    ? await this.expression(declaration.init)
                    : undefined;
                this.scopes[this.scopes.length - 1]?.set(declaration.id.name, {
                    value,
                    isConst: node.kind === "const",
                });
                return NORMAL;
            }
            case "ExpressionStatement":
                await this.expression(node.expression);
                return NORMAL;
            case "IfStatement":
                return this.ifStatement(node);
            case "ForOfStatement":
                return this.forOf(node);
            case "BlockStatement":
                return this.scoped(() => this.statements(node.body));
            case "BreakStatement":
                return { type: "break" };
            case "ContinueStatement":
                return { type: "continue" };
            case "ReturnStatement": {
                const value = node.argument ? await this.expression(node.argument) : undefined;
                if (value instanceof SecretRef) {
                    throw new ScriptRuntimeError(line(node), "a secret cannot be returned");
                }
                if (typeof value !== "string") {
                    throw new ScriptRuntimeError(
                        line(node),
                        `return needs a text, got ${describe(value)} (build one with a template, e.g. \`${"$"}{json(data)}\`)`,
                    );
                }
                return { type: "return", value };
            }
            case "EmptyStatement":
                return NORMAL;
            default:
                throw new ScriptRuntimeError(line(node), `${node.type} is not available`);
        }
    }

    private async ifStatement(node: IfStatement): Promise<Completion> {
        if (truthy(await this.expression(node.test), node)) {
            this.input.onBranch?.(String(node.consequent.start));
            return this.block(node.consequent);
        }
        if (!node.alternate) {
            return NORMAL;
        }
        if (node.alternate.type === "IfStatement") {
            return this.ifStatement(node.alternate);
        }
        this.input.onBranch?.(String(node.alternate.start));
        return this.block(node.alternate);
    }

    private async forOf(node: ForOfStatement): Promise<Completion> {
        const list = await this.expression(node.right as Expression);
        if (!Array.isArray(list)) {
            throw new ScriptRuntimeError(line(node), `for…of needs a list, got ${describe(list)}`);
        }
        const declaration = node.left.type === "VariableDeclaration" ? node.left : undefined;
        const id = declaration?.declarations[0]?.id;
        if (id?.type !== "Identifier") {
            throw new ScriptRuntimeError(line(node), "invalid loop variable");
        }
        for (const item of [...(list as readonly ScriptValue[])]) {
            this.input.onBranch?.(String(node.body.start));
            const completion = await this.scoped(async () => {
                this.scopes[this.scopes.length - 1]?.set(id.name, {
                    value: item,
                    isConst: declaration?.kind === "const",
                });
                return node.body.type === "BlockStatement"
                    ? this.statements(node.body.body)
                    : this.statement(node.body);
            });
            if (completion.type === "break") {
                break;
            }
            if (completion.type === "return") {
                return completion;
            }
        }
        return NORMAL;
    }

    private lookup(name: string, node: Node): Binding {
        for (let index = this.scopes.length - 1; index >= 0; index -= 1) {
            const binding = this.scopes[index]?.get(name);
            if (binding !== undefined) {
                return binding;
            }
        }
        throw new ScriptRuntimeError(line(node), `"${name}" is not declared`);
    }

    private async expression(node: Expression | Node): Promise<ScriptValue> {
        const value = await this.evaluate(node);
        return value === SHORT_CIRCUIT ? undefined : value;
    }

    private async evaluate(input: Expression | Node): Promise<ScriptValue | typeof SHORT_CIRCUIT> {
        this.tick(input);
        const node = input as AnyNode;
        switch (node.type) {
            case "Literal": {
                const value = (node as Literal).value;
                if (
                    value === null ||
                    typeof value === "string" ||
                    typeof value === "number" ||
                    typeof value === "boolean"
                ) {
                    return value;
                }
                throw new ScriptRuntimeError(line(node), "this literal is not available");
            }
            case "TemplateLiteral":
                return this.template(node as TemplateLiteral);
            case "Identifier": {
                const name = (node as Identifier).name;
                if (name === PARAMS_NAME) {
                    return this.params;
                }
                return this.lookup(name, node).value;
            }
            case "ArrayExpression": {
                const values: ScriptValue[] = [];
                for (const element of node.elements) {
                    if (element === null || element.type === "SpreadElement") {
                        throw new ScriptRuntimeError(line(node), "invalid array");
                    }
                    values.push(await this.expression(element));
                }
                return this.checkedArray(values, node);
            }
            case "ObjectExpression":
                return this.object(node as ObjectExpression);
            case "BinaryExpression":
                return this.binary(node as BinaryExpression);
            case "LogicalExpression":
                return this.logical(node as LogicalExpression);
            case "UnaryExpression": {
                const value = await this.expression(node.argument);
                if (node.operator === "!") {
                    return !truthy(value, node);
                }
                if (node.operator === "-" && typeof value === "number") {
                    return -value;
                }
                throw new ScriptRuntimeError(
                    line(node),
                    `cannot apply ${node.operator} to ${describe(value)}`,
                );
            }
            case "ConditionalExpression":
                return truthy(await this.expression(node.test), node)
                    ? this.expression(node.consequent)
                    : this.expression(node.alternate);
            case "AssignmentExpression":
                return this.assign(node as AssignmentExpression);
            case "UpdateExpression":
                return this.update(node as UpdateExpression);
            case "MemberExpression":
                return this.member(node as MemberExpression);
            case "ChainExpression":
                return this.expression(node.expression);
            case "CallExpression":
                return this.call(node as CallExpression);
            default:
                throw new ScriptRuntimeError(line(node), `${node.type} is not available`);
        }
    }

    private async template(node: TemplateLiteral): Promise<string> {
        let text = "";
        for (let index = 0; index < node.quasis.length; index += 1) {
            text += node.quasis[index]?.value.cooked ?? "";
            const expression = node.expressions[index];
            if (expression !== undefined) {
                text += toText(await this.expression(expression), node);
            }
        }
        return this.checkedString(text, node);
    }

    private async object(node: ObjectExpression): Promise<ScriptObject> {
        const result = Object.create(null) as Record<string, ScriptValue>;
        for (const property of node.properties) {
            if (property.type !== "Property" || property.computed) {
                throw new ScriptRuntimeError(line(node), "invalid object");
            }
            const key =
                property.key.type === "Identifier"
                    ? property.key.name
                    : String((property.key as Literal).value);
            if (FORBIDDEN_PROPERTIES.has(key)) {
                throw new ScriptRuntimeError(line(property), `the key ${key} is not available`);
            }
            result[key] = await this.expression(property.value);
        }
        return result;
    }

    private async binary(node: BinaryExpression): Promise<ScriptValue> {
        const left = await this.expression(node.left);
        const right = await this.expression(node.right);
        if (left instanceof SecretRef || right instanceof SecretRef) {
            throw new ScriptRuntimeError(line(node), "a secret cannot be read or combined");
        }
        switch (node.operator) {
            case "===":
                return left === right;
            case "!==":
                return left !== right;
            case "+":
                if (typeof left === "number" && typeof right === "number") {
                    return left + right;
                }
                if (typeof left === "string" || typeof right === "string") {
                    return this.checkedString(toText(left, node) + toText(right, node), node);
                }
                throw new ScriptRuntimeError(
                    line(node),
                    `cannot add ${describe(left)} and ${describe(right)}`,
                );
            case "-":
            case "*":
            case "/":
            case "%": {
                if (typeof left !== "number" || typeof right !== "number") {
                    throw new ScriptRuntimeError(
                        line(node),
                        `${node.operator} needs numbers, got ${describe(left)} and ${describe(right)} (number(text) converts)`,
                    );
                }
                return node.operator === "-"
                    ? left - right
                    : node.operator === "*"
                      ? left * right
                      : node.operator === "/"
                        ? left / right
                        : left % right;
            }
            case "<":
            case "<=":
            case ">":
            case ">=": {
                const isComparable =
                    (typeof left === "number" && typeof right === "number") ||
                    (typeof left === "string" && typeof right === "string");
                if (!isComparable) {
                    throw new ScriptRuntimeError(
                        line(node),
                        `${node.operator} compares two numbers or two texts, got ${describe(left)} and ${describe(right)}`,
                    );
                }
                const a = left as number | string;
                const b = right as number | string;
                return node.operator === "<"
                    ? a < b
                    : node.operator === "<="
                      ? a <= b
                      : node.operator === ">"
                        ? a > b
                        : a >= b;
            }
            default:
                throw new ScriptRuntimeError(
                    line(node),
                    `the operator ${node.operator} is not available`,
                );
        }
    }

    private async logical(node: LogicalExpression): Promise<ScriptValue> {
        const left = await this.expression(node.left);
        switch (node.operator) {
            case "&&":
                return truthy(left, node) ? this.expression(node.right) : left;
            case "||":
                return truthy(left, node) ? left : this.expression(node.right);
            default:
                return left === null || left === undefined ? this.expression(node.right) : left;
        }
    }

    private async assign(node: AssignmentExpression): Promise<ScriptValue> {
        if (node.left.type !== "Identifier") {
            throw new ScriptRuntimeError(line(node), "only variables can be changed");
        }
        const binding = this.writable(node.left);
        const right = await this.expression(node.right);
        if (node.operator === "=") {
            binding.value = right;
            return right;
        }
        const current = binding.value;
        if (current instanceof SecretRef || right instanceof SecretRef) {
            throw new ScriptRuntimeError(line(node), "a secret cannot be read or combined");
        }
        let next: ScriptValue;
        if (node.operator === "+=") {
            if (typeof current === "number" && typeof right === "number") {
                next = current + right;
            } else if (typeof current === "string" || typeof right === "string") {
                next = this.checkedString(toText(current, node) + toText(right, node), node);
            } else {
                throw new ScriptRuntimeError(
                    line(node),
                    `cannot add ${describe(current)} and ${describe(right)}`,
                );
            }
        } else if (
            node.operator === "-=" &&
            typeof current === "number" &&
            typeof right === "number"
        ) {
            next = current - right;
        } else {
            throw new ScriptRuntimeError(line(node), `${node.operator} needs numbers`);
        }
        binding.value = next;
        return next;
    }

    private async update(node: UpdateExpression): Promise<ScriptValue> {
        if (node.argument.type !== "Identifier") {
            throw new ScriptRuntimeError(line(node), "only variables can be changed");
        }
        const binding = this.writable(node.argument);
        const current = binding.value;
        if (typeof current !== "number") {
            throw new ScriptRuntimeError(
                line(node),
                `${node.operator} needs a number, got ${describe(current)}`,
            );
        }
        binding.value = node.operator === "++" ? current + 1 : current - 1;
        return node.prefix ? binding.value : current;
    }

    private writable(node: Identifier): Binding {
        const binding = this.lookup(node.name, node);
        if (binding.isConst) {
            throw new ScriptRuntimeError(line(node), `"${node.name}" is a const`);
        }
        return binding;
    }

    private async member(node: MemberExpression): Promise<ScriptValue | typeof SHORT_CIRCUIT> {
        const object = await this.evaluate(node.object as Expression);
        if (object === SHORT_CIRCUIT) {
            return SHORT_CIRCUIT;
        }
        if (object === null || object === undefined) {
            if (node.optional) {
                return SHORT_CIRCUIT;
            }
            throw new ScriptRuntimeError(
                line(node),
                `cannot read a property of ${describe(object)} (use ?. when it may be missing)`,
            );
        }
        let key: ScriptValue;
        if (node.computed) {
            key = await this.expression(node.property as Expression);
        } else if (node.property.type === "Identifier") {
            key = node.property.name;
        } else {
            throw new ScriptRuntimeError(line(node), "invalid property");
        }
        return readProperty(object, key, node);
    }

    private async call(node: CallExpression): Promise<ScriptValue> {
        if (node.callee.type === "MemberExpression") {
            return this.methodCall(node, node.callee);
        }
        if (node.callee.type !== "Identifier") {
            throw new ScriptRuntimeError(line(node), "only the built-in functions can be called");
        }
        const name = node.callee.name;
        const fn = this.input.functions.get(name);
        if (fn === undefined) {
            throw new ScriptRuntimeError(line(node), `there is no function ${name}`);
        }
        const args: ScriptValue[] = [];
        for (const argument of node.arguments) {
            if (argument.type === "SpreadElement") {
                throw new ScriptRuntimeError(line(node), "spread is not available");
            }
            args.push(await this.expression(argument));
        }
        this.calls += 1;
        if (this.calls > this.limits.calls) {
            throw new ScriptRuntimeError(
                line(node),
                `the script made more than ${this.limits.calls} calls`,
            );
        }
        if (this.input.signal?.aborted) {
            throw new ScriptAborted("stopped");
        }
        const fixedTarget = fixedText(node.arguments[0]);
        try {
            const result = await fn(args, {
                name,
                line: line(node),
                ...(fixedTarget === undefined ? {} : { fixedTarget }),
            });
            return this.imported(result, node);
        } catch (error) {
            if (error instanceof ScriptFailed) {
                error.line ??= line(node);
                throw error;
            }
            if (error instanceof ScriptRuntimeError || error instanceof ScriptAborted) {
                throw error;
            }
            throw new ScriptRuntimeError(
                line(node),
                `${name}: ${error instanceof Error ? error.message : String(error)}`,
                {
                    cause: error,
                },
            );
        }
    }

    /**
     * `value.method(…)`: the interpreter's own method of that name
     * (`ScriptMethods.ts`), never a JavaScript one.
     */
    private async methodCall(node: CallExpression, callee: MemberExpression): Promise<ScriptValue> {
        if (callee.computed || callee.property.type !== "Identifier") {
            throw new ScriptRuntimeError(line(node), "call a method by its name");
        }
        const receiver = await this.expression(callee.object as Expression);
        const args: ScriptValue[] = [];
        for (const argument of node.arguments) {
            if (argument.type === "SpreadElement") {
                throw new ScriptRuntimeError(line(node), "spread is not available");
            }
            args.push(await this.expression(argument));
        }
        if (receiver instanceof SecretRef || args.some((arg) => arg instanceof SecretRef)) {
            throw new ScriptRuntimeError(line(node), "a secret cannot be read or combined");
        }
        let result: ScriptValue;
        try {
            result = callMethod(receiver, callee.property.name, args);
        } catch (error) {
            throw new ScriptRuntimeError(
                line(node),
                error instanceof Error ? error.message : String(error),
            );
        }
        if (Array.isArray(receiver)) {
            this.checkedArray(receiver, node);
        }
        return this.imported(result, node);
    }

    /** A host result as a script value: checked sizes, prototype-free copies. */
    private imported(value: ScriptValue, node: Node): ScriptValue {
        if (typeof value === "string") {
            return this.checkedString(value, node);
        }
        if (Array.isArray(value)) {
            return this.checkedArray(value, node);
        }
        return value;
    }

    private checkedString(text: string, node: Node): string {
        if (text.length > this.limits.stringLength) {
            throw new ScriptRuntimeError(
                line(node),
                `a text grew beyond ${this.limits.stringLength} characters`,
            );
        }
        return text;
    }

    private checkedArray(values: readonly ScriptValue[], node: Node): readonly ScriptValue[] {
        if (values.length > this.limits.arrayLength) {
            throw new ScriptRuntimeError(
                line(node),
                `a list grew beyond ${this.limits.arrayLength} entries`,
            );
        }
        return values;
    }
}

/**
 * Read a property of a script value: own data of objects, index and
 * length of lists and texts — nothing reachable through a prototype.
 *
 * @param object The value.
 * @param key Property name or index.
 * @param node For the line.
 * @returns The value, undefined when absent.
 */
function readProperty(object: ScriptValue, key: ScriptValue, node: Node): ScriptValue {
    if (object instanceof SecretRef) {
        throw new ScriptRuntimeError(line(node), "a secret cannot be read");
    }
    if (typeof key !== "string" && typeof key !== "number") {
        throw new ScriptRuntimeError(
            line(node),
            `a property name must be a text or number, got ${describe(key)}`,
        );
    }
    const name = String(key);
    if (FORBIDDEN_PROPERTIES.has(name)) {
        throw new ScriptRuntimeError(line(node), `the property ${name} is not available`);
    }
    if (typeof object === "string" || Array.isArray(object)) {
        const list = object as string | readonly ScriptValue[];
        if (name === "length") {
            return list.length;
        }
        if (/^(0|[1-9]\d*)$/.test(name)) {
            return list[Number(name)];
        }
        throw new ScriptRuntimeError(
            line(node),
            `${typeof object === "string" ? "a text" : "a list"} has only .length, [index] and a few methods (${SCRIPT_METHODS.filter(
                (method) => method.on === (typeof object === "string" ? "text" : "list"),
            )
                .map((method) => `${method.name}()`)
                .join(", ")})`,
        );
    }
    if (typeof object === "object" && object !== null) {
        return Object.hasOwn(object, name) ? (object as ScriptObject)[name] : undefined;
    }
    throw new ScriptRuntimeError(line(node), `cannot read .${name} of ${describe(object)}`);
}

/**
 * JavaScript truthiness for script values (secrets refused).
 *
 * @param value Value.
 * @param node For the line.
 * @returns Whether it counts as true.
 */
function truthy(value: ScriptValue, node: Node): boolean {
    if (value instanceof SecretRef) {
        throw new ScriptRuntimeError(line(node), "a secret cannot be tested");
    }
    return Boolean(value);
}

/**
 * A value inside a text (`+`, template): primitives only.
 *
 * @param value Value.
 * @param node For the line.
 * @returns Its text.
 */
function toText(value: ScriptValue, node: Node): string {
    if (value instanceof SecretRef) {
        throw new ScriptRuntimeError(line(node), "a secret cannot become part of a text");
    }
    if (value !== null && typeof value === "object") {
        throw new ScriptRuntimeError(
            line(node),
            `cannot put ${describe(value)} into a text; use json(value)`,
        );
    }
    return String(value);
}

/**
 * A value's kind in words (error messages).
 *
 * @param value Value.
 * @returns E.g. "a list", "null".
 */
export function describe(value: unknown): string {
    if (value === null) {
        return "null";
    }
    if (value === undefined) {
        return "nothing (undefined)";
    }
    if (value instanceof SecretRef) {
        return "a secret";
    }
    if (Array.isArray(value)) {
        return "a list";
    }
    if (typeof value === "object") {
        return "an object";
    }
    return `a ${typeof value === "string" ? "text" : typeof value}`;
}

/**
 * The line a node starts on.
 *
 * @param node Node.
 * @returns 1-based line.
 */
function line(node: Node): number {
    return node.loc?.start.line ?? 1;
}

/**
 * Copy JSON-like data (extract results) into script values: plain
 * prototype-free objects and arrays, nothing else.
 *
 * @param value Data.
 * @param depth Current depth (deep data is cut off).
 * @returns Script value.
 */
export function fromData(value: unknown, depth = 0): ScriptValue {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === "string" || typeof value === "boolean") {
        return value;
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : null;
    }
    if (depth > 20) {
        return null;
    }
    if (Array.isArray(value)) {
        return value.map((item) => fromData(item, depth + 1));
    }
    if (typeof value === "object") {
        const result = Object.create(null) as Record<string, ScriptValue>;
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (!FORBIDDEN_PROPERTIES.has(key)) {
                result[key] = fromData(item, depth + 1);
            }
        }
        return result;
    }
    return null;
}

/**
 * Script data as plain JSON-able data (for json(), logs, results).
 *
 * @param value Script value.
 * @returns Plain data.
 * @throws {Error} For secrets.
 */
export function toData(value: ScriptValue): unknown {
    if (value instanceof SecretRef) {
        throw new Error("a secret cannot be written out");
    }
    if (Array.isArray(value)) {
        return value.map((item) => toData(item));
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toData(item)]));
    }
    return value;
}
