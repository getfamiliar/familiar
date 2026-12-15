import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { helperFunctions, LANGUAGE_API, parseNumber } from "./ScriptApi.js";
import {
    fromData,
    type HostFunction,
    interpretScript,
    ScriptFailed,
    type ScriptLimits,
    ScriptRuntimeError,
    type ScriptValue,
    SecretRef,
} from "./ScriptInterpreter.js";
import { checkScript } from "./ScriptLanguage.js";

/** A run with stub browser functions; returns the result and the calls made. */
async function run(
    source: string,
    options: {
        readonly params?: Record<string, string>;
        readonly stubs?: Record<string, HostFunction>;
        readonly limits?: Partial<ScriptLimits>;
    } = {},
): Promise<{ result?: string; calls: string[]; branches: string[] }> {
    const calls: string[] = [];
    const branches: string[] = [];
    const functions = helperFunctions();
    for (const name of LANGUAGE_API.names) {
        if (!functions.has(name)) {
            functions.set(name, async (args, site) => {
                calls.push(
                    `${site.line}:${name}(${args.map((arg) => (arg instanceof SecretRef ? `<${arg.variable}>` : JSON.stringify(arg))).join(", ")})`,
                );
                return name === "secret" ? new SecretRef(String(args[0])) : undefined;
            });
        }
    }
    for (const [name, fn] of Object.entries(options.stubs ?? {})) {
        functions.set(name, fn);
    }
    const params = options.params ?? {};
    const script = checkScript(source, LANGUAGE_API, Object.keys(params));
    const { result } = await interpretScript({
        script,
        functions,
        params,
        ...(options.limits ? { limits: options.limits } : {}),
        onBranch: (id) => branches.push(id),
    });
    return { ...(result === undefined ? {} : { result }), calls, branches };
}

/** Stub returning a fixed value. */
const returns =
    (value: ScriptValue): HostFunction =>
    async () =>
        value;

describe("interpretScript", () => {
    it("runs branches, loops, break/continue and returns the text", async () => {
        const { result, calls } = await run(
            `
            let total = 0;
            const names = [];
            for (const item of extract("rows", {})) {
                if (item.skip) continue;
                if (total >= 30) break;
                total += number(item.amount);
            }
            const state = wait_for({ text: "a" }, { text: "b" });
            if (state === 1) {
                click("B", { expect: { text: "x" } });
            } else {
                click("A", { expect: { text: "x" } });
            }
            return \`\${total} for \${params.month ?? "none"}\`;
        `,
            {
                params: { month: "2026-10" },
                stubs: {
                    extract: returns(
                        fromData([
                            { amount: "10,5" },
                            { amount: "99", skip: true },
                            { amount: "20" },
                            { amount: "5" },
                        ]),
                    ),
                    wait_for: returns(1),
                },
            },
        );
        assert.equal(result, "30.5 for 2026-10");
        assert.deepEqual(calls, ['11:click("B", {"expect":{"text":"x"}})']);
    });

    it("keeps secrets opaque", async () => {
        const { calls } = await run('fill("the PIN field", secret("password"));');
        assert.deepEqual(calls, ['1:secret("password")', '1:fill("the PIN field", <password>)']);
    });

    it("refuses reading or combining a secret that a host function hands back", async () => {
        const secretStub = returns(new SecretRef("password"));
        for (const source of [
            'const x = extract("a", {}); return x + "";',
            'const x = extract("a", {}); return x;',
            'const x = extract("a", {}); if (x) { wait(1); }',
            'const x = extract("a", {}); return json(x);',
            'const x = extract("a", {}); return `${x}`;',
            'const x = extract("a", {}); const y = x.length;',
        ]) {
            await assert.rejects(run(source, { stubs: { extract: secretStub } }), /secret/, source);
        }
    });

    it("gives data objects no prototype and no hidden properties", async () => {
        const { result } = await run(
            'const o = extract("a", {}); const p = { a: 1 }; return `${o.toString} ${p.hasOwnProperty} ${o.x}`;',
            { stubs: { extract: returns(fromData({ x: "y", __proto__: { evil: 1 } })) } },
        );
        assert.equal(result, "undefined undefined y");
        await assert.rejects(
            run('const s = "abc"; return s.toUpperCase;'),
            /only \.length, \[index\] and a few methods/,
        );
        await assert.rejects(
            run('const o = extract("a", {}); const k = "constructor"; return o[k];', {
                stubs: { extract: returns(fromData({})) },
            }),
            /constructor is not available/,
        );
    });

    it("enforces the limits", async () => {
        await assert.rejects(
            run(
                "let s = 0; for (const i of range(100)) { for (const j of range(100)) { s += 1; } }",
                {
                    limits: { steps: 5000 },
                },
            ),
            /more than 5000 steps/,
        );
        await assert.rejects(
            run('let s = "x"; for (const i of range(30)) { s = s + s; }', {
                limits: { stringLength: 1000 },
            }),
            /beyond 1000 characters/,
        );
        await assert.rejects(
            run("for (const i of range(20)) { wait(1); }", { limits: { calls: 10 } }),
            /more than 10 calls/,
        );
        await assert.rejects(run("const r = range(101);"), /0 to 100/);
    });

    it("reports runtime errors with their line, and fail() as failure", async () => {
        await assert.rejects(run("const x = null;\nreturn x.name;"), (error: unknown) => {
            assert.ok(error instanceof ScriptRuntimeError);
            assert.equal(error.line, 2);
            assert.match(error.message, /use \?\./);
            return true;
        });
        await assert.rejects(run('fail("no invoices");'), ScriptFailed);
        await assert.rejects(run("return 1;"), /return needs a text/);
        const { result } = await run('const x = null; return `${x?.name ?? "-"}`;');
        assert.equal(result, "-");
    });

    it("records the branches it entered", async () => {
        const source = 'if (shows("a")) { wait(1); } else { wait(2); }';
        const script = checkScript(source, LANGUAGE_API, []);
        const { branches } = await run(source, { stubs: { shows: returns(false) } });
        assert.deepEqual(branches, [script.branches[1]?.id]);
    });
});

