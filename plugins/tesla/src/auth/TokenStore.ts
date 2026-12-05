import { type PluginSecrets, SecretNotFoundError } from "@getfamiliar/shared";

/**
 * The persisted half of a Tesla login. Only tokens live here —
 * the e-mail address is kept purely so `familiar tesla status` can
 * report *whose* login this is. **Password and MFA code are never
 * written anywhere**; they exist only as locals inside the login
 * command.
 */
export interface TeslaTokens {
    /** Long-lived token used to mint fresh access tokens. */
    readonly refreshToken: string;
    /** Current bearer token for the Owner API. */
    readonly accessToken: string;
    /** Epoch milliseconds at which {@link accessToken} stops being valid. */
    readonly expiresAt: number;
    /** Account the tokens belong to; display only. */
    readonly email: string;
}

/** Secret holding the Tesla login (JSON of {@link TeslaTokens}). */
export const TESLA_AUTH_SECRET = "tesla/auth";

/** The part of `ctx.secrets` the store needs. */
export type TokenSecrets = Pick<PluginSecrets, "get" | "set" | "delete" | "list">;

/**
 * Persistence of the Tesla login in the secret store (`tesla/auth`).
 * Written on login and on every access-token refresh.
 */
export class TokenStore {
    private readonly secrets: TokenSecrets;

    /** @param secrets The plugin's `ctx.secrets`. */
    constructor(secrets: TokenSecrets) {
        this.secrets = secrets;
    }

    /** Name of the backing secret. Used by CLI messages. */
    get secretName(): string {
        return TESLA_AUTH_SECRET;
    }

    /**
     * Read the stored tokens.
     *
     * @returns The tokens, or `null` when no login is stored or the value
     *   is malformed (treated as "not logged in" so it is recoverable by
     *   re-running `tesla login`).
     * @throws SecretsLockedError when the secret store is locked.
     */
    async read(): Promise<TeslaTokens | null> {
        let raw: string;
        try {
            raw = (await this.secrets.get(TESLA_AUTH_SECRET)).reveal();
        } catch (error) {
            if (error instanceof SecretNotFoundError) {
                return null;
            }
            throw error;
        }
        return parseTokens(raw);
    }

    /**
     * Persist tokens.
     *
     * @param tokens The token set to write.
     */
    async write(tokens: TeslaTokens): Promise<void> {
        await this.secrets.set(TESLA_AUTH_SECRET, JSON.stringify(tokens), {
            label: `Tesla login ${tokens.email}`.trim(),
        });
    }

    /**
     * Delete the stored login.
     *
     * @returns `true` when a login was removed, `false` when none existed.
     */
    async clear(): Promise<boolean> {
        const existing = await this.secrets.list(TESLA_AUTH_SECRET);
        if (!existing.some((info) => info.name === TESLA_AUTH_SECRET)) {
            return false;
        }
        await this.secrets.delete(TESLA_AUTH_SECRET);
        return true;
    }
}

/**
 * Parse a stored login.
 *
 * @param raw The secret's plaintext.
 * @returns The tokens, or `null` when malformed.
 */
export function parseTokens(raw: string): TeslaTokens | null {
    try {
        const parsed = JSON.parse(raw) as Partial<TeslaTokens>;
        if (
            typeof parsed.refreshToken !== "string" ||
            parsed.refreshToken.length === 0 ||
            typeof parsed.accessToken !== "string" ||
            typeof parsed.expiresAt !== "number"
        ) {
            return null;
        }
        return {
            refreshToken: parsed.refreshToken,
            accessToken: parsed.accessToken,
            expiresAt: parsed.expiresAt,
            email: typeof parsed.email === "string" ? parsed.email : "",
        };
    } catch {
        return null;
    }
}
