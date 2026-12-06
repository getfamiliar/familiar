import {
    BannerBus,
    createLogger,
    markdownTable,
    type PostgresConnection,
    prettyStdoutStream,
    SECRET_APPROVALS,
    type SecretApproval,
    type SecretInfo,
    writeMarkdown,
} from "@getfamiliar/shared";
import { confirm, password } from "@inquirer/prompts";
import { defineCommand } from "citty";
import { type Bootstrap, bootstrap } from "../Bootstrap.js";
import { renderReloadReport } from "../reload/DaemonReloader.js";
import { requestDaemonReload } from "../reload/ReloadClient.js";
import { syncRecoveryKeyBanner } from "../secrets/RecoveryKeyBanner.js";
import {
    groupSecretListing,
    SECRET_LIST_GROUP_DEPTH,
    type SecretListingRow,
} from "../secrets/SecretListing.js";
import { createSecretStore, type SecretStore } from "../secrets/SecretStore.js";
import type { AccessLogEntry } from "../secrets/SecretStoreDb.js";
import { ensureCliUnlocked, openCliDatabase } from "../secrets/SecretsCliSupport.js";
import { SecretsDaemonClient } from "../secrets/SecretsDaemonClient.js";
import type { SecretsGatewayStatus } from "../secrets/SecretsGateway.js";
import type { NewRecoveryKey, VaultStatus } from "../secrets/SecretVault.js";
import { HostConfigService } from "../utils/ConfigService.js";
import { isDaemonRunning } from "./tools/render.js";

/** Actor name of the CLI in the access log. */
const CLI_ACTOR = "cli";

/** Default number of access-log rows `secrets log` shows. */
const DEFAULT_LOG_LIMIT = 50;

/** Shared `--raw` flag of the markdown-reporting subcommands. */
const RAW_ARG = {
    type: "boolean",
    description: "Skip terminal styling and emit the raw markdown verbatim.",
    default: false,
} as const;

/** What a `familiar secrets` subcommand works with. */
export interface SecretsCliContext {
    readonly boot: Bootstrap;
    readonly store: SecretStore;
    readonly connection: PostgresConnection;
    /** Client of the running daemon's secrets gateway, or `null` when no daemon runs. */
    readonly daemon: SecretsDaemonClient | null;
}

/**
 * Run `fn` against the secret store. Uses the running daemon's postgres;
 * without a daemon, starts the postgres container for the duration of
 * the command and stops it afterwards — so no running daemon is needed.
 *
 * @param fn Work to do.
 * @returns What `fn` returns.
 */
export async function withSecrets<T>(fn: (context: SecretsCliContext) => Promise<T>): Promise<T> {
    const boot = bootstrap();
    const config = new HostConfigService(boot.configFile);
    const log = createLogger({
        component: "secrets",
        level: "warn",
        streams: [prettyStdoutStream()],
    });
    const database = await openCliDatabase(boot, config.getString("core.postgresPassword"));
    try {
        const connection = database.connection;
        const store = createSecretStore({ boot, config, connect: async () => connection, log });
        const daemonClient = new SecretsDaemonClient(boot);
        return await fn({
            boot,
            store,
            connection,
            daemon: !database.isTemporary && daemonClient.isAvailable() ? daemonClient : null,
        });
    } finally {
        await database.close();
    }
}

/**
 * Ask for a new passphrase twice.
 *
 * @throws Error when empty or the two entries differ.
 */
async function promptNewPassphrase(message = "New passphrase:"): Promise<string> {
    const first = await password({ message, mask: "*" });
    if (first.length === 0) {
        throw new Error("The passphrase must not be empty.");
    }
    const second = await password({ message: "Repeat the passphrase:", mask: "*" });
    if (first !== second) {
        throw new Error("The two passphrases differ — nothing changed.");
    }
    return first;
}

/**
 * Read a secret value: from stdin when it is piped (multi-line values
 * such as token caches), otherwise at a hidden prompt, twice.
 *
 * @throws Error on an empty value or mismatching entries.
 */
async function readSecretValue(name: string): Promise<string> {
    if (!process.stdin.isTTY) {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) {
            chunks.push(chunk as Buffer);
        }
        const piped = Buffer.concat(chunks)
            .toString("utf8")
            .replace(/\r?\n$/, "");
        if (piped.length === 0) {
            throw new Error(`${name}: empty value on stdin, nothing written.`);
        }
        return piped;
    }
    const first = await password({ message: `${name}:`, mask: "*" });
    if (first.length === 0) {
        throw new Error(`${name}: empty value, nothing written.`);
    }
    const second = await password({ message: "Repeat the value:", mask: "*" });
    if (first !== second) {
        throw new Error("The two entries differ — nothing written.");
    }
    return first;
}

