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
     * The CLI's command tree without the blocked root commands. Asked per
     * connection, because plugins can be added to the running daemon.
     *
     * @returns The tree, or `null` when the host cannot describe it.
     */
    private async describeCommands(): Promise<CliCommandNode | null> {
        try {
            const root = await this.deps.cli.describeCommands();
            return {
                ...root,
                subCommands: root.subCommands.filter((sub) => !BLOCKED_COMMANDS.includes(sub.name)),
            };
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            this.deps.logger.warn(
                `web-cli: no tab completion, the command tree is unavailable: ${reason}`,
            );
            return null;
        }
    }
}
