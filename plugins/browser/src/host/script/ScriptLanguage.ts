import type {
    AnyNode,
    ArrayExpression,
    AssignmentExpression,
    BinaryExpression,
    CallExpression,
    Expression,
    ForOfStatement,
    Identifier,
    IfStatement,
    Literal,
    MemberExpression,
    Node,
    ObjectExpression,
    Program,
    Statement,
    TemplateLiteral,
    UpdateExpression,
    VariableDeclaration,
} from "acorn";
import { parse } from "acorn";
import { METHOD_NAMES } from "./ScriptMethods.js";

/**
 * The automation script language: a small subset of JavaScript, parsed
 * with acorn and checked against a whitelist before anything runs. The
 * script is never executed as JavaScript — {@link interpretScript} walks
 * the checked tree — so whatever the whitelist leaves out does not exist
 * for a script: no globals, no functions, no prototypes, only a few methods
 * of its own (`ScriptMethods.ts`).
 */

/** Property names a script may never read or write (prototype access). */
export const FORBIDDEN_PROPERTIES: ReadonlySet<string> = new Set([
    "__proto__",
    "constructor",
    "prototype",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
]);

/** The name under which a script reads the run's parameters. */
export const PARAMS_NAME = "params";

/** One problem in a script, with its place. */
export interface ScriptIssue {
    readonly line: number;
    readonly column: number;
    readonly message: string;
}

/** A script that does not parse or breaks the language's rules. */
export class ScriptSyntaxError extends Error {
    override readonly name = "ScriptSyntaxError";

    constructor(readonly issues: readonly ScriptIssue[]) {
        super(
            issues
                .map((issue) => `line ${issue.line}:${issue.column}: ${issue.message}`)
                .join("\n"),
        );
    }
}

/** What the checker needs to know about the API (see ScriptApi). */
export interface LanguageApi {
    /** Every callable name. */
    readonly names: ReadonlySet<string>;
    /** Calls that click or press: they need an `expect` or a `wait_for` right after. */
    readonly needsCheck: ReadonlySet<string>;
    /** Calls that act on an element by `target` (first argument): cache candidates. */
    readonly targeted: ReadonlySet<string>;
    /** Calls producing an opaque secret: allowed only as the value of `fill`. */
    readonly secretSources: ReadonlySet<string>;
    /** Calls that use the browser or the user (coverage counts blocks with one). */
    readonly browserCalls: ReadonlySet<string>;
}

/** An element target written as a fixed text: its element is cached. */
export interface FixedTarget {
    readonly method: string;
    readonly target: string;
    readonly line: number;
}

/** A block the run may enter or not (for coverage). */
export interface ScriptBranch {
    /** Stable within one script text: the block's source offset. */
    readonly id: string;
    readonly line: number;
    /** "if" body, "else" body, or loop body. */
    readonly kind: "if" | "else" | "loop";
    /**
     * Whether the block (nested blocks included) uses the browser or the
     * user. Blocks of pure logic (choosing, counting) need no test run.
     */
    readonly hasBrowserCall: boolean;
}

/** A parsed and checked script. */
export interface CheckedScript {
    readonly source: string;
    readonly program: Program;
    readonly fixedTargets: readonly FixedTarget[];
    readonly branches: readonly ScriptBranch[];
    /**
     * Lines of calls marked `gate: true`: what the user unlocked by hand
     * (login, captcha). A renewal checks the script up to the first one.
     */
    readonly gateLines: readonly number[];
}

/** Binary operators a script may use. */
const BINARY_OPERATORS = new Set(["+", "-", "*", "/", "%", "===", "!==", "<", "<=", ">", ">="]);