/** @returns `value` as a {@link SecretApproval}, or `undefined` when absent. */
function parseApproval(value: unknown): SecretApproval | undefined {
    if (value === undefined || value === "") {
        return undefined;
    }
    if (!SECRET_APPROVALS.includes(value as SecretApproval)) {
        throw new Error(
            `--approval must be one of ${SECRET_APPROVALS.join(", ")} (got "${String(value)}").`,
        );
    }
    return value as SecretApproval;
}

/** @returns Markdown for a vault status. */
function renderStatus(status: VaultStatus | SecretsGatewayStatus, source: string): string {
    const lines = [
        `| | |`,
        `|---|---|`,
        `| Mode | ${status.mode} |`,
        `| Method | ${status.method ?? "(not initialized)"} |`,
        `| State | ${status.isUnlocked ? "unlocked" : `locked — ${status.lockedReason ?? ""}`} |`,
        `| Secrets | ${status.secretCount} |`,
        `| Recovery keys | ${status.recoveryKeyCount} |`,
        `| Source | ${source} |`,
    ];
    if (status.recoveryKeyCount === 0) {
        lines.push(
            "",
            "> No recovery key exists. Without one, a broken machine or a forgotten passphrase loses every secret — run `familiar secrets recovery-key add`.",
        );
    }
    return lines.join("\n");
}

/** @returns Markdown showing new recovery keys once. */
function renderRecoveryKeys(keys: readonly NewRecoveryKey[]): string {
    const blocks = keys.map((key) => {
        const words = key.words.split(" ");
        const rows: string[] = [];
        for (let index = 0; index < words.length; index += 4) {
            rows.push(
                words
                    .slice(index, index + 4)
                    .map(
                        (word, offset) =>
                            `${String(index + offset + 1).padStart(2, " ")}. ${word.padEnd(10, " ")}`,
                    )
                    .join(" "),
            );
        }
        return [
            `Recovery key \`${key.id}\`${key.label === null ? "" : ` (${key.label})`}:`,
            "",
            "```",
            ...rows,
            "```",
        ].join("\n");
    });
    return [
        ...blocks,
        "",
        "> Write these words down and keep them offline. They are shown **only now** and never stored — together with a database backup they restore every secret.",
    ].join("\n\n");
}

/** Keep the "no recovery key" banner in step after adding / removing recovery keys. */
async function syncBanner(context: SecretsCliContext): Promise<void> {
    const count = (await context.store.vault.listRecoveryKeys()).length;
    await syncRecoveryKeyBanner(new BannerBus(context.connection), count);
}

/**
 * Tell a running daemon which secrets changed, so it rebuilds what uses
 * them (inference providers, webserver proxies, MCP servers, plugins
 * declaring the names). Reports the outcome; without a daemon nothing
 * happens — it reads the store at its next start.
 *
 * @param context CLI context.
 * @param names Changed secret names.
 */
async function applyToDaemon(context: SecretsCliContext, names: readonly string[]): Promise<void> {
    if (!isDaemonRunning(context.boot.pidFile)) {
        return;
    }
    const report = await requestDaemonReload(context.boot, names);
    if (report !== null) {
        writeMarkdown(renderReloadReport(report));
    }
}

/** @returns Markdown table of access-log entries. */
function renderLog(entries: readonly AccessLogEntry[]): string {
    if (entries.length === 0) {
        return "No access-log entries.";
    }
    return markdownTable(
        ["At", "Secret", "Action", "Actor", "Detail"],
        entries.map((entry) => [
            entry.at.toISOString(),
            entry.name,
            entry.action,
            entry.actor,
            entry.detail ?? "",
        ]),
    );
}

const statusCommand = defineCommand({
    meta: {
        name: "status",
        description: "Show unlock mode, method, locked/unlocked and the number of recovery keys.",
    },
    args: { raw: RAW_ARG },
    async run({ args }) {
        await withSecrets(async (context) => {
            if (context.daemon !== null) {
                writeMarkdown(renderStatus(await context.daemon.status(), "running daemon"), {
                    raw: args.raw,
                });
                return;
            }
            await context.store.vault.open();
            writeMarkdown(
                renderStatus(
                    await context.store.vault.status(),
                    "this command (no daemon running)",
                ),
                {
                    raw: args.raw,
                },
            );
        });
    },
});

