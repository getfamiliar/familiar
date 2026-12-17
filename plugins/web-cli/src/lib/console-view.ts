import type { CliCommandNode } from "@getfamiliar/shared";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import {
    type ClientMessage,
    type ServerMessage,
    TERMINAL_SOCKET_PATH,
} from "../host/TerminalProtocol.ts";
import { completeCommandLine } from "./completion.ts";
import { LineEditor } from "./line-editor.ts";
import { TERMINAL_THEME } from "./terminal-theme.ts";

/** localStorage key of the command history. */
const HISTORY_STORAGE_KEY = "familiar.web-cli.history";

/** The prompt (bold cyan `familiar`, dim `›`) and its visible width. */
const PROMPT = "\x1b[1;36mfamiliar\x1b[0m \x1b[2m›\x1b[0m ";
const PROMPT_WIDTH = "familiar › ".length;

/** What the console is doing. */
type ConsoleState = "connecting" | "idle" | "starting" | "running" | "closed";

/**
 * Mount the console into an element: an xterm terminal connected to the
 * plugin's terminal socket. While idle the {@link LineEditor} owns the
 * keyboard; while a command runs, keystrokes go to its pseudo terminal.
 *
 * @param element Where to render (fills it).
 * @param basePath Route prefix of the plugin (`/plugins/web-cli`), also the socket's.
 * @returns Unmount function (closes the socket, which ends a running command).
 */
export function mountConsole(element: HTMLElement, basePath: string): () => void {
    const terminal = new Terminal({
        cursorBlink: true,
        fontFamily:
            '"Geist Mono Variable", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 13,
        // 1.0: block characters (▀▄█) fill exactly one cell, so half-block
        // QR codes (e.g. `whatsapp link`) keep square modules.
        lineHeight: 1,
        scrollback: 5000,
        theme: TERMINAL_THEME,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(new WebLinksAddon());
    terminal.open(element);

    let state: ConsoleState = "connecting";
    let socket: WebSocket | null = null;
    let commands: CliCommandNode | null = null;
    let hasGreeted = false;

    const editor = new LineEditor(terminal, {
        prompt: PROMPT,
        promptWidth: PROMPT_WIDTH,
        history: loadHistory(),
        onHistoryChange: saveHistory,
        complete: (textBeforeCursor) =>
            commands === null
                ? { from: textBeforeCursor.length, candidates: [] }
                : completeCommandLine(commands, textBeforeCursor),
    });

    /**
     * Send a message if the socket is open.
     *
     * @param message The message.
     */
    const send = (message: ClientMessage): void => {
        if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(message));
        }
    };

    /** Make sure the next output starts in column 0. */
    const ensureLineStart = (): void => {
        if (terminal.buffer.active.cursorX !== 0) {
            terminal.write("\r\n");
        }
    };

    /** Show the prompt and give the keyboard to the editor. */
    const becomeIdle = (): void => {
        state = "idle";
        editor.activate();
    };

    /**
     * Handle a submitted line: local commands, else run it on the host.
     *
     * @param line The line.
     */
    const submit = (line: string): void => {
        const trimmed = line.trim();
        if (trimmed === "clear") {
            editor.clearScreen();
            becomeIdle();
            return;
        }
        state = "starting";
        send({ type: "run", line: trimmed === "help" ? "--help" : line });
    };

    /**
     * React to a message from the host.
     *
     * @param message The message.
     */
    const onServerMessage = (message: ServerMessage): void => {
        switch (message.type) {
            case "hello":
                commands = message.commands;
                if (!hasGreeted) {
                    hasGreeted = true;
                    terminal.write(greeting(message.blockedCommands));
                }
                becomeIdle();
                return;
            case "started":
                state = "running";
                return;
            case "output":
                terminal.write(message.data);
                return;
            case "exit":
                ensureLineStart();
                if (message.exitCode !== 0) {
                    terminal.write(`\x1b[2m[exit ${message.exitCode}]\x1b[0m\r\n`);
                }
                becomeIdle();
                return;
            case "refused":
                ensureLineStart();
                terminal.write(`\x1b[31m${message.message}\x1b[0m\r\n`);
                becomeIdle();
                return;
        }
    };

    /** Open the socket (again). */
    const connect = (): void => {
        state = "connecting";
        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const opened = new WebSocket(
            `${protocol}//${location.host}${basePath}${TERMINAL_SOCKET_PATH}`,
        );
        socket = opened;
        opened.addEventListener("open", () => {
            send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
        });
        opened.addEventListener("message", (event) => {
            if (typeof event.data === "string") {
                onServerMessage(JSON.parse(event.data) as ServerMessage);
            }
        });
        opened.addEventListener("close", () => {
            if (socket !== opened) {
                return;
            }
            socket = null;
            state = "closed";
            editor.deactivate();
            ensureLineStart();
            terminal.write(
                "\x1b[33mDisconnected from the host. Press Enter to reconnect.\x1b[0m\r\n",
            );
        });
    };

    terminal.onData((data) => {
        if (state === "running") {
            send({ type: "input", data });
            return;
        }
        if (state === "closed") {
            if (data === "\r") {
                connect();
            }
            return;
        }
        const line = editor.handleData(data);
        if (line !== null) {
            submit(line);
        }
    });
    terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
    terminal.attachCustomKeyEventHandler((event) => {
        const isModified = event.ctrlKey || event.metaKey;
        // Ctrl+C with a selection copies it (like Windows Terminal), without
        // one it stays the interrupt. The browser can't copy it itself: the
        // selection lives in xterm, not in the page.
        if (isModified && event.key.toLowerCase() === "c" && terminal.hasSelection()) {
            if (event.type === "keydown") {
                event.preventDefault();
                void copyText(terminal.getSelection());
                terminal.clearSelection();
            }
            return false;
        }
        // Paste goes to the browser, which hands it to xterm.
        return !(isModified && event.key.toLowerCase() === "v");
    });

    let fitFrame = 0;
    const resizeObserver = new ResizeObserver(() => {
        cancelAnimationFrame(fitFrame);
        fitFrame = requestAnimationFrame(() => fit.fit());
    });
    resizeObserver.observe(element);

    fit.fit();
    terminal.focus();
    connect();

    return () => {
        const open = socket;
        socket = null;
        open?.close();
        cancelAnimationFrame(fitFrame);
        resizeObserver.disconnect();
        terminal.dispose();
    };
}

