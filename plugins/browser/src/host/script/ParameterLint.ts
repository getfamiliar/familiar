/**
 * Warnings about how a script uses its parameters. A parameter is filled
 * by a model from the caller's plain words; the script should use it as
 * it is (in a target, an extract instruction, a comparison with a choice's
 * options) — never take a free text apart with its own rules, which only
 * cover the phrasings the recorder thought of ("the newest" fell through
 * a filter that knew "unread" and "the last N").
 */
import type { AutomationParameter } from "../store/Automation.js";
import type { CheckedScript } from "./ScriptLanguage.js";

/** A node of the parsed script, as far as the lint looks at it. */
interface LintNode {
    readonly type: string;
    readonly loc?: { readonly start: { readonly line: number } };
    readonly [key: string]: unknown;
}

/**
 * Warnings for a checked script.
 *
 * @param checked The checked script.
 * @param parameters The automation's parameters.
 * @returns One line per finding, with its line and the fix.
 */
export function parameterWarnings(
    checked: CheckedScript,
    parameters: readonly AutomationParameter[],
): string[] {
    const byName = new Map(parameters.map((parameter) => [parameter.name, parameter]));
    const aliases = new Map<string, string>();
    const warnings = new Map<string, string>();
    const add = (key: string, text: string): void => {
        if (!warnings.has(key)) {
            warnings.set(key, text);
        }
    };
    /** The parameter an expression reads directly (`params.x` or an alias of it). */
    const parameterOf = (node: unknown): AutomationParameter | undefined => {
        if (!isNode(node)) {
            return undefined;
        }
        if (node.type === "Identifier") {
            const name = aliases.get(String(node.name));
            return name === undefined ? undefined : byName.get(name);
        }
        if (
            node.type === "MemberExpression" &&
            node.computed !== true &&
            isNode(node.object) &&
            node.object.type === "Identifier" &&
            node.object.name === "params" &&
            isNode(node.property) &&
            node.property.type === "Identifier"
        ) {
            return byName.get(String(node.property.name));
        }
        return undefined;
    };
    walk(checked.program as unknown as LintNode, (node) => {
        const line = node.loc?.start.line ?? 0;
        if (
            node.type === "VariableDeclarator" &&
            isNode(node.id) &&
            node.id.type === "Identifier"
        ) {
            const parameter = parameterOf(node.init);
            if (parameter !== undefined) {
                aliases.set(String(node.id.name), parameter.name);
            }
            return;
        }
        if (node.type === "CallExpression" && isNode(node.callee)) {
            const callee = node.callee;
            if (callee.type === "MemberExpression") {
                const parameter = parameterOf(callee.object);
                const method = isNode(callee.property) ? String(callee.property.name) : "?";
                if (parameter !== undefined) {
                    add(
                        `method:${parameter.name}`,
                        `line ${line}: params.${parameter.name}.${method}(…) takes the parameter apart with the script's own rules, which miss every phrasing you did not think of. ${fixFor(parameter)}`,
                    );
                }
                return;
            }
            if (callee.type === "Identifier" && callee.name === "number") {
                const argument = Array.isArray(node.arguments) ? node.arguments[0] : undefined;
                const parameter = parameterOf(argument);
                if (parameter !== undefined && parameter.type !== "number") {
                    add(
                        `number:${parameter.name}`,
                        `line ${line}: number(params.${parameter.name}) reads a number out of a text parameter. Declare ${parameter.name} with type number (define_parameter), then the run's model fills in the number.`,
                    );
                }
            }
            return;
        }
        if (
            node.type === "BinaryExpression" &&
            (node.operator === "===" || node.operator === "!==")
        ) {
            const pairs = [
                [node.left, node.right],
                [node.right, node.left],
            ] as const;
            for (const [side, other] of pairs) {
                const parameter = parameterOf(side);
                if (parameter === undefined || !isStringLiteral(other)) {
                    continue;
                }
                const value = String(other.value);
                if (parameter.type === "choice") {
                    if (!(parameter.options ?? []).includes(value)) {
                        add(
                            `option:${parameter.name}:${value}`,
                            `line ${line}: params.${parameter.name} is compared with "${value}", which is none of its options (${(parameter.options ?? []).map((o) => `"${o}"`).join(", ")}): this branch never runs. Use an option or add it with define_parameter.`,
                        );
                    }
                } else if (parameter.type !== "number") {
                    add(
                        `compare:${parameter.name}`,
                        `line ${line}: the text parameter ${parameter.name} is compared with fixed values ("${value}"): a request in other words never matches. Declare it with type choice and these values as options (define_parameter), then the run's model picks one.`,
                    );
                }
            }
        }
    });
    return [...warnings.values()];
}

/**
 * The parameters a script reads (`params.<name>` anywhere in it).
 *
 * @param checked The checked script.
 * @returns Their names.
 */
export function usedParameters(checked: CheckedScript): Set<string> {
    const used = new Set<string>();
    walk(checked.program as unknown as LintNode, (node) => {
        if (
            node.type === "MemberExpression" &&
            node.computed !== true &&
            isNode(node.object) &&
            node.object.type === "Identifier" &&
            node.object.name === "params" &&
            isNode(node.property) &&
            node.property.type === "Identifier"
        ) {
            used.add(String(node.property.name));
        }
    });
    return used;
}

/**
 * The fix for a parameter the script takes apart.
 *
 * @param parameter The parameter.
 * @returns One or two sentences.
 */
function fixFor(parameter: AutomationParameter): string {
    if (parameter.type === "choice") {
        return `It is a choice: compare it with its options (params.${parameter.name} === "${parameter.options?.[0] ?? "…"}") instead.`;
    }
    if (parameter.type === "number") {
        return `It is a number already: use number(params.${parameter.name}).`;
    }
    return `Instead hand the whole text to a model that reads it: pick(list, \`the entries meant by: ${"${"}params.${parameter.name}}\`) chooses from a list the script extracted, extract(\`… ${"${"}params.${parameter.name}}\`, …) reads from the page. Only where the script itself branches or counts: a choice (define_parameter type choice with options) or a number.`;
}

/**
 * Visit every node depth-first, parents before children.
 *
 * @param node Root.
 * @param visit Visitor.
 */
function walk(node: LintNode, visit: (node: LintNode) => void): void {
    visit(node);
    for (const [key, value] of Object.entries(node)) {
        if (key === "loc") {
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                if (isNode(item)) {
                    walk(item, visit);
                }
            }
        } else if (isNode(value)) {
            walk(value, visit);
        }
    }
}

/**
 * Whether a value is an AST node.
 *
 * @param value Anything.
 * @returns True for objects with a string `type`.
 */
function isNode(value: unknown): value is LintNode {
    return (
        value !== null &&
        typeof value === "object" &&
        typeof (value as { type?: unknown }).type === "string"
    );
}

/**
 * Whether a node is a string literal.
 *
 * @param node Node.
 * @returns True for "…".
 */
function isStringLiteral(node: unknown): node is LintNode & { readonly value: string } {
    return isNode(node) && node.type === "Literal" && typeof node.value === "string";
}
