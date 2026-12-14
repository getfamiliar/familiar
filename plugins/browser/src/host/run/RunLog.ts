import * as fs from "node:fs/promises";
import type { RunLogEntry } from "../web/Protocol.js";
import { redactSecrets, type SecretValue } from "./PageChange.js";

/**
 * The log of one run: appended to `runs/<run>.jsonl` and, while the run
 * is live, kept in memory for viewers that attach later. Secret values
 * are replaced by `%variable%` in every string before anything is kept.
 */
export class RunLog {
    readonly entries: RunLogEntry[] = [];
    private readonly listeners = new Set<(entry: RunLogEntry) => void>();
    private writing: Promise<void> = Promise.resolve();
    private secrets: readonly SecretValue[] = [];

    /**
     * @param file JSONL file of the run.
     * @param onWriteError Called when a line could not be written.
     */
    constructor(
        private readonly file: string,
        private readonly onWriteError: (error: unknown) => void,
    ) {}

    /**
     * Secret values to redact from now on.
     *
     * @param secrets Values with their variables.
     */
    setSecrets(secrets: readonly SecretValue[]): void {
        this.secrets = secrets;
    }

    /**
     * Append an entry (timestamped, redacted): kept, sent to listeners,
     * written in order.
     *
     * @param entry Entry with at least `type`.
     */
    append(entry: { readonly type: string; readonly [field: string]: unknown }): void {
        const redacted = redactDeep(
            { ts: new Date().toISOString(), ...entry },
            this.secrets,
        ) as RunLogEntry;
        this.entries.push(redacted);
        for (const listener of this.listeners) {
            try {
                listener(redacted);
            } catch {
                // a broken viewer must not break the run
            }
        }
        const line = `${JSON.stringify(redacted)}\n`;
        this.writing = this.writing
            .then(() => fs.appendFile(this.file, line))
            .catch((error: unknown) => this.onWriteError(error));
    }

    /**
     * Follow new entries.
     *
     * @param listener Called per new entry.
     * @returns Unsubscribe.
     */
    subscribe(listener: (entry: RunLogEntry) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * Wait until every appended entry is on disk.
     *
     * @returns When written.
     */
    flushed(): Promise<void> {
        return this.writing;
    }

    /**
     * Read a finished run's log.
     *
     * @param file JSONL file.
     * @returns Entries (empty when the file is missing; broken lines skipped).
     */
    static async read(file: string): Promise<RunLogEntry[]> {
        const text = await fs.readFile(file, "utf8").catch(() => "");
        const entries: RunLogEntry[] = [];
        for (const line of text.split("\n")) {
            if (line.trim() === "") {
                continue;
            }
            try {
                entries.push(JSON.parse(line) as RunLogEntry);
            } catch {
                // a line cut by a crash
            }
        }
        return entries;
    }
}

/**
 * Replace secret values in every string of a JSON-like value.
 *
 * @param value Value.
 * @param secrets Secret values.
 * @returns Copy with `%variable%` instead of the values.
 */
export function redactDeep(value: unknown, secrets: readonly SecretValue[]): unknown {
    if (secrets.length === 0) {
        return value;
    }
    if (typeof value === "string") {
        return redactSecrets(value, secrets);
    }
    if (Array.isArray(value)) {
        return value.map((item) => redactDeep(item, secrets));
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, redactDeep(item, secrets)]),
        );
    }
    return value;
}
