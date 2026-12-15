import { accessGateLine } from "../run/Attention.js";
import { AUTOMATION_ID_PATTERN, type Automation } from "../store/Automation.js";
import { draftFromExport, type ExportedAutomation } from "../store/AutomationExport.js";
import { AutomationNotFoundError } from "../store/AutomationStore.js";
import {
    forgetUnsavedAutomation,
    Recording,
    type RecordingDeps,
    type RecordingStart,
} from "./Recording.js";

/** Invalid request to start a recording (shown to the user as is). */
export class RecordingRequestError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RecordingRequestError";
    }
}

/**
 * Open recordings (in memory; a daemon restart ends them). One per
 * automation id.
 */
export class RecordingService {
    private readonly recordings = new Map<string, Recording>();

    constructor(private readonly deps: RecordingDeps) {}

    /**
     * Start a recording for a new automation.
     *
     * @param start Id and start URL.
     * @returns The recording (browser starts in the background).
     * @throws {RecordingRequestError} On a bad id/URL or a taken id.
     */
    async begin(start: RecordingStart): Promise<Recording> {
        let url: URL;
        try {
            url = new URL(start.startUrl);
        } catch {
            throw new RecordingRequestError("The start URL is not a valid URL.");
        }
        if (url.protocol !== "https:" && url.protocol !== "http:") {
            throw new RecordingRequestError("The start URL must use http or https.");
        }
        await this.claimNewId(start.automationId);
        return this.launch(start);
    }

    /**
     * Open an automation exported elsewhere for setting it up by chat
     * (secrets, login by hand, test run). It is stored only when saved.
     *
     * @param automationId Id it gets here.
     * @param exported The parsed export (see `parseExport`).
     * @returns The session (browser starts in the background).
     * @throws {RecordingRequestError} On a bad or taken id.
     */
    async importAutomation(automationId: string, exported: ExportedAutomation): Promise<Recording> {
        await this.claimNewId(automationId);
        const now = new Date().toISOString();
        const base: Automation = {
            ...draftFromExport(exported, automationId),
            version: 1,
            createdAt: now,
            updatedAt: now,
            changeReason: "imported",
        };
        return this.launch({
            automationId,
            startUrl: base.startUrl,
            base,
            purpose: "import",
        });
    }

    /**
     * Check an id for a new automation and clear what an unsaved recording
     * under it may have left: leftovers the daemon could not clean up
     * (killed mid-recording) must never start with its cookies or secrets.
     *
     * @param automationId Id.
     * @throws {RecordingRequestError} When the id is malformed, taken or open.
     */
    private async claimNewId(automationId: string): Promise<void> {
        if (!AUTOMATION_ID_PATTERN.test(automationId)) {
            throw new RecordingRequestError("The id may contain only a-z, 0-9, _ and -.");
        }
        const existing = await this.deps.store.get(automationId).catch((error: unknown) => {
            if (error instanceof AutomationNotFoundError) {
                return undefined;
            }
            throw error;
        });
        if (existing) {
            throw new RecordingRequestError(`An automation "${automationId}" already exists.`);
        }
        this.refuseWhenOpen(automationId);
        await forgetUnsavedAutomation(this.deps, automationId);
    }

    /**
     * Open a saved automation in the recording view to change it by chat:
     * its plan, parameters and secrets are loaded, saving makes a new
     * version, discarding leaves it as it is.
     *
     * @param automationId Id of the saved automation.
     * @returns The recording (browser starts in the background).
     * @throws {RecordingRequestError} When the automation does not exist or is
     *   already being recorded or edited.
     * @throws {AutomationInvalidError} When the stored automation does not validate.
     */
    async edit(automationId: string): Promise<Recording> {
        return this.openSaved(automationId, "edit");
    }

    /**
     * Open a saved automation for renewing its access by hand: the user
     * solves the captcha or logs in in direct control, then a run up to the
     * access gate checks it. The plan stays as it is.
     *
     * @param automationId Id of the saved automation.
     * @returns The session (browser starts in the background).
     * @throws {RecordingRequestError} When the automation does not exist, has
     *   no access gate or is already being recorded, edited or renewed.
     * @throws {AutomationInvalidError} When the stored automation does not validate.
     */
    async renew(automationId: string): Promise<Recording> {
        return this.openSaved(automationId, "renew");
    }

    /**
     * Open a session on a saved automation.
     *
     * @param automationId Id.
     * @param purpose Edit by chat or renew the access.
     * @returns The session.
     * @throws {RecordingRequestError} See {@link edit} / {@link renew}.
     */
    private async openSaved(automationId: string, purpose: "edit" | "renew"): Promise<Recording> {
        const base = await this.deps.store.get(automationId).catch((error: unknown) => {
            if (error instanceof AutomationNotFoundError) {
                throw new RecordingRequestError(`There is no automation "${automationId}".`);
            }
            throw error;
        });
        if (purpose === "renew" && accessGateLine(base) === undefined) {
            throw new RecordingRequestError(
                `"${automationId}" marks no call as depending on access unlocked by hand (gate: true); edit it by chat instead.`,
            );
        }
        this.refuseWhenOpen(automationId);
        return this.launch({
            automationId,
            startUrl: base.startUrl,
            base,
            purpose,
        });
    }

    /**
     * Refuse a second recording of the same automation.
     *
     * @param automationId Automation id.
     * @throws {RecordingRequestError} When one is open.
     */
    private refuseWhenOpen(automationId: string): void {
        if (this.findOpen(automationId) !== undefined) {
            throw new RecordingRequestError(
                `"${automationId}" is already open in the browser (recording, editing or renewing access).`,
            );
        }
    }

    /**
     * The open recording of an automation.
     *
     * @param automationId Automation id.
     * @returns The recording, or undefined.
     */
    findOpen(automationId: string): Recording | undefined {
        return this.active().find((r) => r.start.automationId === automationId);
    }

    /**
     * Register a recording and start its browser.
     *
     * @param start Settings.
     * @returns The recording.
     */
    private launch(start: RecordingStart): Recording {
        const recording = new Recording(this.deps, start);
        this.recordings.set(recording.recordingId, recording);
        recording.subscribe((state) => {
            if (
                state.status === "saved" ||
                state.status === "closed" ||
                state.status === "failed"
            ) {
                // Keep finished recordings around briefly so the UI sees the end.
                setTimeout(() => this.recordings.delete(recording.recordingId), 60_000).unref();
            }
        });
        void recording.open();
        return recording;
    }

    /**
     * A recording by id.
     *
     * @param recordingId Id.
     * @returns The recording or undefined.
     */
    get(recordingId: string): Recording | undefined {
        return this.recordings.get(recordingId);
    }

    /** Open (unfinished) recordings. */
    active(): Recording[] {
        return [...this.recordings.values()].filter((r) => !r.isFinished());
    }

    /** Close everything (plugin stop). */
    async closeAll(): Promise<void> {
        await Promise.all(
            [...this.recordings.values()].map((r) => r.close().catch(() => undefined)),
        );
        this.recordings.clear();
    }
}