const unlockCommand = defineCommand({
    meta: {
        name: "unlock",
        description:
            'Mode "reboot": unlock the store with the passphrase or a recovery key (the first unlock sets the passphrase).',
    },
    async run() {
        await withSecrets(async (context) => {
            if (context.daemon !== null) {
                const status = await context.daemon.status();
                if (status.isUnlocked) {
                    writeMarkdown("The secret store is already unlocked.");
                    return;
                }
                const input = status.isAwaitingPassphrase
                    ? await promptNewPassphrase("Choose the passphrase of the secret store:")
                    : await password({ message: "Passphrase or recovery key:", mask: "*" });
                const outcome = await context.daemon.unlock(input);
                if (outcome.kind !== "unlocked") {
                    throw new Error(outcome.message);
                }
                writeMarkdown("Unlocked — the daemon continues starting.");
                return;
            }
            const vault = context.store.vault;
            if (await vault.open()) {
                writeMarkdown("The secret store is already unlocked.");
                return;
            }
            const status = await vault.status();
            const input = status.isAwaitingPassphrase
                ? await promptNewPassphrase("Choose the passphrase of the secret store:")
                : await password({ message: "Passphrase or recovery key:", mask: "*" });
            await vault.unlock(input);
            const after = await vault.status();
            writeMarkdown(
                after.method === "memory"
                    ? "Unlocked for this command only: this machine has no keyring or tmpfs cache, so the data key lives in process memory. Start the daemon and run `familiar secrets unlock` again."
                    : `Unlocked — the data key is cached in ${after.method}; the daemon picks it up on its next start.`,
            );
        });
    },
});

const lockCommand = defineCommand({
    meta: {
        name: "lock",
        description: 'Mode "reboot": remove the data key from the keyring / cache and RAM.',
    },
    async run() {
        await withSecrets(async (context) => {
            if (context.daemon !== null) {
                await context.daemon.lock();
                writeMarkdown(
                    "Locked. Running plugins keep what they already loaded; new secret reads fail until `familiar secrets unlock`.",
                );
                return;
            }
            await context.store.vault.lock();
            writeMarkdown("Locked. The next daemon start waits for `familiar secrets unlock`.");
        });
    },
});

const passphraseCommand = defineCommand({
    meta: { name: "passphrase", description: 'Mode "reboot": change the passphrase.' },
    async run() {
        await withSecrets(async (context) => {
            await ensureCliUnlocked(context.store);
            await context.store.vault.changePassphrase(await promptNewPassphrase());
            writeMarkdown("Passphrase changed.");
        });
    },
});

const listCommand = defineCommand({
    meta: {
        name: "list",
        description: `List secret names, approval and label (never values). Names deeper than ${SECRET_LIST_GROUP_DEPTH} levels are grouped per folder; pass a folder as prefix to open it.`,
    },
    args: {
        prefix: {
            type: "positional",
            required: false,
            description:
                "Only names starting with this prefix, e.g. a folder like whatsapp/user/keys/.",
        },
        all: {
            type: "boolean",
            description: "List every name on its own row instead of grouping deep folders.",
            default: false,
        },
        raw: RAW_ARG,
    },
    async run({ args }) {
        await withSecrets(async (context) => {
            // A trailing `*` is accepted so a grouped row (`whatsapp/user/keys/*`) can be pasted as is.
            const prefix =
                args.prefix === undefined ? undefined : String(args.prefix).replace(/\*$/, "");
            const secrets = await context.store.broker.forActor(CLI_ACTOR, "any").list(prefix);
            writeMarkdown(renderSecretList(secrets, prefix, args.all), { raw: args.raw });
        });
    },
});

/**
 * @param secrets The listed secrets.
 * @param prefix The prefix they were filtered by, if any.
 * @param isListingAll Whether to show every name instead of grouping deep folders.
 * @returns Markdown table of the secrets (folders with their count), or a notice when empty.
 */
function renderSecretList(
    secrets: readonly SecretInfo[],
    prefix: string | undefined,
    isListingAll: boolean,
): string {
    if (secrets.length === 0) {
        return "No secrets.";
    }
    const rows: SecretListingRow[] = isListingAll
        ? secrets.map((info) => ({ kind: "secret", info }))
        : groupSecretListing(secrets, prefix);
    const table = markdownTable(
        ["Name", "Approval", "Label"],
        rows.map((row) =>
            row.kind === "secret"
                ? [row.info.name, row.info.approval, row.info.label ?? ""]
                : [`${row.folder}*`, row.approval, `${row.count} secrets`],
        ),
    );
    if (!rows.some((row) => row.kind === "folder")) {
        return table;
    }
    return `${table}\n\n\`<folder>/*\` rows group deeper names: \`familiar secrets list <folder>/\` opens one, \`--all\` lists every name.`;
}

