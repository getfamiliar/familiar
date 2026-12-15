import type { Logger, WebSocketPeer } from "@getfamiliar/shared";
import {
    BLOCKED_COMMANDS,
    CommandLineError,
    findBlockedCommand,
    stripFamiliarPrefix,
    tokenizeCommandLine,
} from "./CommandLine.js";
import { type ClientMessage, parseClientMessage, type ServerMessage } from "./TerminalProtocol.js";

/** The part of a node-pty process the session uses. */
export interface PtyProcess {
    readonly pid: number;
    onData(listener: (data: string) => void): void;
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    pause(): void;
    resume(): void;
}

/** Options for {@link PtySpawner}. */
export interface PtySpawnOptions {
    readonly cols: number;
    readonly rows: number;
    readonly cwd: string;
    readonly env: Record<string, string>;
}

/** Starts a process in a new pseudo terminal (node-pty's `spawn`, injectable for tests). */
export type PtySpawner = (
    file: string,
    args: readonly string[],
    options: PtySpawnOptions,
) => Promise<PtyProcess>;

/** Sends a signal to a process group (`process.kill(-pgid, signal)`, injectable for tests). */
export type GroupSignaller = (processGroupId: number, signal: NodeJS.Signals) => void;

/** How to run the CLI (`ctx.cli` without the tree). */
export interface CliInvocation {
    readonly command: string;
    readonly args: readonly string[];
    readonly homeDir: string;
}

/** What a session needs. */
export interface CliSessionDeps {
    readonly cli: CliInvocation;
    readonly spawnPty: PtySpawner;
    readonly signalGroup: GroupSignaller;
    readonly logger: Logger;
    /** Who is connected (for the log). */
    readonly user: string;
    /** Environment of the daemon, the base of the child's. */
    readonly baseEnv: NodeJS.ProcessEnv;
    /** Called once when the session closed (socket gone or {@link CliSession.close}). */
    readonly onClosed?: () => void;
}

/** Terminal size until the page reports its own. */
const DEFAULT_SIZE = { cols: 80, rows: 24 } as const;

/** Grace period between SIGHUP and SIGKILL when a command is aborted. */
export const KILL_GRACE_MS = 3000;

/** Pause the pty when this many bytes wait in the socket. */
const PAUSE_ABOVE_BYTES = 1024 * 1024;

/** Resume it once the socket drained below this. */
const RESUME_BELOW_BYTES = 256 * 1024;

/** How often a paused pty checks the socket. */
const DRAIN_POLL_MS = 50;

/**
 * One console connection. Idle, it accepts a command line, splits it
 * into argv (no shell), refuses the blocked commands and runs
 * `familiar <argv>` in a pseudo terminal; while that runs, it relays
 * keystrokes and output until the process exits. At most one process
 * per connection; closing the connection kills it with its process
 * group.
 */
export class CliSession {
    private readonly deps: CliSessionDeps;
    private readonly peer: WebSocketPeer;
    private size: { cols: number; rows: number } = { ...DEFAULT_SIZE };
    private process: PtyProcess | null = null;
    /** Set while a `run` waits for the pty to start, so a second `run` is refused. */
    private isStarting = false;
    private drainTimer: ReturnType<typeof setInterval> | null = null;
    private killTimer: ReturnType<typeof setTimeout> | null = null;
    private isClosed = false;

    /**
     * @param peer The page's socket.
     * @param deps Spawner, CLI invocation, logger.
     */
    constructor(peer: WebSocketPeer, deps: CliSessionDeps) {
        this.peer = peer;
        this.deps = deps;
        peer.onMessage((frame) => this.onFrame(frame));
        peer.onClose(() => this.close());
    }

    /**
     * Send a message to the page (dropped once the socket closed).
     *
     * @param message The message.
     */
    send(message: ServerMessage): void {
        this.peer.send(JSON.stringify(message));
    }

    /** Whether a command is running (or starting). */
    get isRunning(): boolean {
        return this.process !== null || this.isStarting;
    }

    /**
     * End the session: kill a running command and its process group.
     * Safe to call more than once.
     */
    close(): void {
        if (this.isClosed) {
            return;
        }
        this.isClosed = true;
        this.deps.onClosed?.();
        this.stopDrainPolling();
        if (this.process !== null) {
            this.killGroup(this.process);
        }
        if (this.peer.isOpen) {
            this.peer.close(1001, "console closed");
        }
    }

    /**
     * Handle one frame from the page.
     *
     * @param frame The raw frame.
     */
    private onFrame(frame: string | Uint8Array): void {
        const message = parseClientMessage(frame);
        if (message === null) {
            this.deps.logger.warn(`web-cli: ignored a malformed frame from ${this.deps.user}`);
            return;
        }
        this.handle(message);
    }

    /**
     * Dispatch a parsed message.
     *
     * @param message The message.
     */
    private handle(message: ClientMessage): void {
        switch (message.type) {
            case "resize":
                this.size = { cols: message.cols, rows: message.rows };
                this.process?.resize(message.cols, message.rows);
                return;
            case "input":
                this.process?.write(message.data);
                return;
            case "run":
                void this.run(message.line);
                return;
        }
    }

