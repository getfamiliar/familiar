import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { AgentRunRow, ToolRunContext } from "@getfamiliar/shared";
import { HandlerFile } from "../HandlerFile.js";
import { buildFsTools } from "./fs.js";
import { buildHandlerReadNote } from "./HandlerReadNote.js";

const CONFIG_VAR = "FAMILIAR_CONTAINER_CONFIG";

let root: string;
let previousConfig: string | undefined;

beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "handler-read-note-test-"));
    HandlerFile.setWorkspaceRoot(root);
    previousConfig = process.env[CONFIG_VAR];
    process.env[CONFIG_VAR] = JSON.stringify({ "core.writablePaths": ["wiki/**"] });
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (previousConfig === undefined) {
        delete process.env[CONFIG_VAR];
    } else {
        process.env[CONFIG_VAR] = previousConfig;
    }
});

/**
 * Write a workspace file, creating parents.
 *
 * @param rel Workspace-relative path.
 * @param contents File content.
 * @returns The content written.
 */
function touch(rel: string, contents: string): string {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, contents);
    return contents;
}

const CHAT_RUN = { topic: "chat:web", isExactTopic: false } as const;
const CHAT_HANDLER = "---\nmodel: smart\noutputChat: true\nserial: chat\n---\nChat.\n";
const DIGEST_HANDLER =
    "---\nmodel: fast\nmaxSteps: 30\ntools: core, mail_*\n---\nWrite the digest.\n";

test("a foreign handler gets a note naming the differing settings and start_subagent", () => {
    touch("chat/index.md", CHAT_HANDLER);
    const source = touch("mail/digest.md", DIGEST_HANDLER);
    const note = buildHandlerReadNote("mail/digest.md", source, CHAT_RUN);
    assert.ok(note !== null);
    assert.match(note, /^<note: this is the handler for topic `mail:digest`/);
    assert.match(note, /model fast \(this run: smart\)/);
    assert.match(note, /maxSteps 30 \(this run: 15\)/);
    assert.match(note, /tools core, mail_\* \(this run: core\)/);
    assert.match(note, /outputChat false \(this run: true\)/);
    assert.match(note, /start_subagent with topic "mail:digest"/);
    assert.ok(note.endsWith(">\n"));
});

test("the run's own handler gets no note", () => {
    const source = touch("chat/index.md", CHAT_HANDLER);
    assert.equal(buildHandlerReadNote("chat/index.md", source, CHAT_RUN), null);
});

test("without a known caller the note leaves out the comparison", () => {
    const source = touch("mail/digest.md", DIGEST_HANDLER);
    const note = buildHandlerReadNote("mail/digest.md", source, undefined);
    assert.ok(note?.includes("not in this run. To execute or test it"));
});

test("knowledge files, skill recipes, writable paths and root files get no note", () => {
    touch("chat/index.md", CHAT_HANDLER);
    const cases: Array<[string, string]> = [
        ["people/anna.md", "# Anna\n"],
        ["people/bob.md", "---\nname: Bob\n---\nA colleague.\n"],
        ["skills/jira/SKILL.md", "---\nname: jira\ntools: jira_*\n---\nHow to.\n"],
        ["wiki/notes/handler.md", "---\nmodel: fast\n---\nNot a handler.\n"],
        ["SOUL.md", "---\nmodel: fast\n---\nSoul.\n"],
    ];
    for (const [rel, contents] of cases) {
        const source = touch(rel, contents);
        assert.equal(buildHandlerReadNote(rel, source, CHAT_RUN), null, rel);
    }
});

test("a handler that would not load gets the load error", () => {
    touch("chat/index.md", CHAT_HANDLER);
    const source = touch("mail/digest.md", "---\nmodel: fast\nmaxSteps: lots\n---\nBody.\n");
    const note = buildHandlerReadNote("mail/digest.md", source, CHAT_RUN);
    assert.ok(note !== null);
    assert.match(
        note,
        /^<note: this handler \(topic `mail:digest`\) would fail to load: mail\/digest\.md: .*maxSteps/,
    );
    assert.ok(!note.includes(root), "the absolute workspace path is stripped");
});

test("broken YAML in a topic-shaped file is reported as a load error", () => {
    const source = touch("mail/digest.md", "---\nmodel: [fast\n---\nBody.\n");
    assert.match(
        buildHandlerReadNote("mail/digest.md", source, CHAT_RUN) ?? "",
        /would fail to load/,
    );
});

/**
 * Run `fs_read` for a chat:web run.
 *
 * @param input The tool input.
 * @returns The tool output.
 */
async function readAsChatRun(input: { path: string; offset?: number }): Promise<string> {
    const ctx: ToolRunContext = {
        limit: 10_000,
        spill: async () => {
            throw new Error("fs_read must not spill");
        },
    };
    const parent = {
        id: "run-1",
        topic: "chat:web",
        isExactTopic: false,
    } as unknown as AgentRunRow;
    const execute = buildFsTools(parent, ctx, 1_000_000).fs_read?.execute;
    assert.ok(execute);
    // biome-ignore lint/suspicious/noExplicitAny: SDK's options type isn't needed for these tests.
    return (await (execute as any)(input, {})) as string;
}

test("fs_read puts the note between header and content of the first chunk only", async () => {
    touch("chat/index.md", CHAT_HANDLER);
    touch("mail/digest.md", DIGEST_HANDLER);
    const total = Buffer.byteLength(DIGEST_HANDLER);
    const first = await readAsChatRun({ path: "mail/digest.md" });
    const [header, note, ...rest] = first.split("\n");
    assert.equal(header, `<file: mail/digest.md, bytes 1-${total} of ${total}>`);
    assert.match(note, /^<note: this is the handler for topic `mail:digest`/);
    assert.equal(rest.join("\n"), DIGEST_HANDLER);

    const later = await readAsChatRun({ path: "mail/digest.md", offset: 5 });
    assert.ok(!later.includes("<note:"));
});
