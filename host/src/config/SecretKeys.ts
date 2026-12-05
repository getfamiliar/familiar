/**
 * The one secret left in `config.yml`: the Postgres password. Every other
 * credential lives in the secret store (`docs/secrets.md`), so the config
 * has no secret flag and no naming convention — only this key is masked
 * when the agent reads the config, and the agent can't write it.
 */

/** Dotted path of the Postgres password. */
export const POSTGRES_PASSWORD_KEY = "core.postgresPassword";

/** Replacement shown to the agent for a secret that has a value. */
export const MASKED_SECRET_VALUE = "***set***";

/**
 * Whether a dotted path is the Postgres password.
 *
 * @param key Dotted path, e.g. `core.postgresPassword`.
 * @returns `true` only for the Postgres password.
 */
export function isPostgresPasswordKey(key: string): boolean {
    return key === POSTGRES_PASSWORD_KEY;
}

/**
 * Deep-copy `value` (read at `path`) with the Postgres password replaced
 * by {@link MASKED_SECRET_VALUE} (or `null` when empty), so the agent can
 * tell "configured" from "missing" without seeing it.
 *
 * @param value The value read at `path`.
 * @param path Dotted path of `value` (empty string for the root).
 * @returns The masked copy.
 */
export function maskPostgresPassword(value: unknown, path: string): unknown {
    if (isPostgresPasswordKey(path)) {
        return value === null || value === undefined || value === "" ? null : MASKED_SECRET_VALUE;
    }
    if (Array.isArray(value)) {
        return value.map((entry) => maskPostgresPassword(entry, path));
    }
    if (value !== null && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            out[key] = maskPostgresPassword(child, path.length > 0 ? `${path}.${key}` : key);
        }
        return out;
    }
    return value;
}
