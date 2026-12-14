import { createHmac } from "node:crypto";
import type { ExpectedOutcome, WaitCondition } from "../store/Automation.js";

/** Variables Stagehand substitutes locally into `%name%` arguments. */
export type RunVariables = Record<string, { value: string; description?: string }>;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Decode RFC 4648 base32 (case-insensitive, padding and spaces ignored).
 *
 * @param input Base32 text.
 * @returns Bytes.
 * @throws If a character is not base32.
 */
export function decodeBase32(input: string): Buffer {
    const clean = input.replace(/[\s=-]/g, "").toUpperCase();
    let bits = 0;
    let value = 0;
    const bytes: number[] = [];
    for (const char of clean) {
        const index = BASE32_ALPHABET.indexOf(char);
        if (index < 0) {
            throw new Error("TOTP secret is not valid base32.");
        }
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

/** Parsed TOTP parameters. */
export interface TotpParameters {
    readonly key: Buffer;
    readonly digits: number;
    readonly period: number;
    readonly algorithm: "sha1" | "sha256" | "sha512";
}

/**
 * Parse a stored TOTP secret: a bare base32 seed or an `otpauth://totp/…` URI.
 *
 * @param stored Secret value.
 * @returns Parameters.
 * @throws If the value is unusable.
 */
export function parseTotpSecret(stored: string): TotpParameters {
    const trimmed = stored.trim();
    if (!trimmed.toLowerCase().startsWith("otpauth://")) {
        return { key: decodeBase32(trimmed), digits: 6, period: 30, algorithm: "sha1" };
    }
    const url = new URL(trimmed);
    const secret = url.searchParams.get("secret");
    if (!secret) {
        throw new Error("otpauth URI without a secret parameter.");
    }
    const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
    if (algorithm !== "sha1" && algorithm !== "sha256" && algorithm !== "sha512") {
        throw new Error(`Unsupported TOTP algorithm ${algorithm}.`);
    }
    return {
        key: decodeBase32(secret),
        digits: Number(url.searchParams.get("digits") ?? 6),
        period: Number(url.searchParams.get("period") ?? 30),
        algorithm,
    };
}

/**
 * Compute a TOTP code (RFC 6238).
 *
 * @param params Key and settings.
 * @param atMs Time in milliseconds since the epoch.
 * @returns Zero-padded code.
 */
export function totpCode(params: TotpParameters, atMs: number = Date.now()): string {
    const counter = Math.floor(atMs / 1000 / params.period);
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(BigInt(counter));
    const digest = createHmac(params.algorithm, params.key).update(message).digest();
    const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
    const binary =
        (((digest[offset] ?? 0) & 0x7f) << 24) |
        ((digest[offset + 1] ?? 0) << 16) |
        ((digest[offset + 2] ?? 0) << 8) |
        (digest[offset + 3] ?? 0);
    return String(binary % 10 ** params.digits).padStart(params.digits, "0");
}

/**
 * Replace `%name%` placeholders in a text (goto URLs). Unknown names stay.
 *
 * @param text Text with placeholders.
 * @param variables Variables.
 * @param encode URL-encode the values.
 * @returns Substituted text.
 */
export function substituteVariables(text: string, variables: RunVariables, encode = false): string {
    return text.replace(/%([a-zA-Z][a-zA-Z0-9_]*)%/g, (match, name: string) => {
        const entry = variables[name];
        if (entry === undefined) {
            return match;
        }
        return encode ? encodeURIComponent(entry.value) : entry.value;
    });
}

/**
 * Variables that may appear in plain text sent to a model (extract and
 * observe instructions): everything except secrets. Stagehand's `act`
 * substitutes variables itself without showing values to the model;
 * `extract` / `observe` have no such option, so their instructions get the
 * values inserted — a password must never end up there.
 *
 * @param variables Variables in scope.
 * @param secretNames Variable names backed by secrets.
 * @returns The variables without secrets.
 */
export function withoutSecrets(
    variables: RunVariables,
    secretNames: Iterable<string>,
): RunVariables {
    const hidden = new Set(secretNames);
    return Object.fromEntries(Object.entries(variables).filter(([name]) => !hidden.has(name)));
}

/**
 * Names of the `%variables%` a text references.
 *
 * @param text Text.
 * @returns Distinct names.
 */
export function referencedVariables(text: string): string[] {
    return [
        ...new Set([...text.matchAll(/%([a-zA-Z][a-zA-Z0-9_]*)%/g)].map((m) => m[1] ?? "")),
    ].filter(Boolean);
}

/**
 * An `act` instruction with the values of the non-secret variables it
 * names spelled out. Stagehand shows the model only variable names, so
 * "click the row %msg_subject%" would leave it guessing which row; the
 * placeholders stay, so typed values still come back as `%name%`.
 *
 * @param instruction Instruction with `%variables%`.
 * @param variables Variables in scope.
 * @param secretNames Variable names backed by secrets (never spelled out).
 * @returns The instruction, with a "where %x% = …" note when values were added.
 */
export function withVisibleValues(
    instruction: string,
    variables: RunVariables,
    secretNames: Iterable<string>,
): string {
    const visible = withoutSecrets(variables, secretNames);
    const values = referencedVariables(instruction).flatMap((name) => {
        const value = visible[name]?.value;
        return value === undefined
            ? []
            : [`%${name}% = "${value.replace(/\s+/g, " ").slice(0, 200)}"`];
    });
    return values.length === 0 ? instruction : `${instruction} (where ${values.join(", ")})`;
}

/** A `%name%` placeholder. */
const PLACEHOLDER_PATTERN = /%[A-Za-z][A-Za-z0-9_]*%/;

/** Page checks that may name `%variables%` (expectations, conditions, targets). */
type CheckWithValues = ExpectedOutcome & WaitCondition;

/**
 * A check or condition with the run's values inserted: as text in
 * `visibleText` / `absentText` / `dialogText`, regex-escaped in
 * `urlMatches`. Other fields stay as they are. Pass only non-secret
 * variables: a secret value must never become a check.
 *
 * @param check The stored check (may name `%variables%`); undefined stays undefined.
 * @param variables Values to insert (never secrets).
 * @returns The check to evaluate.
 * @throws {Error} When the check names a variable without a value.
 */
export function conditionWithValues<T extends CheckWithValues>(
    check: T | undefined,
    variables: RunVariables,
): T | undefined {
    if (check === undefined) {
        return undefined;
    }
    const escaped: RunVariables = Object.fromEntries(
        Object.entries(variables).map(([name, entry]) => [
            name,
            { ...entry, value: entry.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") },
        ]),
    );
    const result: CheckWithValues = {
        ...check,
        ...(check.urlMatches === undefined
            ? {}
            : { urlMatches: substituteVariables(check.urlMatches, escaped) }),
        ...(check.visibleText === undefined
            ? {}
            : { visibleText: substituteVariables(check.visibleText, variables) }),
        ...(check.absentText === undefined
            ? {}
            : { absentText: substituteVariables(check.absentText, variables) }),
        ...(check.dialogText === undefined
            ? {}
            : { dialogText: substituteVariables(check.dialogText, variables) }),
    };
    const unknown = [result.urlMatches, result.visibleText, result.absentText, result.dialogText]
        .map((field) => (field === undefined ? undefined : PLACEHOLDER_PATTERN.exec(field)?.[0]))
        .find(Boolean);
    if (unknown !== undefined) {
        throw new Error(`the check names ${unknown}, which has no value in this run`);
    }
    return result as T;
}