/** Why a node type is not available, with what to write instead. */
const UNSUPPORTED: Readonly<Record<string, string>> = {
    FunctionDeclaration: "functions are not available: write the steps inline",
    FunctionExpression: "functions are not available: write the steps inline",
    ArrowFunctionExpression: "functions are not available: write the steps inline",
    ClassDeclaration: "classes are not available",
    ClassExpression: "classes are not available",
    WhileStatement: "use for (const x of list) or for (const i of range(n)) instead of while",
    DoWhileStatement: "use for (const x of list) or for (const i of range(n)) instead of do…while",
    ForStatement: "use for (const x of list) or for (const i of range(n)) instead of for (;;)",
    ForInStatement: "use for…of over a list instead of for…in",
    TryStatement: 'try/catch is not available: end the run with fail("reason")',
    ThrowStatement: 'throw is not available: end the run with fail("reason")',
    SwitchStatement: "use if / else if instead of switch",
    LabeledStatement: "labels are not available",
    WithStatement: "with is not available",
    DebuggerStatement: "debugger is not available",
    NewExpression: "new is not available",
    ThisExpression: "this is not available",
    AwaitExpression: "no await needed: every call waits by itself",
    YieldExpression: "yield is not available",
    TaggedTemplateExpression: "tagged templates are not available",
    SequenceExpression: "the comma operator is not available",
    SpreadElement: "spread (...) is not available",
    ImportExpression: "import is not available",
    MetaProperty: "import.meta / new.target are not available",
    Super: "super is not available",
    ImportDeclaration: "import is not available",
    ExportNamedDeclaration: "export is not available",
    ExportDefaultDeclaration: "export is not available",
    ExportAllDeclaration: "export is not available",
};

/** A declared name in the checker's scope. */
interface Declared {
    readonly isConst: boolean;
}

/**
 * Parse a script and check it against the language's rules.
 *
 * @param source The script.
 * @param api What is callable.
 * @param parameters Names of the automation's parameters (`params.<name>`).
 * @returns The checked script.
 * @throws {ScriptSyntaxError} With every problem found.
 */
export function checkScript(
    source: string,
    api: LanguageApi,
    parameters: readonly string[],
): CheckedScript {
    let program: Program;
    try {
        program = parse(source, {
            ecmaVersion: "latest",
            sourceType: "script",
            allowReturnOutsideFunction: true,
            locations: true,
        });
    } catch (error) {
        const loc = (error as { loc?: { line: number; column: number } }).loc;
        const message = (error instanceof Error ? error.message : String(error)).replace(
            / \(\d+:\d+\)$/,
            "",
        );
        throw new ScriptSyntaxError([
            { line: loc?.line ?? 1, column: (loc?.column ?? 0) + 1, message },
        ]);
    }
    const checker = new Checker(api, new Set(parameters));
    checker.program(program);
    if (checker.issues.length > 0) {
        throw new ScriptSyntaxError(checker.issues);
    }
    return {
        source,
        program,
        fixedTargets: checker.fixedTargets,
        branches: checker.branches,
        gateLines: checker.gateLines,
    };
}

/**
 * The fixed text of a target argument: a string literal or a template
 * literal without expressions.
 *
 * @param node Argument node.
 * @returns The text, or undefined when the target depends on values.
 */
export function fixedText(node: Node | undefined): string | undefined {
    if (node?.type === "Literal" && typeof (node as Literal).value === "string") {
        return (node as Literal).value as string;
    }
    if (node?.type === "TemplateLiteral" && (node as TemplateLiteral).expressions.length === 0) {
        return (node as TemplateLiteral).quasis[0]?.value.cooked ?? undefined;
    }
    return undefined;
}

/** Walks the tree once, collecting issues, fixed targets and branches. */
class Checker {
    readonly issues: ScriptIssue[] = [];
    readonly fixedTargets: FixedTarget[] = [];
    readonly branches: ScriptBranch[] = [];
    /** Indexes into `branches` of the blocks being walked (innermost last). */
    private readonly openBranches: number[] = [];
    readonly gateLines: number[] = [];
    private readonly scopes: Map<string, Declared>[] = [new Map()];
    private loopDepth = 0;

    constructor(
        private readonly api: LanguageApi,
        private readonly parameters: ReadonlySet<string>,
    ) {}

    /**
     * Check the program.
     *
     * @param program Parsed program.
     */
    program(program: Program): void {
        this.statementList(program.body as Statement[]);
    }

