import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AutomationParameter } from "../store/Automation.js";
import { parameterWarnings } from "./ParameterLint.js";
import { LANGUAGE_API } from "./ScriptApi.js";
import { checkScript } from "./ScriptLanguage.js";

/** Warnings of a script with the given parameters. */
function lint(source: string, parameters: AutomationParameter[]): string[] {
    return parameterWarnings(
        checkScript(
            source,
            LANGUAGE_API,
            parameters.map((parameter) => parameter.name),
        ),
        parameters,
    );
}

const FILTER: AutomationParameter = { name: "filter", description: "which messages" };
const MODE: AutomationParameter = {
    name: "mode",
    description: "which messages",
    type: "choice",
    options: ["unread", "newest"],
};
const COUNT: AutomationParameter = { name: "count", description: "how many", type: "number" };

describe("parameter lint", () => {
    it("warns when the script takes a text parameter apart", () => {
        const warnings = lint(
            'const f = params.filter.toLowerCase();\nif (f.includes("ungelesen")) { return "a"; }\nreturn "b";',
            [FILTER],
        );
        assert.equal(warnings.length, 1);
        assert.match(warnings[0] ?? "", /^line 1: params\.filter\.toLowerCase/);
        assert.match(warnings[0] ?? "", /choice/);
    });

    it("follows a plain alias of the parameter", () => {
        const warnings = lint("const f = params.filter;\nreturn f.trim();", [FILTER]);
        assert.match(warnings[0] ?? "", /^line 2: params\.filter\.trim/);
    });

    it("warns on comparing a text parameter with fixed values", () => {
        const warnings = lint('if (params.filter === "alle") { return "a"; }\nreturn "b";', [
            FILTER,
        ]);
        assert.match(warnings[0] ?? "", /type choice/);
    });

    it("warns on number() of a text parameter, not of a number parameter", () => {
        assert.equal(lint("return `${number(params.filter)}`;", [FILTER]).length, 1);
        assert.deepEqual(lint("return `${number(params.count)}`;", [COUNT]), []);
    });

    it("accepts a choice compared with its options and flags other values", () => {
        assert.deepEqual(
            lint('if (params.mode === "unread") { return "a"; }\nreturn "b";', [MODE]),
            [],
        );
        assert.match(
            lint('if (params.mode === "ungelesen") { return "a"; }\nreturn "b";', [MODE])[0] ?? "",
            /none of its options/,
        );
    });

    it("accepts a parameter used as it is", () => {
        const source =
            'const rows = extract(`the messages that match: ${params.filter}`, { type: "array", items: { type: "string" } });\nconst title = "Oktober";\nif (title.includes(params.filter)) { return "a"; }\nreturn `${rows.length}`;';
        assert.deepEqual(lint(source, [FILTER]), []);
    });
});