const setCommand = defineCommand({
    meta: {
        name: "set",
        description:
            "Create or replace a secret. The value is read at a hidden prompt (or from piped stdin), never from an argument.",
    },
    args: {
        name: {
            type: "positional",
            required: true,
            description: "Secret name, e.g. inference/keys/openai.",
        },
        approval: {
            type: "string",
            description: `Approval policy: ${SECRET_APPROVALS.join(" | ")}.`,
        },
        label: { type: "string", description: "Human-readable label." },
    },
    async run({ args }) {
        const name = String(args.name);
        const approval = parseApproval(args.approval);
        await withSecrets(async (context) => {
            await ensureCliUnlocked(context.store);
            const value = await readSecretValue(name);
            await context.store.broker.forActor(CLI_ACTOR, "any").set(name, value, {
                ...(approval === undefined ? {} : { approval }),
                ...(args.label === undefined ? {} : { label: String(args.label) }),
            });
            writeMarkdown(`Stored \`${name}\`.`);
            await applyToDaemon(context, [name]);
        });
    },
});

const deleteCommand = defineCommand({
    meta: { name: "delete", description: "Delete a secret." },
    args: { name: { type: "positional", required: true, description: "Secret name." } },
    async run({ args }) {
        const name = String(args.name);
        await withSecrets(async (context) => {
            if (!(await confirm({ message: `Delete secret "${name}"?`, default: false }))) {
                writeMarkdown("Nothing deleted.");
                return;
            }
            await context.store.broker.forActor(CLI_ACTOR, "any").delete(name);
            writeMarkdown(`Deleted \`${name}\`.`);
            await applyToDaemon(context, [name]);
        });
    },
});

const showCommand = defineCommand({
    meta: {
        name: "show",
        description: "Print a secret's plaintext to the terminal (asks first, logged).",
    },
    args: { name: { type: "positional", required: true, description: "Secret name." } },
    async run({ args }) {
        const name = String(args.name);
        await withSecrets(async (context) => {
            if (
                !(await confirm({
                    message: `Print the plaintext of "${name}" to this terminal?`,
                    default: false,
                }))
            ) {
                return;
            }
            await ensureCliUnlocked(context.store);
            const value = await context.store.broker.forActor(CLI_ACTOR, "any").get(name);
            process.stdout.write(`${value.reveal()}\n`);
        });
    },
});

const logCommand = defineCommand({
    meta: { name: "log", description: "Show the access log (never values)." },
    args: {
        name: { type: "positional", required: false, description: "Only entries of this secret." },
        limit: { type: "string", description: `Number of entries (default ${DEFAULT_LOG_LIMIT}).` },
        raw: RAW_ARG,
    },
    async run({ args }) {
        const limit =
            args.limit === undefined ? DEFAULT_LOG_LIMIT : Number.parseInt(String(args.limit), 10);
        if (!Number.isFinite(limit) || limit <= 0) {
            throw new Error("--limit must be a positive number.");
        }
        await withSecrets(async (context) => {
            const entries = await context.store.db.listAccessLog({
                limit,
                ...(args.name === undefined ? {} : { name: String(args.name) }),
            });
            writeMarkdown(renderLog(entries), { raw: args.raw });
        });
    },
});

const recoveryKeyCommand = defineCommand({
    meta: {
        name: "recovery-key",
        description: "Manage recovery keys (24 BIP39 words, shown once).",
    },
    subCommands: {
        add: defineCommand({
            meta: { name: "add", description: "Create a recovery key and show it once." },
            args: {
                label: {
                    type: "string",
                    description: 'Where it is kept, e.g. "printout in the safe".',
                },
            },
            async run({ args }) {
                await withSecrets(async (context) => {
                    await ensureCliUnlocked(context.store);
                    const key = await context.store.vault.addRecoveryKey(
                        args.label === undefined ? undefined : String(args.label),
                    );
                    await syncBanner(context);
                    writeMarkdown(renderRecoveryKeys([key]));
                });
            },
        }),
        list: defineCommand({
            meta: {
                name: "list",
                description: "List id, label and creation date of the recovery keys.",
            },
            args: { raw: RAW_ARG },
            async run({ args }) {
                await withSecrets(async (context) => {
                    const keys = await context.store.vault.listRecoveryKeys();
                    writeMarkdown(
                        keys.length === 0
                            ? "No recovery keys. Create one with `familiar secrets recovery-key add`."
                            : markdownTable(
                                  ["Id", "Label", "Created"],
                                  keys.map((key) => [
                                      key.id,
                                      key.label ?? "",
                                      key.createdAt.toISOString(),
                                  ]),
                              ),
                        { raw: args.raw },
                    );
                });
            },
        }),
        remove: defineCommand({
            meta: { name: "remove", description: "Remove a recovery key." },
            args: { id: { type: "positional", required: true, description: "Recovery key id." } },
            async run({ args }) {
                const id = String(args.id);
                await withSecrets(async (context) => {
                    if (
                        !(await confirm({ message: `Remove recovery key ${id}?`, default: false }))
                    ) {
                        return;
                    }
                    await context.store.vault.removeRecoveryKey(id);
                    await syncBanner(context);
                    writeMarkdown(`Removed recovery key \`${id}\`.`);
                });
            },
        }),
    },
});