    private issue(node: Node, message: string): void {
        const start = node.loc?.start;
        this.issues.push({
            line: start?.line ?? 1,
            column: (start?.column ?? 0) + 1,
            message,
        });
    }

    private lookup(name: string): Declared | undefined {
        for (let index = this.scopes.length - 1; index >= 0; index -= 1) {
            const found = this.scopes[index]?.get(name);
            if (found !== undefined) {
                return found;
            }
        }
        return undefined;
    }

    private withScope(run: () => void): void {
        this.scopes.push(new Map());
        try {
            run();
        } finally {
            this.scopes.pop();
        }
    }

    private declare(node: Identifier, isConst: boolean): void {
        const name = node.name;
        if (this.api.names.has(name) || name === PARAMS_NAME) {
            this.issue(node, `"${name}" is a built-in name; choose another name`);
            return;
        }
        if (this.lookup(name) !== undefined) {
            this.issue(node, `"${name}" is already declared; choose another name`);
            return;
        }
        this.scopes[this.scopes.length - 1]?.set(name, { isConst });
    }

    private statementList(statements: readonly Statement[]): void {
        statements.forEach((statement, index) => {
            this.statement(statement);
            this.requireCheckAfter(statement, statements[index + 1]);
        });
    }

    /**
     * A click or press must say how its success shows: `expect` in its
     * options, or a `wait_for` / `return` right after it.
     */
    private requireCheckAfter(statement: Statement, next: Statement | undefined): void {
        const call = callOf(statement);
        if (call === undefined) {
            return;
        }
        const name = (call.callee as Identifier).name;
        if (!this.api.needsCheck.has(name) || hasExpectOption(call)) {
            return;
        }
        if (next?.type === "ReturnStatement") {
            return;
        }
        const nextCall = next === undefined ? undefined : callOf(next);
        if (nextCall?.callee.type === "Identifier" && nextCall.callee.name === "wait_for") {
            return;
        }
        this.issue(
            call,
            `${name}(…) needs a check: give it { expect: { … } } (what the page shows when it worked), or follow it with wait_for(…)`,
        );
    }

    private statement(node: Statement): void {
        switch (node.type) {
            case "VariableDeclaration":
                this.variableDeclaration(node);
                return;
            case "ExpressionStatement":
                this.expression(node.expression);
                return;
            case "IfStatement":
                this.ifStatement(node);
                return;
            case "ForOfStatement":
                this.forOf(node);
                return;
            case "BlockStatement":
                this.withScope(() => this.statementList(node.body));
                return;
            case "BreakStatement":
            case "ContinueStatement":
                if (node.label) {
                    this.issue(node, "labels are not available");
                }
                if (this.loopDepth === 0) {
                    this.issue(
                        node,
                        `${node.type === "BreakStatement" ? "break" : "continue"} outside a loop`,
                    );
                }
                return;
            case "ReturnStatement":
                if (!node.argument) {
                    this.issue(
                        node,
                        'return needs the result text, e.g. return "Downloaded 3 invoices"',
                    );
                    return;
                }
                this.expression(node.argument);
                return;
            case "EmptyStatement":
                return;
            default:
                this.unsupported(node);
        }
    }

    private unsupported(node: Node): void {
        this.issue(
            node,
            UNSUPPORTED[node.type] ?? `${node.type} is not available in automation scripts`,
        );
    }

    private variableDeclaration(node: VariableDeclaration): void {
        if (node.kind !== "const" && node.kind !== "let") {
            this.issue(node, "use const or let, not var");
            return;
        }
        if (node.declarations.length !== 1) {
            this.issue(node, "declare one variable per const / let");
        }
        for (const declaration of node.declarations) {
            if (declaration.id.type !== "Identifier") {
                this.issue(declaration.id, "destructuring is not available: declare one name");
                continue;
            }
            if (!declaration.init) {
                this.issue(declaration, `give "${declaration.id.name}" a starting value`);
            } else {
                this.expression(declaration.init);
            }
            this.declare(declaration.id, node.kind === "const");
        }
    }

