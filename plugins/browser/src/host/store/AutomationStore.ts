import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AUTOMATION_ID_PATTERN, type Automation, AutomationSchema } from "./Automation.js";

/** No automation with this id. */
export class AutomationNotFoundError extends Error {
    constructor(readonly automationId: string) {
        super(`No browser automation "${automationId}".`);
        this.name = "AutomationNotFoundError";
    }
}

/** `automation.json` exists but doesn't validate. */
export class AutomationInvalidError extends Error {
    constructor(
        readonly automationId: string,
        detail: string,
    ) {
        super(`Browser automation "${automationId}" is invalid: ${detail}`);
        this.name = "AutomationInvalidError";
    }
}

/** An automation with this id already exists. */
export class AutomationExistsError extends Error {
    constructor(readonly automationId: string) {
        super(`A browser automation "${automationId}" already exists.`);
        this.name = "AutomationExistsError";
    }
}

/** Fields the store manages itself on save. */
export type AutomationDraft = Omit<
    Automation,
    "version" | "createdAt" | "updatedAt" | "changeReason"
>;

/** One entry of {@link AutomationStore.history}. */
export interface AutomationVersionInfo {
    readonly version: number;
    readonly file: string;
    readonly changeReason: Automation["changeReason"];
    readonly updatedAt: string;
}

/**
 * File-backed store of browser automations under
 * `<dataDir>/browser/automations/<id>/`: `automation.json` (current),
 * `history/` (every saved version), `profile/` (Chromium user data) and
 * `runs/` (per-run logs). Host-only: the agent container never sees
 * `data/`. Writes are atomic (temp file + rename).
 */
export class AutomationStore {
    /**
     * @param rootDir `<dataDir>/browser/automations`.
     */
    constructor(private readonly rootDir: string) {}

    /**
     * Folder of one automation.
     *
     * @param id Automation id.
     * @returns Absolute path.
     * @throws If the id is malformed (no path tricks possible).
     */
    dirOf(id: string): string {
        if (!AUTOMATION_ID_PATTERN.test(id)) {
            throw new AutomationNotFoundError(id);
        }
        return path.join(this.rootDir, id);
    }

    /** Chromium profile folder of an automation. */
    profileDir(id: string): string {
        return path.join(this.dirOf(id), "profile");
    }

    /** Per-run log folder of an automation. */
    runsDir(id: string): string {
        return path.join(this.dirOf(id), "runs");
    }

