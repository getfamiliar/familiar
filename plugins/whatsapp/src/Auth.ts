import { existsSync } from "node:fs";
import path from "node:path";
import type { HostContext } from "@getfamiliar/shared";
import { type AuthenticationState, makeCacheableSignalKeyStore } from "@whiskeysockets/baileys";
import { clearSecretAuthState, useSecretAuthState } from "./SecretAuthState.js";

/**
 * The two WhatsApp accounts the plugin can pair:
 *
 * - `user`: the user's personal number, linked as a device so the
 *   plugin can observe groups and direct messages in their name.
 * - `agent`: a second number owned exclusively by the assistant. The
 *   user chats with it like with the Telegram bot.
 */
export type WhatsAppAccount = "user" | "agent";

/**
 * Secret-store prefix of each account's baileys auth state: the
 * credentials at `<prefix>creds`, every Signal key at
 * `<prefix>keys/<type>/<base64url(id)>`.
 */
const SECRET_PREFIXES: Readonly<Record<WhatsAppAccount, string>> = {
    user: "whatsapp/user/",
    agent: "whatsapp/agent/",
};

/**
 * Directories of the file-based auth state from before the secret store.
 * No longer read; only checked to warn about leftovers.
 */
const LEGACY_AUTH_SUBDIRS: Readonly<Record<WhatsAppAccount, string>> = {
    user: path.join("whatsapp", "auth"),
    agent: path.join("whatsapp", "agent-auth"),
};

/**
 * Name of the `familiar whatsapp` subcommand that pairs `account`.
 *
 * @param account The account to pair.
 * @returns `link` for the user account, `link-agent` for the agent.
 */
export function linkSubcommandFor(account: WhatsAppAccount): string {
    return account === "agent" ? "link-agent" : "link";
}

/**
 * Name of the `familiar whatsapp` subcommand that wipes `account`'s creds.
 *
 * @param account The account to log out.
 * @returns `logout` for the user account, `logout-agent` for the agent.
 */
export function logoutSubcommandFor(account: WhatsAppAccount): string {
    return account === "agent" ? "logout-agent" : "logout";
}

/**
 * Resolved baileys auth-state handle plus the metadata the daemon and
 * commands need to decide whether the device is already paired.
 *
 * Mirrors the shape of `useMultiFileAuthState`'s return value (`state`
 * + `saveCreds`) and adds:
 *
 * - `account`: which of the two accounts this state belongs to.
 * - `location`: where the state lives (for messages).
 * - `hasExistingCreds`: `true` iff credentials were stored before this
 *   load. Drives the daemon's "do we need a fresh QR" decision and the
 *   `status` command.
 */
export interface WhatsAppAuth {
    readonly account: WhatsAppAccount;
    readonly state: AuthenticationState;
    readonly saveCreds: () => Promise<void>;
    readonly location: string;
    readonly hasExistingCreds: boolean;
}

/**
 * Load the baileys auth state of `account` from the secret store. Key
 * reads are cached in memory (`makeCacheableSignalKeyStore`), so a busy
 * chat doesn't hit the store for every message; writes go through.
 *
 * @param ctx Host context providing `secrets`, `dataDir` and the logger.
 * @param account Which account's credentials to load.
 * @returns The loaded auth state.
 * @throws SecretsLockedError when the secret store is locked.
 */
export async function loadAuth(ctx: HostContext, account: WhatsAppAccount): Promise<WhatsAppAuth> {
    warnAboutLegacyAuthDir(ctx, account);
    const prefix = SECRET_PREFIXES[account];
    const loaded = await useSecretAuthState(ctx.secrets, prefix);
    return {
        account,
        state: {
            creds: loaded.state.creds,
            keys: makeCacheableSignalKeyStore(loaded.state.keys),
        },
        saveCreds: loaded.saveCreds,
        location: `secret store ${prefix}*`,
        hasExistingCreds: loaded.hasExistingCreds,
    };
}

/**
 * Wipe all baileys credentials of `account` so the next `link`
 * invocation starts a fresh pairing flow. Used by the `logout` command
 * and by the daemon when WhatsApp reports the device was logged out
 * (e.g. user removed it via the phone's Linked Devices screen).
 *
 * Idempotent: an account without stored state is already clean.
 *
 * @param ctx Host context providing `secrets`.
 * @param account Which account's credentials to wipe.
 */
export async function clearAuth(ctx: HostContext, account: WhatsAppAccount): Promise<void> {
    await clearSecretAuthState(ctx.secrets, SECRET_PREFIXES[account]);
}

/**
 * Warn when the file-based auth state of `account` from before the
 * secret store still holds credentials: it is no longer read, so the
 * account has to be linked again.
 */
function warnAboutLegacyAuthDir(ctx: HostContext, account: WhatsAppAccount): void {
    const directory = path.join(ctx.dataDir, LEGACY_AUTH_SUBDIRS[account]);
    if (existsSync(path.join(directory, "creds.json"))) {
        ctx.logger.warn(
            `whatsapp: ${directory} is no longer read (credentials live in the secret store now) — run "familiar whatsapp ${linkSubcommandFor(account)}" and delete the directory`,
        );
    }
}
