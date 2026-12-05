import { mkdirSync } from "node:fs";
import {
    EventBus,
    ensureNetwork,
    ISOLATED_NETWORK_NAME,
    type PostgresConnection,
    SHARED_NETWORK_NAME,
} from "@getfamiliar/shared";
import { password } from "@inquirer/prompts";
import type { Bootstrap } from "../Bootstrap.js";
import { isDaemonRunning } from "../commands/tools/render.js";
import { PostgresContainer } from "../db/PostgresContainer.js";
import type { SecretStore } from "./SecretStore.js";

/** A postgres connection for a CLI command, plus how to release it. */
export interface CliDatabase {
    readonly connection: PostgresConnection;
    /** Whether this command started postgres itself (no daemon was running). */
    readonly isTemporary: boolean;
    /** Close the connection and, when temporary, stop the postgres container. */
    close(): Promise<void>;
}

/**
 * Open the bus-state postgres for a CLI command. With a running daemon
 * that is the daemon's postgres; without one, the command starts the
 * postgres container itself (installing the schema) and stops it again
 * in {@link CliDatabase.close} — so commands that touch the secret store
 * don't need the daemon.
 *
 * @param boot Paths.
 * @param postgresPassword `core.postgresPassword`.
 * @returns The connection.
 * @throws Error when postgres can't be started or reached.
 */
export async function openCliDatabase(
    boot: Bootstrap,
    postgresPassword: string,
): Promise<CliDatabase> {
    const postgres = new PostgresContainer({
        dataPath: boot.dataDir,
        portFilePath: boot.postgresPortFile,
        password: postgresPassword,
    });
    const isTemporary = !isDaemonRunning(boot.pidFile);
    if (isTemporary) {
        mkdirSync(boot.tmpDir, { recursive: true });
        mkdirSync(boot.dataDir, { recursive: true });
        await ensureNetwork(SHARED_NETWORK_NAME);
        await ensureNetwork(ISOLATED_NETWORK_NAME, { internal: true });
        try {
            await postgres.start();
        } catch (error) {
            await postgres.stop();
            throw error;
        }
    }
    const connection = postgres.getConnection();
    if (isTemporary) {
        try {
            await new EventBus(connection).installSchema();
        } catch (error) {
            await connection.close();
            await postgres.stop();
            throw error;
        }
    }
    return {
        connection,
        isTemporary,
        close: async () => {
            await connection.close();
            if (isTemporary) {
                await postgres.stop();
            }
        },
    };
}

/**
 * Make a CLI process's vault usable: the configured path first, then
 * every other non-interactive path (host wrap, key file, reboot cache),
 * then — on a terminal — the passphrase or a recovery key at a hidden
 * prompt.
 *
 * @param store The CLI's secret store.
 * @throws Error when the store needs its first passphrase (run `unlock`),
 *   the input is wrong, or there is no terminal to ask on.
 */
export async function ensureCliUnlocked(store: SecretStore): Promise<void> {
    if (await store.vault.open()) {
        return;
    }
    if (await store.vault.openForMaintenance()) {
        return;
    }
    const status = await store.vault.status();
    if (status.isAwaitingPassphrase) {
        throw new Error(
            'The secret store has no passphrase yet — run "familiar secrets unlock" to set it.',
        );
    }
    if (!process.stdin.isTTY) {
        throw new Error(
            `The secret store is locked (${store.vault.lockedReason()}) and there is no terminal to ask for the passphrase.`,
        );
    }
    const input = await password({ message: "Passphrase or recovery key:", mask: "*" });
    await store.vault.openForMaintenance(input);
}