    private ifStatement(node: IfStatement): void {
        this.expression(node.test);
        this.branch(node.consequent, "if");
        if (node.alternate) {
            if (node.alternate.type === "IfStatement") {
                // else if: the inner if records its own branches.
                this.ifStatement(node.alternate);
            } else {
                this.branch(node.alternate, "else");
            }
        }
    }

    private branch(node: Statement, kind: ScriptBranch["kind"]): void {
        this.walkBranch(node, kind, () => this.withScope(() => this.body(node)));
    }

    /**
     * Record a block and walk it; it is marked when a browser call is found inside.
     *
     * @param node The block.
     * @param kind Kind.
     * @param walk Walks the block.
     */
    private walkBranch(node: Statement, kind: ScriptBranch["kind"], walk: () => void): void {
        const index = this.branches.length;
        this.branches.push({
            id: String(node.start),
            line: node.loc?.start.line ?? 1,
            kind,
            hasBrowserCall: false,
        });
        this.openBranches.push(index);
        walk();
        this.openBranches.pop();
    }

    /** A browser call was found: every block around it uses the browser. */
    private markBrowserCall(): void {
        for (const index of this.openBranches) {
            const branch = this.branches[index];
            if (branch !== undefined && !branch.hasBrowserCall) {
                this.branches[index] = { ...branch, hasBrowserCall: true };
            }
        }
    }

    /** A block's statements, or a single statement as a list of one. */
    private body(node: Statement): void {
        if (node.type === "BlockStatement") {
            this.statementList(node.body);
        } else {
            this.statementList([node]);
        }
    }

    private forOf(node: ForOfStatement): void {
        if (node.await) {
            this.issue(node, "for await is not available");
        }
        this.expression(node.right as Expression);
        const left = node.left;
        if (
            left.type !== "VariableDeclaration" ||
            (left.kind !== "const" && left.kind !== "let") ||
            left.declarations.length !== 1 ||
            left.declarations[0]?.id.type !== "Identifier"
        ) {
            this.issue(left, "write for (const item of list)");
            return;
        }
        this.loopDepth += 1;
        this.walkBranch(node.body, "loop", () =>
            this.withScope(() => {
                this.declare(left.declarations[0]?.id as Identifier, left.kind === "const");
                this.body(node.body);
            }),
        );
        this.loopDepth -= 1;
    }

    private expression(input: Expression | Node, allowSecret = false): void {
        const node = input as AnyNode;
        switch (node.type) {
            case "Literal": {
                const literal = node as Literal;
                if ("regex" in literal && literal.regex) {
                    this.issue(
                        node,
                        "regular expressions are not available; url checks take a text with * as wildcard",
                    );
                } else if ("bigint" in literal && literal.bigint) {
                    this.issue(node, "BigInt is not available");
                }
                return;
            }
            case "TemplateLiteral":
                for (const expression of (node as TemplateLiteral).expressions) {
                    this.expression(expression);
                }
                return;
            case "Identifier":
                this.identifier(node as Identifier);
                return;
            case "ArrayExpression":
                for (const element of (node as ArrayExpression).elements) {
                    if (element === null) {
                        this.issue(node, "empty array slots are not available");
                    } else {
                        this.expression(element);
                    }
                }
                return;
            case "ObjectExpression":
                this.objectExpression(node as ObjectExpression);
                return;
            case "BinaryExpression": {
                const binary = node as BinaryExpression;
                if (!BINARY_OPERATORS.has(binary.operator)) {
                    this.issue(
                        node,
                        binary.operator === "==" || binary.operator === "!="
                            ? `use ${binary.operator}= instead of ${binary.operator}`
                            : `the operator ${binary.operator} is not available`,
                    );
                }
                this.expression(binary.left);
                this.expression(binary.right);
                return;
            }
            case "LogicalExpression":
                this.expression(node.left);
                this.expression(node.right);
                return;
            case "UnaryExpression":
                if (node.operator !== "!" && node.operator !== "-") {
                    this.issue(node, `the operator ${node.operator} is not available`);
                }
                this.expression(node.argument);
                return;
            case "ConditionalExpression":
                this.expression(node.test);
                this.expression(node.consequent);
                this.expression(node.alternate);
                return;
            case "AssignmentExpression":
                this.assignment(node as AssignmentExpression);
                return;
            case "UpdateExpression":
                this.update(node as UpdateExpression);
                return;
            case "MemberExpression":
                this.member(node as MemberExpression);
                return;
            case "ChainExpression":
                this.expression(node.expression);
                return;
            case "CallExpression":
                this.call(node as CallExpression, allowSecret);
                return;
            case "ParenthesizedExpression":
                this.expression((node as { expression: Expression }).expression);
                return;
            default:
                this.unsupported(node);
        }
    }