/**
 * Put text on the clipboard. The Clipboard API needs a secure context
 * (https or localhost); plain http on the LAN falls back to a copy
 * command on a temporary text area. A failure is logged — the
 * context menu's copy still works.
 *
 * @param text The text.
 */
async function copyText(text: string): Promise<void> {
    if (navigator.clipboard !== undefined && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return;
        } catch (error) {
            console.warn("web-cli: clipboard write failed, trying the copy command", error);
        }
    }
    const focused = document.activeElement;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    try {
        if (!document.execCommand("copy")) {
            console.warn("web-cli: the copy command was refused");
        }
    } finally {
        area.remove();
        if (focused instanceof HTMLElement) {
            focused.focus();
        }
    }
}

/**
 * The welcome text.
 *
 * @param blockedCommands Commands the console refuses.
 * @returns ANSI text ending with a line break.
 */
function greeting(blockedCommands: readonly string[]): string {
    const lines = [
        "\x1b[1mfamiliar console\x1b[0m — runs familiar CLI commands on the host.",
        "\x1b[2mType \x1b[0mhelp\x1b[2m for the command list, \x1b[0m<command> --help\x1b[2m for details; Tab completes, ↑/↓ browse the history, \x1b[0mclear\x1b[2m clears the screen.\x1b[0m",
        `\x1b[2mNot available here: ${blockedCommands.join(", ")}.\x1b[0m`,
        "",
    ];
    return `${lines.join("\r\n")}\r\n`;
}

/**
 * The saved command history.
 *
 * @returns Lines, oldest first (empty when nothing is saved or storage is unavailable).
 */
function loadHistory(): string[] {
    try {
        const saved = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) ?? "[]") as unknown;
        return Array.isArray(saved)
            ? saved.filter((line): line is string => typeof line === "string")
            : [];
    } catch (err) {
        console.warn("web-cli: could not read the command history", err);
        return [];
    }
}

/**
 * Save the command history.
 *
 * @param history Lines, oldest first.
 */
function saveHistory(history: readonly string[]): void {
    try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history));
    } catch (err) {
        console.warn("web-cli: could not save the command history", err);
    }
}
