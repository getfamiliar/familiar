/**
 * Messages between the console page and the host, JSON text frames over
 * the plugin socket `/plugins/web-cli/terminal`.
 *
 * Free of node imports: the page uses the same types.
 */

import type { CliCommandNode } from "@getfamiliar/shared";

/** Plugin id, also the route prefix of the page and its socket. */
export const WEB_CLI_PLUGIN_ID = "web-cli";

/** Path of the terminal socket below the plugin mount. */
export const TERMINAL_SOCKET_PATH = "/terminal";

/** Longest command line accepted. */
export const MAX_LINE_LENGTH = 8192;

/** Longest keyboard / paste chunk accepted while a command runs. */
export const MAX_INPUT_LENGTH = 65536;

/** Accepted terminal sizes. */
export const TERMINAL_SIZE_LIMITS = {
    minCols: 2,
    maxCols: 1000,
    minRows: 1,
    maxRows: 500,
} as const;

/** Page → host. */
export type ClientMessage =
    /** Run a command line (only while no command runs). */
    | { readonly type: "run"; readonly line: string }
    /** Keystrokes / pasted text for the running command. */
    | { readonly type: "input"; readonly data: string }
    /** The terminal's size changed (also sent once before the first `run`). */
    | { readonly type: "resize"; readonly cols: number; readonly rows: number };

/** Host → page. */
export type ServerMessage =
    /** Sent once after connecting: the command tree for completion (`null` when unknown) and the blocked commands. */
    | {
          readonly type: "hello";
          readonly commands: CliCommandNode | null;
          readonly blockedCommands: readonly string[];
      }
    /** The command line was accepted and the process started. */
    | { readonly type: "started" }
    /** Terminal output of the running command. */
    | { readonly type: "output"; readonly data: string }
    /** The command ended; the console is ready for the next line. */
    | { readonly type: "exit"; readonly exitCode: number; readonly signal: number | null }
    /** The line was refused or the process could not start; the console stays ready. */
    | { readonly type: "refused"; readonly message: string };

/**
 * Parse and validate a frame from the page.
 *
 * @param frame The raw frame.
 * @returns The message, or `null` for anything malformed (binary, bad JSON, unknown type, out of limits).
 */
export function parseClientMessage(frame: string | Uint8Array): ClientMessage | null {
    if (typeof frame !== "string") {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(frame);
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) {
        return null;
    }
    const message = parsed as Record<string, unknown>;
    switch (message.type) {
        case "run":
            return typeof message.line === "string" && message.line.length <= MAX_LINE_LENGTH
                ? { type: "run", line: message.line }
                : null;
        case "input":
            return typeof message.data === "string" && message.data.length <= MAX_INPUT_LENGTH
                ? { type: "input", data: message.data }
                : null;
        case "resize":
            return isSize(
                message.cols,
                TERMINAL_SIZE_LIMITS.minCols,
                TERMINAL_SIZE_LIMITS.maxCols,
            ) && isSize(message.rows, TERMINAL_SIZE_LIMITS.minRows, TERMINAL_SIZE_LIMITS.maxRows)
                ? { type: "resize", cols: message.cols, rows: message.rows }
                : null;
        default:
            return null;
    }
}

/**
 * Whether a value is an integer within limits.
 *
 * @param value The value.
 * @param min Lowest allowed.
 * @param max Highest allowed.
 * @returns Whether it fits.
 */
function isSize(value: unknown, min: number, max: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
