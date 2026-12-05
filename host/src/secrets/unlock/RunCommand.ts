import { spawn } from "node:child_process";

/** Result of {@link runCommand}. */
export interface CommandResult {
    /** Exit code; `null` when the binary couldn't be started (e.g. not installed). */
    readonly code: number | null;
    readonly stdout: Buffer;
    readonly stderr: string;
}

/** Upper bound for helper commands (systemd-creds may wait for the TPM). */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * Run a helper binary with `input` on stdin and capture its output.
 * Arguments are passed as an array (no shell). Secret material only
 * ever travels over stdin/stdout, never on the command line.
 *
 * @param command Binary name, resolved via `PATH`.
 * @param args Arguments.
 * @param input Bytes written to stdin (stdin is closed after them).
 * @returns Exit code, stdout and stderr. A missing binary yields `code: null`.
 */
export function runCommand(
    command: string,
    args: readonly string[],
    input?: Uint8Array,
): Promise<CommandResult> {
    return new Promise((resolve) => {
        const child = spawn(command, [...args], {
            stdio: ["pipe", "pipe", "pipe"],
            timeout: COMMAND_TIMEOUT_MS,
        });
        const stdout: Buffer[] = [];
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        child.on("error", (error) => {
            resolve({ code: null, stdout: Buffer.alloc(0), stderr: error.message });
        });
        child.on("close", (code) => {
            resolve({ code, stdout: Buffer.concat(stdout), stderr: stderr.trim() });
        });
        child.stdin.on("error", () => {
            // The child exited before reading stdin; the close handler reports it.
        });
        child.stdin.end(input === undefined ? undefined : Buffer.from(input));
    });
}
