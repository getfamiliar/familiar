/** Milliseconds per unit suffix accepted by {@link parseDurationMs}. */
const UNIT_MS: Readonly<Record<string, number>> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
};

/**
 * Parse a config duration like `6h`, `30m`, `90s`, `1d` or `1h30m`. A
 * bare number counts as seconds.
 *
 * @param value The configured value (string or number).
 * @returns The duration in milliseconds.
 * @throws {Error} When the value is not a positive duration.
 */
export function parseDurationMs(value: unknown): number {
    if (typeof value === "number") {
        if (!Number.isFinite(value) || value <= 0) {
            throw new Error(`duration must be positive, got ${value}`);
        }
        return value * 1000;
    }
    if (typeof value !== "string") {
        throw new Error(`duration must be a string like "6h" or "30m", got ${typeof value}`);
    }
    const trimmed = value.trim().toLowerCase();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
        return parseDurationMs(Number(trimmed));
    }
    if (!/^(\d+(\.\d+)?[smhd])+$/.test(trimmed)) {
        throw new Error(`invalid duration "${value}" (expected e.g. "6h", "30m", "1d", "1h30m")`);
    }
    let total = 0;
    for (const match of trimmed.matchAll(/(\d+(?:\.\d+)?)([smhd])/g)) {
        total += Number(match[1]) * UNIT_MS[match[2]];
    }
    if (total <= 0) {
        throw new Error(`duration must be positive, got "${value}"`);
    }
    return total;
}
