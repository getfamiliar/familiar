import type {
    CliCommandNode,
    FamiliarCliApi,
    Logger,
    WebSocketConnectionInfo,
    WebSocketPeer,
} from "@getfamiliar/shared";
import { CliSession, type GroupSignaller, type PtySpawner } from "./CliSession.js";
import { BLOCKED_COMMANDS } from "./CommandLine.js";

/** What the service needs from the plugin context. */
export interface CliSessionServiceDeps {
    readonly cli: FamiliarCliApi;
    readonly logger: Logger;
    readonly spawnPty: PtySpawner;
    readonly signalGroup: GroupSignaller;
    readonly baseEnv: NodeJS.ProcessEnv;
}

/**
 * All console connections of the running plugin: opens a
 * {@link CliSession} per socket, hands each the command tree for
 * completion and closes them all on plugin stop.
 */
export class CliSessionService {
    private readonly deps: CliSessionServiceDeps;
    private readonly sessions = new Set<CliSession>();
    /** The tree, described once per plugin start (`null` when it cannot be described). */
    private commandTree: Promise<CliCommandNode | null> | null = null;

    /** @param deps Context pieces and process helpers. */
    constructor(deps: CliSessionServiceDeps) {
        this.deps = deps;
    }

    /**
     * Take a new authenticated socket.
     *
     * @param peer The socket.
     * @param info Who connected.
     */
    onConnection(peer: WebSocketPeer, info: WebSocketConnectionInfo): void {
        const session = new CliSession(peer, {
            cli: this.deps.cli,
            spawnPty: this.deps.spawnPty,
            signalGroup: this.deps.signalGroup,
            logger: this.deps.logger,
            user: info.principal.login,
            baseEnv: this.deps.baseEnv,
            onClosed: () => this.sessions.delete(session),
        });
        this.sessions.add(session);
        void this.describeCommands().then((commands) =>
            session.send({ type: "hello", commands, blockedCommands: BLOCKED_COMMANDS }),
        );
    }

    /** Close every session (kills running commands). */
    closeAll(): void {
        for (const session of [...this.sessions]) {
            session.close();
        }
    }

    /**
     * The CLI's command tree without the blocked root commands, cached.
     *
     * @returns The tree, or `null` when the host cannot describe it.
     */
    private describeCommands(): Promise<CliCommandNode | null> {
        if (this.commandTree === null) {
            this.commandTree = this.deps.cli.describeCommands().then(
                (root) => ({
                    ...root,
                    subCommands: root.subCommands.filter(
                        (sub) => !BLOCKED_COMMANDS.includes(sub.name),
                    ),
                }),
                (err: unknown) => {
                    const reason = err instanceof Error ? err.message : String(err);
                    this.deps.logger.warn(
                        `web-cli: no tab completion, the command tree is unavailable: ${reason}`,
                    );
                    return null;
                },
            );
        }
        return this.commandTree;
    }
}
