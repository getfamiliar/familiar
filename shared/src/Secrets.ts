/**
 * Secret store contracts shared by the host's secret broker and the
 * plugins that consume (`ctx.secrets`) or provide ({@link SecretProvider})
 * secrets. Values never reach the agent container; this module only
 * describes the host-side API.
 */

/**
 * When the broker asks the user before handing out a value.
 *
 * - `never` — hand out without asking.
 * - `first_use` — one approval per actor, remembered in RAM until the host restarts.
 * - `always` — approval on every `get`.
 */
export type SecretApproval = "never" | "first_use" | "always";

/** All valid {@link SecretApproval} values, in escalating order. */
export const SECRET_APPROVALS: readonly SecretApproval[] = ["never", "first_use", "always"];

/** Metadata of one secret. Never carries the value. */
export interface SecretInfo {
    /** Slash-separated name, e.g. `inference/keys/openai`. */
    readonly name: string;
    readonly approval: SecretApproval;
    /** Optional human-readable description. */
    readonly label?: string;
}

/** Options of {@link PluginSecrets.set}: the metadata besides the name. */
export type SecretWriteOptions = Partial<Omit<SecretInfo, "name">>;

/** Text every accidental rendering of a {@link SecretValue} produces. */
export const SECRET_PLACEHOLDER = "[secret]";

/**
 * A resolved secret value. Only {@link reveal} returns the plaintext;
 * `toString`, `toJSON` and node's `util.inspect` render
 * {@link SECRET_PLACEHOLDER}, so a value that slips into a log line,
 * a template string or `JSON.stringify` doesn't leak.
 */
export class SecretValue {
    readonly #value: string;

    /** @param value The plaintext. */
    constructor(value: string) {
        this.#value = value;
    }

    /** @returns The plaintext. Call it at the point of use, never earlier. */
    reveal(): string {
        return this.#value;
    }

    /** @returns {@link SECRET_PLACEHOLDER}. */
    toString(): string {
        return SECRET_PLACEHOLDER;
    }

    /** @returns {@link SECRET_PLACEHOLDER}. */
    toJSON(): string {
        return SECRET_PLACEHOLDER;
    }

    /** @returns {@link SECRET_PLACEHOLDER} for node's `util.inspect` / `console.log`. */
    [Symbol.for("nodejs.util.inspect.custom")](): string {
        return SECRET_PLACEHOLDER;
    }
}

/**
 * The secret surface every plugin gets as `ctx.secrets`, restricted to
 * the name patterns its manifest declares (`host.secrets`). Every call
 * is written to the access log (never with values).
 */
export interface PluginSecrets {
    /** @returns Metadata of the visible secrets starting with `prefix`, never values. */
    list(prefix?: string): Promise<SecretInfo[]>;
    /**
     * Resolve a value. Waits for the user's approval when the secret
     * requires one.
     *
     * @throws SecretsLockedError when the store is locked.
     * @throws SecretNotFoundError when no such secret exists.
     * @throws SecretAccessDeniedError when the name is outside the declared patterns or approval was denied.
     */
    get(name: string): Promise<SecretValue>;
    /**
     * Create or replace a secret. Omitted options keep their stored value
     * on replace (`approval` defaults to `never` on create).
     *
     * @throws SecretsLockedError, SecretAccessDeniedError
     */
    set(name: string, value: string, opts?: SecretWriteOptions): Promise<void>;
    /**
     * Delete a secret. Deleting a missing secret is a no-op.
     *
     * @throws SecretsLockedError, SecretAccessDeniedError
     */
    delete(name: string): Promise<void>;
}

/** Who is accessing a secret: a plugin id, `host:<component>` or `cli`. */
export interface AccessContext {
    readonly actor: string;
}

/**
 * Backend storing secrets. The built-in Postgres store (`builtin`) is the
 * default; plugins may register others (1Password, Bitwarden) via
 * `ctx.secrets.registerProvider`. Exactly one provider is active, chosen
 * by `secrets.provider` in `config.yml`. Approval and the access log live
 * in the broker, not in the provider.
 */
