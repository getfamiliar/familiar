import { type PluginSecrets, SecretNotFoundError } from "@getfamiliar/shared";
import {
    type AuthenticationCreds,
    type AuthenticationState,
    BufferJSON,
    initAuthCreds,
    proto,
    type SignalDataTypeMap,
} from "@whiskeysockets/baileys";

/** The part of `ctx.secrets` the auth state needs. */
export type AuthSecrets = Pick<PluginSecrets, "list" | "get" | "set" | "delete">;

/** Result of {@link useSecretAuthState}, shaped like baileys' `useMultiFileAuthState`. */
export interface SecretAuthState {
    readonly state: AuthenticationState;
    readonly saveCreds: () => Promise<void>;
    /** Whether credentials were stored before this load. */
    readonly hasExistingCreds: boolean;
}

/**
 * @param id A baileys key id (may contain `:`, `@`, `.` …).
 * @returns A secret-name-safe encoding (base64url; `_` for the empty id).
 */
export function encodeKeyId(id: string): string {
    return id === "" ? "_" : Buffer.from(id, "utf8").toString("base64url");
}

/**
 * Baileys auth state in the secret store — the replacement for
 * `useMultiFileAuthState`. Under `prefix` it keeps the credentials at
 * `creds` and every Signal key at `keys/<type>/<encodeKeyId(id)>`,
 * serialized with baileys' `BufferJSON` exactly like the file-based
 * store. Writes to one secret are serialized so a quick set / delete of
 * the same key can't land out of order.
 *
 * @param secrets The plugin's `ctx.secrets`.
 * @param prefix Account prefix ending in `/`, e.g. `whatsapp/user/`.
 * @returns The auth state.
 * @throws SecretsLockedError when the secret store is locked.
 */
export async function useSecretAuthState(
    secrets: AuthSecrets,
    prefix: string,
): Promise<SecretAuthState> {
    const queues = new Map<string, Promise<unknown>>();
    /** Run `task` after the pending operations on `name`. */
    const serialized = <T>(name: string, task: () => Promise<T>): Promise<T> => {
        const previous = queues.get(name) ?? Promise.resolve();
        const next = previous.then(task, task);
        queues.set(
            name,
            next.catch(() => undefined),
        );
        return next;
    };
    const read = async (name: string): Promise<unknown> => {
        try {
            const raw = (await secrets.get(name)).reveal();
            return JSON.parse(raw, BufferJSON.reviver) as unknown;
        } catch (error) {
            if (error instanceof SecretNotFoundError) {
                return null;
            }
            throw error;
        }
    };
    const write = (name: string, value: unknown): Promise<void> =>
        serialized(name, () => secrets.set(name, JSON.stringify(value, BufferJSON.replacer)));
    const remove = (name: string): Promise<void> => serialized(name, () => secrets.delete(name));

    const credsName = `${prefix}creds`;
    const keyName = (type: string, id: string): string =>
        `${prefix}keys/${type}/${encodeKeyId(id)}`;
    const storedCreds = (await read(credsName)) as AuthenticationCreds | null;
    const creds = storedCreds ?? initAuthCreds();

    return {
        hasExistingCreds: storedCreds !== null,
        state: {
            creds,
            keys: {
                get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
                    const data: { [id: string]: SignalDataTypeMap[T] } = {};
                    await Promise.all(
                        ids.map(async (id) => {
                            let value = await read(keyName(type, id));
                            if (type === "app-state-sync-key" && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(
                                    value as Record<string, unknown>,
                                );
                            }
                            data[id] = value as SignalDataTypeMap[T];
                        }),
                    );
                    return data;
                },
                set: async (data) => {
                    const tasks: Promise<void>[] = [];
                    for (const category of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
                        for (const [id, value] of Object.entries(data[category] ?? {})) {
                            const name = keyName(category, id);
                            tasks.push(value ? write(name, value) : remove(name));
                        }
                    }
                    await Promise.all(tasks);
                },
            },
        },
        saveCreds: () => write(credsName, creds),
    };
}

/**
 * Delete every secret of an account's auth state.
 *
 * @param secrets The plugin's `ctx.secrets`.
 * @param prefix Account prefix ending in `/`.
 */
export async function clearSecretAuthState(secrets: AuthSecrets, prefix: string): Promise<void> {
    const infos = await secrets.list(prefix);
    for (const info of infos) {
        await secrets.delete(info.name);
    }
}