    private identifier(node: Identifier): void {
        if (node.name === PARAMS_NAME) {
            this.issue(node, "read a parameter as params.<name>");
            return;
        }
        if (this.api.names.has(node.name)) {
            this.issue(node, `${node.name} is a function: call it, e.g. ${node.name}(…)`);
            return;
        }
        if (this.lookup(node.name) === undefined) {
            this.issue(
                node,
                node.name === "undefined"
                    ? "use null instead of undefined"
                    : `"${node.name}" is not declared (declare it with const / let; parameters are params.<name>)`,
            );
        }
    }

    private objectExpression(node: ObjectExpression): void {
        for (const property of node.properties) {
            if (property.type !== "Property") {
                this.unsupported(property);
                continue;
            }
            if (property.kind !== "init" || property.method) {
                this.issue(property, "getters, setters and methods are not available");
                continue;
            }
            if (property.computed) {
                this.issue(property, "computed keys are not available");
                continue;
            }
            const key =
                property.key.type === "Identifier"
                    ? property.key.name
                    : property.key.type === "Literal"
                      ? String((property.key as Literal).value)
                      : undefined;
            if (key === undefined || FORBIDDEN_PROPERTIES.has(key)) {
                this.issue(property, `the key ${key ?? "?"} is not available`);
                continue;
            }
            this.expression(property.value);
        }
    }

    private assignment(node: AssignmentExpression): void {
        if (node.operator !== "=" && node.operator !== "+=" && node.operator !== "-=") {
            this.issue(node, `the operator ${node.operator} is not available`);
        }
        this.assignable(node.left);
        this.expression(node.right);
    }

    private update(node: UpdateExpression): void {
        this.assignable(node.argument);
    }

    private assignable(node: Node): void {
        if (node.type !== "Identifier") {
            this.issue(node, "only variables declared with let can be changed");
            return;
        }
        const name = (node as Identifier).name;
        const declared = this.lookup(name);
        if (declared === undefined) {
            this.identifier(node as Identifier);
            return;
        }
        if (declared.isConst) {
            this.issue(node, `"${name}" is a const; declare it with let to change it`);
        }
    }

    private member(node: MemberExpression): void {
        if (node.object.type === "Identifier" && node.object.name === PARAMS_NAME) {
            if (node.computed || node.property.type !== "Identifier") {
                this.issue(node, "read a parameter as params.<name>");
                return;
            }
            if (!this.parameters.has(node.property.name)) {
                this.issue(
                    node.property,
                    `there is no parameter "${node.property.name}" (define it with define_parameter${this.parameters.size > 0 ? `; known: ${[...this.parameters].join(", ")}` : ""})`,
                );
            }
            return;
        }
        if (node.object.type === "Super") {
            this.unsupported(node.object);
            return;
        }
        this.expression(node.object);
        if (node.computed) {
            const property = node.property;
            if (property.type === "Literal" && FORBIDDEN_PROPERTIES.has(String(property.value))) {
                this.issue(property, `the property ${String(property.value)} is not available`);
            }
            this.expression(property);
            return;
        }
        if (node.property.type === "PrivateIdentifier") {
            this.unsupported(node.property);
            return;
        }
        const name = (node.property as Identifier).name;
        if (FORBIDDEN_PROPERTIES.has(name)) {
            this.issue(node.property, `the property ${name} is not available`);
        }
    }