const recoverCommand = defineCommand({
    meta: {
        name: "recover",
        description:
            "Recreate the wrap of the configured mode with a recovery key (new hardware, forgotten passphrase).",
    },
    async run() {
        await withSecrets(async (context) => {
            const vault = context.store.vault;
            const recoveryKey = await password({ message: "Recovery key (24 words):", mask: "*" });
            const newPassphrase = vault.mode === "reboot" ? await promptNewPassphrase() : undefined;
            const method = await vault.recover(recoveryKey, newPassphrase);
            writeMarkdown(
                `Recovered — the data key is now protected by \`${method}\` (mode ${vault.mode}).`,
            );
            if (context.daemon !== null && !(await context.daemon.status()).isUnlocked) {
                const outcome = await context.daemon.unlock(recoveryKey);
                writeMarkdown(
                    outcome.kind === "unlocked"
                        ? "The waiting daemon is unlocked and continues starting."
                        : `The daemon is still locked: ${outcome.message} — restart it (\`familiar stop && familiar start\`).`,
                );
            }
        });
    },
});

const rewrapCommand = defineCommand({
    meta: {
        name: "rewrap",
        description:
            "Recreate the wrap for the configured mode and method (after adding a TPM or changing the mode).",
    },
    async run() {
        await withSecrets(async (context) => {
            await ensureCliUnlocked(context.store);
            const vault = context.store.vault;
            const passphrase = vault.mode === "reboot" ? await promptNewPassphrase() : undefined;
            const method = await vault.rewrap(passphrase);
            writeMarkdown(
                `Rewrapped — the data key is now protected by \`${method}\` (mode ${vault.mode}).`,
            );
        });
    },
});

const rekeyCommand = defineCommand({
    meta: {
        name: "rekey",
        description:
            "New data key: re-encrypt every secret and replace all recovery keys (daemon must be stopped).",
    },
    async run() {
        const boot = bootstrap();
        if (isDaemonRunning(boot.pidFile)) {
            throw new Error(
                'Stop the daemon first ("familiar stop") — it holds the current data key in memory.',
            );
        }
        await withSecrets(async (context) => {
            await ensureCliUnlocked(context.store);
            const vault = context.store.vault;
            const confirmed = await confirm({
                message:
                    "Create a new data key, re-encrypt every secret and invalidate ALL existing recovery keys?",
                default: false,
            });
            if (!confirmed) {
                return;
            }
            const passphrase = vault.mode === "reboot" ? await promptNewPassphrase() : undefined;
            const result = await vault.rekey(
                passphrase === undefined ? {} : { newPassphrase: passphrase },
            );
            await syncBanner(context);
            writeMarkdown(
                [
                    "Rekeyed. The old recovery keys no longer work; here are the new ones.",
                    "",
                    renderRecoveryKeys(result.recoveryKeys),
                ].join("\n"),
            );
        });
    },
});

/**
 * `familiar secrets` — the encrypted secret store (see `docs/secrets.md`).
 * Every command works without a running daemon.
 */
export const secretsCommand = defineCommand({
    meta: { name: "secrets", description: "Manage the encrypted secret store." },
    subCommands: {
        status: statusCommand,
        unlock: unlockCommand,
        lock: lockCommand,
        passphrase: passphraseCommand,
        list: listCommand,
        set: setCommand,
        delete: deleteCommand,
        show: showCommand,
        log: logCommand,
        "recovery-key": recoveryKeyCommand,
        recover: recoverCommand,
        rewrap: rewrapCommand,
        rekey: rekeyCommand,
    },
});