    /**
     * All automations; invalid ones are reported, not hidden.
     *
     * @returns Valid automations and the ids that failed to load.
     */
    async list(): Promise<{ automations: Automation[]; invalid: { id: string; error: string }[] }> {
        const entries = await fs
            .readdir(this.rootDir, { withFileTypes: true })
            .catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") {
                    return [];
                }
                throw error;
            });
        const automations: Automation[] = [];
        const invalid: { id: string; error: string }[] = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || !AUTOMATION_ID_PATTERN.test(entry.name)) {
                continue;
            }
            try {
                automations.push(await this.get(entry.name));
            } catch (error) {
                if (error instanceof AutomationNotFoundError) {
                    continue;
                }
                invalid.push({
                    id: entry.name,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        automations.sort((a, b) => a.id.localeCompare(b.id));
        return { automations, invalid };
    }

    /**
     * Load and validate one automation.
     *
     * @param id Automation id.
     * @returns The automation.
     * @throws {AutomationNotFoundError} When missing.
     * @throws {AutomationInvalidError} When the file doesn't validate.
     */
    async get(id: string): Promise<Automation> {
        const file = path.join(this.dirOf(id), "automation.json");
        let raw: string;
        try {
            raw = await fs.readFile(file, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new AutomationNotFoundError(id);
            }
            throw error;
        }
        let json: unknown;
        try {
            json = JSON.parse(raw);
        } catch (error) {
            throw new AutomationInvalidError(
                id,
                `not JSON (${error instanceof Error ? error.message : String(error)})`,
            );
        }
        const parsed = AutomationSchema.safeParse(json);
        if (!parsed.success) {
            throw new AutomationInvalidError(
                id,
                parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
            );
        }
        if (parsed.data.id !== id) {
            throw new AutomationInvalidError(id, `id field is "${parsed.data.id}"`);
        }
        return parsed.data;
    }

    /**
     * Create a new automation (version 1).
     *
     * @param draft Content.
     * @param reason Why it exists: recorded here, imported from an export or copied.
     * @returns The stored automation.
     * @throws {AutomationExistsError} When the id is taken.
     */
    async create(
        draft: AutomationDraft,
        reason: "recorded" | "imported" | "copied" = "recorded",
    ): Promise<Automation> {
        const dir = this.dirOf(draft.id);
        try {
            await fs.access(path.join(dir, "automation.json"));
            throw new AutomationExistsError(draft.id);
        } catch (error) {
            if (error instanceof AutomationExistsError) {
                throw error;
            }
        }
        const now = new Date().toISOString();
        return this.write({
            ...draft,
            version: 1,
            createdAt: now,
            updatedAt: now,
            changeReason: reason,
        });
    }

    /**
     * Save a new version of an existing automation.
     *
     * @param draft Content (id must exist).
     * @param reason Why the version exists.
     * @param expectedVersion Optimistic lock: refuse when the stored version differs.
     * @returns The stored automation.
     * @throws {AutomationNotFoundError} / {AutomationInvalidError} / Error on a version conflict.
     */
    async update(
        draft: AutomationDraft,
        reason: Automation["changeReason"],
        expectedVersion?: number,
    ): Promise<Automation> {
        const current = await this.get(draft.id);
        if (expectedVersion !== undefined && current.version !== expectedVersion) {
            throw new Error(
                `Browser automation "${draft.id}" changed meanwhile (version ${current.version}, expected ${expectedVersion}); reload and retry.`,
            );
        }
        return this.write({
            ...draft,
            version: current.version + 1,
            createdAt: current.createdAt,
            updatedAt: new Date().toISOString(),
            changeReason: reason,
        });
    }

    /**
     * Saved versions, newest first.
     *
     * @param id Automation id.
     * @returns Version infos.
     */
    async history(id: string): Promise<AutomationVersionInfo[]> {
        const dir = path.join(this.dirOf(id), "history");
        const names = await fs.readdir(dir).catch(() => [] as string[]);
        const infos: AutomationVersionInfo[] = [];
        for (const name of names) {
            if (!name.endsWith(".json")) {
                continue;
            }
            try {
                const parsed = AutomationSchema.parse(
                    JSON.parse(await fs.readFile(path.join(dir, name), "utf8")),
                );
                infos.push({
                    version: parsed.version,
                    file: name,
                    changeReason: parsed.changeReason,
                    updatedAt: parsed.updatedAt,
                });
            } catch {
                infos.push({
                    version: Number.parseInt(name, 10) || 0,
                    file: name,
                    changeReason: "edited",
                    updatedAt: "",
                });
            }
        }
        return infos.sort((a, b) => b.version - a.version);
    }

    /**
     * Load one historic version.
     *
     * @param id Automation id.
     * @param version Version number.
     * @returns That version.
     * @throws {AutomationNotFoundError} When it doesn't exist.
     */
    async getVersion(id: string, version: number): Promise<Automation> {
        const info = (await this.history(id)).find((entry) => entry.version === version);
        if (!info) {
            throw new AutomationNotFoundError(`${id}@${version}`);
        }
        return AutomationSchema.parse(
            JSON.parse(await fs.readFile(path.join(this.dirOf(id), "history", info.file), "utf8")),
        );
    }

    /**
     * Copy an automation under a new id: its current version (as version 1
     * of the copy, origin "copied") with the element cache, and its browser
     * profile (logins, cookies). Not copied: older versions and run logs.
     * Secrets are not this store's business: the copy names its own,
     * `browser/<newId>/<variable>`, and the caller copies the values.
     *
     * @param sourceId Automation to copy.
     * @param newId Id of the copy.
     * @returns The copy.
     * @throws {AutomationNotFoundError} When the source is missing or the new id is malformed.
     * @throws {AutomationExistsError} When the new id is taken.
     */
    async copy(sourceId: string, newId: string): Promise<Automation> {
        const source = await this.get(sourceId);
        const targetDir = this.dirOf(newId);
        if (await isPresent(targetDir)) {
            throw new AutomationExistsError(newId);
        }
        try {
            const sourceProfile = this.profileDir(sourceId);
            if (await isPresent(sourceProfile)) {
                await fs.cp(sourceProfile, this.profileDir(newId), {
                    recursive: true,
                    // Chromium's lock files belong to the browser that left them.
                    filter: (file) => !path.basename(file).startsWith("Singleton"),
                });
            }
            const { version, createdAt, updatedAt, changeReason, ...content } = source;
            return await this.create(
                {
                    ...content,
                    id: newId,
                    secrets: source.secrets.map((secret) => ({
                        ...secret,
                        secret: `browser/${newId}/${secret.variable}`,
                    })),
                },
                "copied",
            );
        } catch (error) {
            await fs.rm(targetDir, { recursive: true, force: true });
            throw error;
        }
    }

    /**
     * Delete an automation with profile, history and run logs.
     *
     * @param id Automation id.
     */
    async delete(id: string): Promise<void> {
        await fs.rm(this.dirOf(id), { recursive: true, force: true });
    }

    /**
     * Validate and write `automation.json` plus its history copy, atomically.
     *
     * @param automation Full automation.
     * @returns The written automation.
     */
    private async write(automation: Automation): Promise<Automation> {
        const valid = AutomationSchema.parse(automation);
        const dir = this.dirOf(valid.id);
        await fs.mkdir(path.join(dir, "history"), { recursive: true });
        const body = `${JSON.stringify(valid, null, 2)}\n`;
        const stamp = valid.updatedAt.replace(/[:.]/g, "-");
        await atomicWrite(
            path.join(dir, "history", `${String(valid.version).padStart(4, "0")}-${stamp}.json`),
            body,
        );
        await atomicWrite(path.join(dir, "automation.json"), body);
        return valid;
    }
}

/**
 * Write a file via temp file + rename.
 *
 * @param file Target.
 * @param body Content.
 */
async function atomicWrite(file: string, body: string): Promise<void> {
    const temp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temp, body, { mode: 0o600 });
    await fs.rename(temp, file);
}

/**
 * Whether a path exists.
 *
 * @param target Path.
 * @returns True when it exists.
 */
async function isPresent(target: string): Promise<boolean> {
    return fs
        .access(target)
        .then(() => true)
        .catch(() => false);
}