    private call(node: CallExpression, allowSecret: boolean): void {
        if (node.callee.type === "MemberExpression") {
            this.methodCall(node, node.callee);
            return;
        }
        if (node.callee.type !== "Identifier") {
            this.issue(node, "only the built-in functions can be called");
            this.expression(node.callee);
            return;
        }
        const name = node.callee.name;
        if (!this.api.names.has(name)) {
            this.issue(node.callee, `there is no function ${name}`);
            return;
        }
        if (this.api.browserCalls.has(name)) {
            this.markBrowserCall();
        }
        if (node.optional) {
            this.issue(node, "optional calls (?.()) are not available");
        }
        if (this.api.secretSources.has(name) && !allowSecret) {
            this.issue(
                node,
                `${name}(…) gives a secret value: use it only directly as the value of fill, e.g. fill("Password", ${name}("password"))`,
            );
        }
        node.arguments.forEach((argument, index) => {
            if (argument.type === "SpreadElement") {
                this.unsupported(argument);
                return;
            }
            this.expression(argument, name === "fill" && index === 1);
        });
        if (this.api.targeted.has(name)) {
            const target = fixedText(node.arguments[0]);
            if (target !== undefined) {
                this.fixedTargets.push({ method: name, target, line: node.loc?.start.line ?? 1 });
            }
        }
        if ((optionValue(node, "gate") as Literal | undefined)?.value === true) {
            this.gateLines.push(node.loc?.start.line ?? 1);
        }
    }

    /** `value.method(…)`: only the methods of the table, written by name. */
    private methodCall(node: CallExpression, callee: MemberExpression): void {
        if (callee.computed || callee.property.type !== "Identifier") {
            this.issue(callee, 'call a method by its name: list.push(x), not list["push"](x)');
            return;
        }
        const name = callee.property.name;
        if (!METHOD_NAMES.has(name)) {
            this.issue(
                callee.property,
                `the method ${name} is not available (methods: ${[...METHOD_NAMES].join(", ")})`,
            );
            return;
        }
        if (node.optional || callee.optional) {
            this.issue(node, "optional method calls (?.) are not available");
        }
        if (callee.object.type === "Super") {
            this.unsupported(callee.object);
            return;
        }
        this.expression(callee.object);
        for (const argument of node.arguments) {
            if (argument.type === "SpreadElement") {
                this.unsupported(argument);
                continue;
            }
            this.expression(argument);
        }
    }
}

/**
 * The call a statement consists of (`click(…)` or `const x = extract(…)`).
 *
 * @param statement Statement.
 * @returns The call, or undefined.
 */
function callOf(statement: Statement): CallExpression | undefined {
    if (
        statement.type === "ExpressionStatement" &&
        statement.expression.type === "CallExpression"
    ) {
        return statement.expression;
    }
    if (
        statement.type === "VariableDeclaration" &&
        statement.declarations[0]?.init?.type === "CallExpression"
    ) {
        return statement.declarations[0].init;
    }
    return undefined;
}

/**
 * Whether a call's last argument is an options object with `expect`.
 *
 * @param call Call.
 * @returns True when it names an expectation.
 */
function hasExpectOption(call: CallExpression): boolean {
    return optionValue(call, "expect") !== undefined;
}

/**
 * The value an options object (the call's last argument) gives a key.
 *
 * @param call Call.
 * @param key Option name.
 * @returns The value node, or undefined when the option is not given.
 */
function optionValue(call: CallExpression, key: string): Node | undefined {
    const last = call.arguments[call.arguments.length - 1];
    if (last?.type !== "ObjectExpression") {
        return undefined;
    }
    for (const property of last.properties) {
        if (property.type !== "Property") {
            continue;
        }
        const name =
            property.key.type === "Identifier"
                ? (property.key as Identifier).name
                : property.key.type === "Literal"
                  ? (property.key as Literal).value
                  : undefined;
        if (name === key) {
            return property.value;
        }
    }
    return undefined;
}
