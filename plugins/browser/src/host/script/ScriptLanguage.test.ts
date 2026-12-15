import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { LANGUAGE_API } from "./ScriptApi.js";
import { checkScript, ScriptSyntaxError } from "./ScriptLanguage.js";

/**
 * Check a script with the real API and two parameters.
 *
 * @param source Script.
 * @returns Checked script.
 */
function check(source: string) {
    return checkScript(source, LANGUAGE_API, ["date", "start_time"]);
}

/**
 * The problems a script has.
 *
 * @param source Script.
 * @returns Messages (empty when it is fine).
 */
function problems(source: string): string[] {
    try {
        check(source);
        return [];
    } catch (error) {
        assert.ok(error instanceof ScriptSyntaxError, String(error));
        return error.issues.map((issue) => `${issue.line}: ${issue.message}`);
    }
}

describe("checkScript", () => {
    it("accepts the language: branches, loops, values, calls", () => {
        const script = check(`
            open("https://shop.example/", { expect: { text: "Shop" } });
            const state = wait_for({ text: "Anmelden" }, { text: "Abmelden" });
            if (state === 0) {
                fill("the user field", secret("username"));
                click("the login button", { expect: { text: "Abmelden" } });
            } else if (shows("Hinweis")) {
                click("Schließen", { optional: true, expect: { absent: "Hinweis" } });
            } else {
                wait(100);
            }
            let count = 0;
            const invoices = extract("all invoices", { type: "array", items: { type: "object" } });
            for (const invoice of invoices) {
                if (invoice?.amount === null) continue;
                click(\`the PDF link of the invoice from \${invoice.date}\`, { expect: { downloads: 1 } });
                count++;
            }
            for (const i of range(5)) {
                if (shows(params.date)) break;
                click("next week", { expect: { url: "/week/*" } });
            }
            const picked = [];
            picked.push(invoices[0]?.title.toLowerCase().trim());
            return \`\${count} invoices, \${picked.join(", ")} \${json(invoices.length)}\`;
        `);
        assert.deepEqual(
            script.fixedTargets.map((target) => `${target.method}:${target.target}`),
            ["fill:the user field", "click:the login button", "click:Schließen", "click:next week"],
        );
        assert.deepEqual(
            script.branches.map((branch) => branch.kind),
            ["if", "if", "else", "loop", "if", "loop", "if"],
        );
    });

    it("refuses what could reach the host", () => {
        const cases: [string, RegExp][] = [
            ["const f = () => 1;", /functions are not available/],
            ["function f() {}", /functions are not available/],
            [
                'const x = {}; x.constructor.constructor("return process")();',
                /the method constructor is not available/,
            ],
            ["const x = {}; const y = x.constructor;", /constructor is not available/],
            ['const x = {}; const y = x["__proto__"];', /__proto__ is not available/],
            ["const x = { __proto__: null };", /__proto__ is not available/],
            ["const x = new Date();", /new is not available/],
            ["const x = this;", /this is not available/],
            ["process.exit();", /the method exit is not available/],
            ['const x = "a"; x["toString"]();', /call a method by its name/],
            ["const x = [1]; x?.push(2);", /optional method calls/],
            ["const x = [1].push(...[2]);", /spread/],
            ["const x = globalThis;", /"globalThis" is not declared/],
            ["eval('1');", /there is no function eval/],
            ["const x = [1].map(json);", /the method map is not available/],
            ["const r = /a+/;", /regular expressions are not available/],
            ["import('fs');", /import is not available/],
            ["const x = `${1}`; const y = String.raw`a`;", /tagged templates/],
        ];
        for (const [source, message] of cases) {
            assert.match(problems(source).join("\n"), message, source);
        }
    });

    it("marks only blocks that use the browser for coverage", () => {
        const script = check(`
            let n = 0;
            if (shows("Neu")) { n = 1; }
            for (const i of range(3)) {
                if (i === 1) { n += 1; }
                if (i === 2) { click("next", { expect: { text: "Seite" } }); }
            }
            if (n > 0) { return "x"; } else { fail("none"); }
        `);
        assert.deepEqual(
            script.branches.map(
                (branch) => `${branch.line}:${branch.kind}:${branch.hasBrowserCall}`,
            ),
            ["3:if:false", "4:loop:true", "5:if:false", "6:if:true", "8:if:false", "8:else:false"],
        );
    });

    it("refuses unbounded loops and other unsupported statements", () => {
        assert.match(problems("while (true) {}").join(), /instead of while/);
        assert.match(problems("for (let i = 0; i < 3; i++) {}").join(), /instead of for \(;;\)/);
        assert.match(problems("for (const k in {}) {}").join(), /for…of/);
        assert.match(problems("try { wait(1) } catch (e) {}").join(), /fail\(/);
        assert.match(problems("var x = 1;").join(), /const or let/);
        assert.match(problems("break;").join(), /break/i);
        assert.match(problems("const a = 1 == 2;").join(), /use ===/);
    });

    it("checks names, constants and parameters", () => {
        assert.match(problems("x = 1;").join(), /"x" is not declared/);
        assert.match(problems("const x = 1; x = 2;").join(), /is a const/);
        assert.match(problems("const click = 1;").join(), /built-in name/);
        assert.match(
            problems("const x = params.month;").join(),
            /no parameter "month".*date, start_time/,
        );
        assert.match(problems("const x = params;").join(), /params\.<name>/);
        assert.match(problems("const x = shows;").join(), /call it/);
        assert.deepEqual(problems("let x = 1; x += 2; x++;"), []);
    });

    it("keeps secrets to fill's value", () => {
        assert.match(
            problems('const pw = secret("password");').join(),
            /only directly as the value of fill/,
        );
        assert.match(
            problems('click(secret("password"), { expect: { text: "x" } });').join(),
            /only directly/,
        );
        assert.deepEqual(problems('fill("the PIN field", secret("password"));'), []);
        assert.deepEqual(problems('fill("the TAN field", ask_code("SMS-TAN"));'), []);
    });

    it("requires a check after clicks, presses and act", () => {
        assert.match(problems('click("Anmelden");').join(), /click\(…\) needs a check/);
        assert.match(problems('if (shows("x")) click("Anmelden");').join(), /needs a check/);
        assert.deepEqual(
            problems('click("Anmelden"); wait_for({ text: "Melden Sie sich an" });'),
            [],
        );
        assert.deepEqual(problems('click("Anmelden"); return "ok";'), []);
        assert.deepEqual(
            problems('const ok = click("Anmelden", { expect: { text: "Hallo" } });'),
            [],
        );
        assert.deepEqual(problems('fill("the name field", "Max");'), []);
    });

    it("reports parse errors with their place", () => {
        assert.throws(
            () => check('click("a"'),
            (error: unknown) => error instanceof ScriptSyntaxError && error.issues[0]?.line === 1,
        );
    });
});