describe("methods of lists and texts", () => {
    it("runs the interpreter's own methods", async () => {
        const { result } = await run(`
            const picked = [];
            for (const title of ["Kontoauszug 11/2026", "Werbung", " Kontoauszug 10/2026 "]) {
                const clean = title.trim();
                if (clean.startsWith("Kontoauszug") && !clean.endsWith("x")) {
                    picked.push(clean.slice(12).replaceAll("/", "-"));
                }
            }
            const words = "a, b".split(", ");
            return \`\${picked.join(" | ")} \${picked.includes("11-2026")} \${words.length} \${"ABC".toLowerCase()}\`;
        `);
        assert.equal(result, "11-2026 | 10-2026 true 2 abc");
    });

    it("refuses secrets, foreign receivers, unknown methods and oversized lists", async () => {
        const secretStub = returns(new SecretRef("password"));
        await assert.rejects(
            run('const l = []; l.push(extract("a", {})); return json(l);', {
                stubs: { extract: secretStub },
            }),
            /secret/,
        );
        await assert.rejects(
            run('const x = extract("a", {}); return x.includes("a");', {
                stubs: { extract: secretStub },
            }),
            /secret/,
        );
        await assert.rejects(run("const n = 1; return n.includes(1);"), /lists and texts only/);
        await assert.rejects(run('return "a".push("b");'), /a text has no method push/);
        await assert.rejects(
            run("const l = []; for (const i of range(5)) { l.push(i); } return json(l);", {
                limits: { arrayLength: 3 },
            }),
            /beyond 3 entries/,
        );
    });
});

describe("parseNumber", () => {
    it("reads German and English amounts", () => {
        assert.equal(parseNumber("1.234,56 €"), 1234.56);
        assert.equal(parseNumber("1,234.56"), 1234.56);
        assert.equal(parseNumber("12.5"), 12.5);
        assert.equal(parseNumber("-3"), -3);
        assert.equal(parseNumber("1.000.000"), 1000000);
        assert.equal(parseNumber("keine"), null);
    });
});

describe("fail", () => {
    it("reports the line of the fail call, not of the last browser call", async () => {
        await assert.rejects(
            run('wait(100);\nconst a = 1;\nif (a === 1) {\n  fail("nope");\n}\nreturn "x";'),
            (error: unknown) => error instanceof ScriptFailed && error.line === 4,
        );
    });
});
