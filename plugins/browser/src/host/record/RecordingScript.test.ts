import { strict as assert } from "node:assert";
import path from "node:path";
import { describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { LANGUAGE_API } from "../script/ScriptApi.js";
import { type CheckedScript, checkScript } from "../script/ScriptLanguage.js";
import type { Action, AutomationParameter, CachedElement } from "../store/Automation.js";
import {
    elementsOfScript,
    optionsText,
    Recording,
    type RecordingDeps,
    toScriptExpect,
} from "./Recording.js";

/** Private parts of a recording the tests drive directly (no browser runs). */
interface ScriptInternals {
    status: string;
    script: string;
    scriptVersion: number;
    parameters: AutomationParameter[];
    paramValues: Record<string, string>;
    secrets: { variable: string; kind: string; secret: string }[];
    elements: Map<string, CachedElement>;
    lastFullRun: { version: number; result: string; files: [] } | undefined;
    coverage: Set<string>;
    tools(): Record<
        string,
        { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> }
    >;
    finish(description: string): Promise<Record<string, unknown>>;
    suggestedLine(action: Action, expect: Record<string, unknown> | undefined): string;
    checkedScript(): CheckedScript | { problems: string[] };
}

/**
 * A recording without a browser, ready for tool calls that need none.
 *
 * @returns The recording and its internals.
 */
function recording(): { recording: Recording; inner: ScriptInternals } {
    const deps = {
        ctx: {
            // The shipped prompts stand in for the workspace's.
            workspaceDir: path.join(import.meta.dirname, "..", "..", "..", "workspace-template"),
            logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
            config: {
                getNumber: (_key: string, fallback: number) => fallback,
                getString: (_key: string, fallback: string) => fallback,
            },
        },
        store: { get: async () => ({}) },
    } as unknown as RecordingDeps;
    const created = new Recording(deps, {
        automationId: "course-booking",
        startUrl: "https://courses.example/",
    });
    const inner = created as unknown as ScriptInternals;
    inner.status = "ready";
    return { recording: created, inner };
}

/** A script with a login branch, a fixed and a value-built target. */
const SCRIPT = [
    'const state = wait_for({ text: "Zugangsdaten" }, { text: "Abmelden" });',
    "if (state === 0) {",
    '    fill("the user name field", secret("username"));',
    '    click("the Anmelden button", { expect: { text: "Abmelden" } });',
    "}",
    'click(`the course at ${params.start_time}`, { expect: { text: "Buchen" } });',
    'return "booked";',
].join("\n");

describe("writing the script", () => {
    it("checks a new script and reports problems with their line", async () => {
        const { recording: rec, inner } = recording();
        const tools = inner.tools();
        const bad = await tools.write_script?.execute({ script: "while (true) {}" }, {});
        assert.equal(bad?.ok, false);
        assert.match(String((bad?.problems as string[])[0]), /^line 1:1: .*while/);
        assert.equal(rec.state().script, "while (true) {}", "the script is kept to be fixed");
        assert.ok(rec.state().messages.some((message) => message.scriptChanged === true));
        await rec.close();
    });

    it("edits a unique piece only", async () => {
        const { recording: rec, inner } = recording();
        inner.parameters.push({ name: "start_time", description: "time", example: "08:30" });
        const tools = inner.tools();
        await tools.write_script?.execute({ script: SCRIPT }, {});
        const twice = await tools.edit_script?.execute({ old: "click(", new: "press(" }, {});
        assert.match(String(twice?.message), /occurs 2 times/);
        const missing = await tools.edit_script?.execute({ old: "nope", new: "x" }, {});
        assert.match(String(missing?.message), /does not occur/);
        const done = await tools.edit_script?.execute(
            { old: 'return "booked";', new: 'return "Course booked";' },
            {},
        );
        assert.equal(done?.ok, true);
        assert.match(rec.state().script, /Course booked/);
        assert.equal(inner.scriptVersion, 2);
        await rec.close();
    });
});

describe("finish", () => {
    /**
     * A recording whose script passed a full run.
     *
     * @returns The recording.
     */
    async function tested(): Promise<{ recording: Recording; inner: ScriptInternals }> {
        const created = recording();
        created.inner.parameters.push({
            name: "start_time",
            description: "time",
            example: "08:30",
        });
        await created.inner.tools().write_script?.execute({ script: SCRIPT }, {});
        created.inner.lastFullRun = {
            version: created.inner.scriptVersion,
            result: "booked",
            files: [],
        };
        return created;
    }

    it("refuses while a parameter is unused; remove_parameter drops it, not a used one", async () => {
        const { recording: rec, inner } = await tested();
        inner.parameters.push({ name: "filter", description: "old filter" });
        inner.paramValues.filter = "alle";
        const refused = await inner.finish("Books a course");
        assert.equal(refused.ok, false);
        assert.match(String(refused.message), /never reads params\.filter.*remove_parameter/);
        const tools = inner.tools();
        const kept = await tools.remove_parameter?.execute({ name: "start_time" }, {});
        assert.equal(kept?.ok, false);
        assert.match(String(kept?.message), /still reads params\.start_time/);
        const removed = await tools.remove_parameter?.execute({ name: "filter" }, {});
        assert.equal(removed?.ok, true);
        assert.deepEqual(
            rec.state().parameters.map((parameter) => parameter.name),
            ["start_time"],
        );
        assert.equal(inner.paramValues.filter, undefined);
        assert.doesNotMatch(String((await inner.finish("Books a course")).message), /never reads/);
        await rec.close();
    });

    it("needs a full run after the last change", async () => {
        const { recording: rec, inner } = await tested();
        inner.lastFullRun = undefined;
        assert.match(String((await inner.finish("Books a course")).message), /No full run passed/);
        await rec.close();
    });

    it("names untested browser blocks and targets without element once, then passes", async () => {
        const { recording: rec, inner } = await tested();
        const first = await inner.finish("Books a course");
        assert.equal(first.ok, false);
        assert.match(String(first.message), /blocks: line 2 \(if\)/);
        assert.match(String(first.message), /line 3 fill\("the user name field"\)/);
        assert.doesNotMatch(String(first.message), /the course at/);
        const second = await inner.finish("Books a course");
        assert.equal(second.ok, true);
        assert.equal(rec.state().status, "review");
        assert.equal(rec.state().result?.summary, "booked");
        await rec.close();
    });

    it("passes at once when every browser block and target was reached", async () => {
        const { recording: rec, inner } = await tested();
        for (const key of ["fill:the user name field", "click:the Anmelden button"]) {
            inner.elements.set(key, { selector: "xpath=/x", description: key });
        }
        const checked = inner.checkedScript();
        assert.ok(!("problems" in checked));
        for (const branch of checked.branches) {
            inner.coverage.add(branch.id);
        }
        assert.equal((await inner.finish("Books a course")).ok, true);
        await rec.close();
    });
});

describe("typed parameters", () => {
    it("checks a choice's options and warns when the script takes a parameter apart", async () => {
        const { recording: rec, inner } = recording();
        const tools = inner.tools();
        const refused = await tools.define_parameter?.execute(
            {
                name: "mode",
                description: "which",
                example: "unread",
                currentValue: "unread",
                type: "choice",
            },
            {},
        );
        assert.equal(refused?.ok, false);
        const defined = await tools.define_parameter?.execute(
            {
                name: "mode",
                description: "which",
                example: "unread",
                currentValue: "Newest",
                type: "choice",
                options: ["unread", "newest"],
            },
            {},
        );
        assert.equal(defined?.ok, true);
        assert.equal(rec.state().parameters[0]?.type, "choice");
        const written = await tools.write_script?.execute(
            { script: 'if (params.mode.startsWith("u")) { return "a"; }\nreturn "b";' },
            {},
        );
        assert.equal(written?.ok, true);
        assert.match(String((written?.warnings as string[])[0]), /params\.mode\.startsWith/);
        await rec.close();
    });
});

describe("waiting for the user while exploring", () => {
    it("shows a waiting request, polls the page and marks it done", async () => {
        const { recording: rec, inner } = recording();
        let polls = 0;
        (inner as unknown as Record<string, unknown>).driver = {
            url: async () => "https://bank.example/overview",
            evaluate: async () => {
                polls += 1;
                return { hasVisible: polls >= 2, hasAbsent: false };
            },
        };
        const tools = inner.tools();
        const pending = tools.request_user_intervention?.execute(
            { notice: "Bitte in der App freigeben", until: { text: "Finanzübersicht" } },
            {},
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        const asked = rec.state().messages.at(-1);
        assert.equal(asked?.intervention?.status, "waiting");
        const result = await pending;
        assert.equal(result?.ok, true);
        assert.equal(
            rec.state().messages.find((message) => message.intervention)?.intervention?.status,
            "done",
        );
        await rec.close();
    });

    it("gives up after the timeout and tells the pilot to ask", async () => {
        const { recording: rec, inner } = recording();
        (inner as unknown as Record<string, unknown>).driver = {
            url: async () => "https://bank.example/login",
            evaluate: async () => ({ hasVisible: false, hasAbsent: false }),
            // Polls stop at once: the turn was stopped.
        };
        (inner as unknown as { turnAbort: AbortController }).turnAbort = new AbortController();
        (inner as unknown as { turnAbort: AbortController }).turnAbort.abort();
        const result = await inner
            .tools()
            .request_user_intervention?.execute(
                { notice: "Bitte freigeben", until: { url: "*/overview" } },
                {},
            );
        assert.equal(result?.ok, false);
        assert.match(String(result?.message), /end your turn and ask/);
        assert.equal(
            rec.state().messages.find((message) => message.intervention)?.intervention?.status,
            "stopped",
        );
        await rec.close();
    });
});

describe("saving", () => {
    it("keeps only the elements the script still uses", () => {
        const { checked } = { checked: checkScript(SCRIPT, LANGUAGE_API, ["start_time"]) };
        const elements = new Map<string, CachedElement>([
            ["click:the Anmelden button", { selector: "xpath=/a", description: "a" }],
            ["click:the Filter button", { selector: "xpath=/b", description: "an old version's" }],
        ]);
        assert.deepEqual(Object.keys(elementsOfScript(elements, checked)), [
            "click:the Anmelden button",
        ]);
    });
});

describe("suggested script lines", () => {
    it("writes parameters as params, secrets as secret() and the check as expect", async () => {
        const { recording: rec, inner } = recording();
        inner.parameters.push({ name: "start_time", description: "time", example: "08:30" });
        inner.paramValues.start_time = "08:30";
        inner.secrets.push({
            variable: "password",
            kind: "password",
            secret: "browser/x/password",
        });
        assert.equal(
            inner.suggestedLine(
                {
                    selector: "xpath=/a",
                    description: "the course tile 08:30 BASE",
                    method: "click",
                },
                { text: "Buchen" },
            ),
            'click(`the course tile ${params.start_time} BASE`, { expect: { text: "Buchen" } });',
        );
        assert.equal(
            inner.suggestedLine(
                {
                    selector: "xpath=/b",
                    description: "the password field",
                    method: "fill",
                    arguments: ["%password%"],
                },
                undefined,
            ),
            'fill("the password field", secret("password"));',
        );
        await rec.close();
    });

    it("turns a proposed expectation into the script's form", () => {
        assert.deepEqual(toScriptExpect({ urlMatches: "/orders/\\d+/details\\.html" }), {
            url: "/orders/*/details.html",
        });
        assert.deepEqual(toScriptExpect({ visibleText: "Willkommen", absentText: "Anmelden" }), {
            text: "Willkommen",
            absent: "Anmelden",
        });
        assert.equal(toScriptExpect(undefined), undefined);
        assert.equal(optionsText({ expect: undefined }), "");
        assert.equal(
            optionsText({ expect: { url: "/home" }, gate: true }),
            ', { expect: { url: "/home" }, gate: true }',
        );
    });
});

describe("remarks between tool calls", () => {
    it("shows the remark before the notes its tool call posts", async () => {
        const { recording: rec, inner } = recording();
        let call = 0;
        const usage = {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
        };
        const model = new MockLanguageModelV4({
            doStream: async () => {
                call += 1;
                const chunks =
                    call === 1
                        ? [
                              { type: "text-start", id: "t" },
                              { type: "text-delta", id: "t", delta: "Ich lege den Parameter an." },
                              { type: "text-end", id: "t" },
                              { type: "tool-input-start", id: "c1", toolName: "define_parameter" },
                              {
                                  type: "tool-call",
                                  toolCallId: "c1",
                                  toolName: "define_parameter",
                                  input: JSON.stringify({
                                      name: "selection",
                                      description: "which messages",
                                      example: "die neueste",
                                      currentValue: "die neueste",
                                  }),
                              },
                              {
                                  type: "finish",
                                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                                  usage,
                              },
                          ]
                        : [
                              { type: "text-start", id: "t2" },
                              { type: "text-delta", id: "t2", delta: "Fertig." },
                              { type: "text-end", id: "t2" },
                              {
                                  type: "finish",
                                  finishReason: { unified: "stop", raw: "stop" },
                                  usage,
                              },
                          ];
                return { stream: simulateReadableStream({ chunks }) as never };
            },
        });
        (inner as unknown as { recorder: unknown }).recorder = {
            model,
            label: "mock/recorder",
            provider: "mock",
            modelId: "recorder",
        };
        (inner as unknown as { history: unknown[] }).history = [{ role: "user", content: "Los" }];
        const result = await (
            inner as unknown as { runPilotCall(): Promise<{ text: string }> }
        ).runPilotCall();
        assert.equal(result.text.trim(), "Fertig.");
        const texts = rec.state().messages.map((message) => message.text);
        const remark = texts.indexOf("Ich lege den Parameter an.");
        const note = texts.findIndex((text) => text.includes("selection"));
        assert.ok(remark >= 0, JSON.stringify(texts));
        assert.ok(note > remark, JSON.stringify(texts));
        await rec.close();
    });
});

describe("stopping a turn", () => {
    it("ends a tool call that hangs as soon as the user stops", async () => {
        const { recording: rec, inner } = recording();
        const internals = inner as unknown as {
            turnAbort: AbortController | undefined;
            withActivity(
                tools: Record<string, unknown>,
            ): Record<string, { execute: (input: unknown, options: unknown) => Promise<unknown> }>;
        };
        const turn = new AbortController();
        internals.turnAbort = turn;
        const wrapped = internals.withActivity({
            observe: { execute: () => new Promise(() => undefined) },
        });
        const pending = wrapped.observe?.execute({ instruction: "the Save button" }, {});
        setTimeout(() => rec.stop(), 10);
        assert.deepEqual(await pending, { ok: false, error: "stopped by the user" });
        await rec.close();
    });
});