    /**
     * Run a command line: split, check, spawn.
     *
     * @param line The submitted line.
     */
    private async run(line: string): Promise<void> {
        if (this.isRunning) {
            this.send({ type: "refused", message: "a command is still running" });
            return;
        }
        let argv: string[];
        try {
            argv = stripFamiliarPrefix(tokenizeCommandLine(line));
        } catch (err) {
            if (err instanceof CommandLineError) {
                this.send({ type: "refused", message: err.message });
                return;
            }
            throw err;
        }
        if (argv.length === 0) {
            argv = ["--help"];
        }
        const blocked = findBlockedCommand(argv);
        if (blocked !== null) {
            this.send({
                type: "refused",
                message: `"familiar ${blocked}" is not available in the web console (blocked: ${BLOCKED_COMMANDS.join(", ")}). Run it in a terminal on the host.`,
            });
            return;
        }
        this.isStarting = true;
        const commandText = `familiar ${argv.join(" ")}`;
        let started: PtyProcess;
        try {
            started = await this.deps.spawnPty(
                this.deps.cli.command,
                [...this.deps.cli.args, ...argv],
                {
                    ...this.size,
                    cwd: this.deps.cli.homeDir,
                    env: this.childEnv(),
                },
            );
        } catch (err) {
            this.isStarting = false;
            const reason = err instanceof Error ? err.message : String(err);
            this.deps.logger.error(
                `web-cli: could not start "${commandText}" for ${this.deps.user}: ${reason}`,
            );
            this.send({ type: "refused", message: `could not start the command: ${reason}` });
            return;
        }
        this.isStarting = false;
        if (this.isClosed) {
            this.killGroup(started);
            return;
        }
        this.process = started;
        this.deps.logger.info(
            `web-cli: ${this.deps.user} runs "${commandText}" (pid ${started.pid})`,
        );
        this.send({ type: "started" });
        started.onData((data) => this.onOutput(started, data));
        started.onExit(({ exitCode, signal }) =>
            this.onExit(started, commandText, exitCode, signal),
        );
    }

    /**
     * Relay output and pause the pty while the socket is backed up.
     *
     * @param pty The process that wrote.
     * @param data The output.
     */
    private onOutput(pty: PtyProcess, data: string): void {
        if (pty !== this.process) {
            return;
        }
        this.send({ type: "output", data });
        if (this.drainTimer === null && this.peer.bufferedAmount > PAUSE_ABOVE_BYTES) {
            pty.pause();
            this.drainTimer = setInterval(() => {
                if (this.peer.bufferedAmount < RESUME_BELOW_BYTES || !this.peer.isOpen) {
                    this.stopDrainPolling();
                    pty.resume();
                }
            }, DRAIN_POLL_MS);
        }
    }

    /**
     * The command ended: report it and become idle.
     *
     * @param pty The process that exited.
     * @param commandText The command for the log.
     * @param exitCode Its exit code.
     * @param signal The signal that ended it, if any.
     */
    private onExit(
        pty: PtyProcess,
        commandText: string,
        exitCode: number,
        signal: number | undefined,
    ): void {
        if (this.killTimer !== null) {
            clearTimeout(this.killTimer);
            this.killTimer = null;
        }
        if (pty !== this.process) {
            return;
        }
        this.process = null;
        this.stopDrainPolling();
        this.deps.logger.info(
            `web-cli: "${commandText}" of ${this.deps.user} ended with exit code ${exitCode}${signal ? ` (signal ${signal})` : ""}`,
        );
        this.send({ type: "exit", exitCode, signal: signal ? signal : null });
    }

    /**
     * Hang up the process group (the CLI and everything it started, such
     * as `docker exec` or `npm`), then kill it after a grace period.
     * node-pty makes the child a session leader, so its pid is the group id.
     *
     * @param pty The process to end.
     */
    private killGroup(pty: PtyProcess): void {
        this.trySignal(pty.pid, "SIGHUP");
        this.killTimer = setTimeout(() => {
            this.killTimer = null;
            this.trySignal(pty.pid, "SIGKILL");
        }, KILL_GRACE_MS);
        this.killTimer.unref?.();
    }

    /**
     * Signal a process group, tolerating one that is already gone.
     *
     * @param processGroupId The group id.
     * @param signal The signal.
     */
    private trySignal(processGroupId: number, signal: NodeJS.Signals): void {
        try {
            this.deps.signalGroup(processGroupId, signal);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
                return;
            }
            const reason = err instanceof Error ? err.message : String(err);
            this.deps.logger.warn(
                `web-cli: could not send ${signal} to process group ${processGroupId}: ${reason}`,
            );
        }
    }

    /** Stop waiting for the socket to drain. */
    private stopDrainPolling(): void {
        if (this.drainTimer !== null) {
            clearInterval(this.drainTimer);
            this.drainTimer = null;
        }
    }

    /**
     * The child's environment: the daemon's, plus a capable terminal and
     * the instance folder.
     *
     * @returns The environment.
     */
    private childEnv(): Record<string, string> {
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(this.deps.baseEnv)) {
            if (value !== undefined) {
                env[key] = value;
            }
        }
        env.TERM = "xterm-256color";
        env.COLORTERM = "truecolor";
        env.FAMILIAR_HOME = this.deps.cli.homeDir;
        return env;
    }
}
