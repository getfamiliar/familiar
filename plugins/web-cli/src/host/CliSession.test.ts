import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Logger, WebSocketPeer } from "@getfamiliar/shared";
import { CliSession, type PtyProcess, type PtySpawnOptions } from "./CliSession.js";
import { parseClientMessage, type ServerMessage } from "./TerminalProtocol.js";

/** A socket that records what the session sends. */
class FakePeer implements WebSocketPeer {
    readonly sent: ServerMessage[] = [];
    isOpen = true;
    bufferedAmount = 0;
    private messageHandler: (data: string | Uint8Array) => void = () => {};
    private closeHandler: (code: number, reason: string) => void = () => {};

    send(data: string | Uint8Array): void {
        this.sent.push(JSON.parse(String(data)) as ServerMessage);
    }
    close(): void {
        this.isOpen = false;
    }
    onMessage(handler: (data: string | Uint8Array) => void): void {
        this.messageHandler = handler;
    }
    onClose(handler: (code: number, reason: string) => void): void {
        this.closeHandler = handler;
    }
    receive(message: unknown): void {
        this.messageHandler(JSON.stringify(message));
    }
    drop(): void {
        this.isOpen = false;
        this.closeHandler(1001, "gone");
    }
}

/** A pty that records input and can be made to print and exit. */
class FakePty implements PtyProcess {
    readonly pid = 4242;
    readonly written: string[] = [];
    readonly sizes: [number, number][] = [];
    private dataListener: (data: string) => void = () => {};
    private exitListener: (event: { exitCode: number; signal?: number }) => void = () => {};

    onData(listener: (data: string) => void): void {
        this.dataListener = listener;
    }
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): void {
        this.exitListener = listener;
    }
    write(data: string): void {
        this.written.push(data);
    }
    resize(cols: number, rows: number): void {
        this.sizes.push([cols, rows]);
    }
    pause(): void {}
    resume(): void {}
    print(data: string): void {
        this.dataListener(data);
    }
    exit(exitCode: number): void {
        this.exitListener({ exitCode, signal: 0 });
    }
}

const noop = (): void => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as unknown as Logger;

/** Build a session with fakes. */
function setup() {
    const peer = new FakePeer();
    const pty = new FakePty();
    const spawned: { file: string; args: readonly string[]; options: PtySpawnOptions }[] = [];
    const signals: [number, string][] = [];
    const session = new CliSession(peer, {
        cli: {
            command: "/usr/bin/node",
            args: ["--enable-source-maps", "/opt/familiar.mjs"],
            homeDir: "/home/me/fam",
        },
        spawnPty: async (file, args, options) => {
            spawned.push({ file, args, options });
            return pty;
        },
        signalGroup: (pgid, signal) => {
            signals.push([pgid, signal]);
        },
        logger,
        user: "me",
        baseEnv: { PATH: "/usr/bin", UNSET: undefined },
    });
    return { peer, pty, spawned, signals, session };
}

/** Let the session's async run finish. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("CliSession", () => {
    it("runs familiar with the split argv in a pty and relays output and exit", async () => {
        const { peer, pty, spawned } = setup();
        peer.receive({ type: "resize", cols: 120, rows: 40 });
        peer.receive({ type: "run", line: "familiar events list --raw" });
        await settle();

        assert.equal(spawned.length, 1);
        assert.equal(spawned[0]?.file, "/usr/bin/node");
        assert.deepEqual(spawned[0]?.args, [
            "--enable-source-maps",
            "/opt/familiar.mjs",
            "events",
            "list",
            "--raw",
        ]);
        assert.equal(spawned[0]?.options.cols, 120);
        assert.equal(spawned[0]?.options.cwd, "/home/me/fam");
        assert.equal(spawned[0]?.options.env.FAMILIAR_HOME, "/home/me/fam");
        assert.equal(spawned[0]?.options.env.TERM, "xterm-256color");
        assert.equal("UNSET" in (spawned[0]?.options.env ?? {}), false);

        peer.receive({ type: "input", data: "y\r" });
        pty.print("hello\r\n");
        pty.exit(3);
        assert.deepEqual(pty.written, ["y\r"]);
        assert.deepEqual(peer.sent, [
            { type: "started" },
            { type: "output", data: "hello\r\n" },
            { type: "exit", exitCode: 3, signal: null },
        ]);
    });

    it("runs --help for an empty line", async () => {
        const { peer, spawned } = setup();
        peer.receive({ type: "run", line: "   " });
        await settle();
        assert.deepEqual(spawned[0]?.args.slice(2), ["--help"]);
    });

    it("refuses blocked commands, open quotes and a second command", async () => {
        const { peer, spawned } = setup();
        peer.receive({ type: "run", line: "familiar stop" });
        peer.receive({ type: "run", line: "events 'x" });
        await settle();
        assert.equal(spawned.length, 0);
        assert.equal(peer.sent[0]?.type, "refused");
        assert.match((peer.sent[0] as { message: string }).message, /familiar stop/);
        assert.deepEqual(peer.sent[1], { type: "refused", message: "unclosed quote" });

        peer.receive({ type: "run", line: "chat" });
        peer.receive({ type: "run", line: "events list" });
        await settle();
        assert.equal(spawned.length, 1);
        assert.deepEqual(peer.sent.slice(2), [
            { type: "refused", message: "a command is still running" },
            { type: "started" },
        ]);
    });

    it("hangs up the process group when the socket closes", async () => {
        const { peer, signals } = setup();
        peer.receive({ type: "run", line: "chat" });
        await settle();
        peer.drop();
        assert.deepEqual(signals, [[4242, "SIGHUP"]]);
    });

    it("forwards resizes to a running process", async () => {
        const { peer, pty } = setup();
        peer.receive({ type: "run", line: "chat" });
        await settle();
        peer.receive({ type: "resize", cols: 100, rows: 30 });
        assert.deepEqual(pty.sizes, [[100, 30]]);
    });
});

describe("parseClientMessage", () => {
    it("accepts well-formed messages", () => {
        assert.deepEqual(parseClientMessage('{"type":"run","line":"x"}'), {
            type: "run",
            line: "x",
        });
        assert.deepEqual(parseClientMessage('{"type":"resize","cols":80,"rows":24}'), {
            type: "resize",
            cols: 80,
            rows: 24,
        });
    });

    it("rejects malformed and oversized frames", () => {
        assert.equal(parseClientMessage(new Uint8Array([1])), null);
        assert.equal(parseClientMessage("{"), null);
        assert.equal(parseClientMessage('{"type":"exec","line":"x"}'), null);
        assert.equal(parseClientMessage('{"type":"resize","cols":0,"rows":24}'), null);
        assert.equal(parseClientMessage('{"type":"resize","cols":80.5,"rows":24}'), null);
        assert.equal(
            parseClientMessage(JSON.stringify({ type: "run", line: "x".repeat(9000) })),
            null,
        );
    });
});
