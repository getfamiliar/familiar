import type { PtyProcess, PtySpawner } from "./CliSession.js";

/**
 * Start a process in a pseudo terminal with `@lydell/node-pty` (node-pty
 * with prebuilt binaries per platform, so no compiler on the host). The
 * module is imported on first use, so a platform without a prebuilt
 * binary fails the command with a clear message instead of the plugin.
 *
 * @param file Executable.
 * @param args Its arguments (never interpreted by a shell).
 * @param options Size, cwd and environment.
 * @returns The started process.
 */
export const spawnNodePty: PtySpawner = async (file, args, options): Promise<PtyProcess> => {
    const pty = await import("@lydell/node-pty");
    const child = pty.spawn(file, [...args], {
        name: "xterm-256color",
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env,
    });
    return {
        get pid() {
            return child.pid;
        },
        onData: (listener) => {
            child.onData(listener);
        },
        onExit: (listener) => {
            child.onExit(listener);
        },
        write: (data) => child.write(data),
        resize: (cols, rows) => child.resize(cols, rows),
        pause: () => child.pause(),
        resume: () => child.resume(),
    };
};

/**
 * Signal a whole process group.
 *
 * @param processGroupId The group id (the session leader's pid).
 * @param signal The signal.
 * @throws {Error} `ESRCH` when the group is gone, as `process.kill` does.
 */
export function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
    process.kill(-processGroupId, signal);
}