export interface SecretProvider {
    /** Stable id (`builtin`, `1password`, …) referenced by `secrets.provider`. */
    readonly id: string;
    list(prefix?: string): Promise<SecretInfo[]>;
    /**
     * @throws SecretNotFoundError when the secret doesn't exist.
     * @throws SecretsLockedError when the provider can't decrypt right now.
     */
    get(name: string, ctx: AccessContext): Promise<string>;
    set(info: SecretInfo, value: string, ctx: AccessContext): Promise<void>;
    delete(name: string, ctx: AccessContext): Promise<void>;
}

/** `ctx.secrets`: the plugin's scoped {@link PluginSecrets} plus provider registration. */
export interface SecretsApi extends PluginSecrets {
    /**
     * Register a {@link SecretProvider}. Call it in **`prepare()`**. Each
     * plugin may register at most one provider.
     */
    registerProvider(provider: SecretProvider): void;
}

/**
 * Valid secret names: one or more `/`-separated segments of word
 * characters, `.`, `@`, `+` and `-` (so an account address like
 * `ms365/token-cache/user@example.com` works). Segments made only of
 * dots (`.`, `..`) are rejected by {@link isValidSecretName}.
 */
export const SECRET_NAME_PATTERN = /^[\w.@+-]+(\/[\w.@+-]+)*$/;

/** @returns Whether `name` is a syntactically valid secret name. */
export function isValidSecretName(name: string): boolean {
    return (
        SECRET_NAME_PATTERN.test(name) && !name.split("/").some((segment) => /^\.+$/.test(segment))
    );
}

/**
 * Valid manifest patterns: a secret name in which `*` may stand for any
 * run of characters (including `/`), e.g. `ms365/*`.
 */
const SECRET_NAME_GLOB_PATTERN = /^[\w.@+*-]+(\/[\w.@+*-]+)*$/;

/** @returns Whether `pattern` is a valid manifest secret pattern. */
export function isValidSecretPattern(pattern: string): boolean {
    return SECRET_NAME_GLOB_PATTERN.test(pattern);
}

/**
 * Whether `name` matches one of the manifest `patterns`. `*` matches any
 * run of characters including `/`; everything else matches literally.
 *
 * @param name A secret name.
 * @param patterns Manifest patterns, e.g. `["ms365/*", "inference/keys/openai"]`.
 * @returns `true` when at least one pattern matches the whole name.
 */
export function isSecretNameAllowed(name: string, patterns: readonly string[]): boolean {
    return patterns.some((pattern) => secretPatternToRegExp(pattern).test(name));
}

/**
 * @param pattern A manifest pattern.
 * @returns An anchored RegExp in which `*` matches any run of characters.
 */
function secretPatternToRegExp(pattern: string): RegExp {
    const escaped = pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
    return new RegExp(`^${escaped}$`);
}

/** Thrown when a secret is requested while the store is locked. */
export class SecretsLockedError extends Error {
    readonly secretName: string | undefined;

    /** @param secretName The requested secret, when there is one. */
    constructor(secretName?: string) {
        super(
            secretName === undefined
                ? 'The secret store is locked. Unlock it with "familiar secrets unlock".'
                : `Cannot access secret "${secretName}": the secret store is locked. Unlock it with "familiar secrets unlock".`,
        );
        this.name = "SecretsLockedError";
        this.secretName = secretName;
    }
}

/** Thrown when a requested secret doesn't exist. */
export class SecretNotFoundError extends Error {
    readonly secretName: string;

    /** @param secretName The missing secret. */
    constructor(secretName: string) {
        super(
            `Secret "${secretName}" does not exist. Create it with "familiar secrets set ${secretName}".`,
        );
        this.name = "SecretNotFoundError";
        this.secretName = secretName;
    }
}

/** Thrown when an actor may not access a secret (pattern, approval, invalid name). */
export class SecretAccessDeniedError extends Error {
    readonly secretName: string;
    readonly actor: string;
    readonly reason: string;

    /**
     * @param secretName The requested secret.
     * @param actor Who asked.
     * @param reason Why it was refused.
     */
    constructor(secretName: string, actor: string, reason: string) {
        super(`Access to secret "${secretName}" denied for "${actor}": ${reason}`);
        this.name = "SecretAccessDeniedError";
        this.secretName = secretName;
        this.actor = actor;
        this.reason = reason;
    }
}
