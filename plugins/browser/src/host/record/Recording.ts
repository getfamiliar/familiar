import { randomBytes } from "node:crypto";
import * as path from "node:path";
import type { HostContext, HostLanguageModel } from "@getfamiliar/shared";
import { isStepCount, jsonSchema, type ModelMessage, streamText, type ToolSet, tool } from "ai";
import { readBrowserSettings } from "../BrowserConfig.js";
import { currentTimeNote, userTimezone } from "../CurrentTime.js";
import { BrowserPrompts } from "../Prompts.js";
import { modelPicker, type Picker } from "../pilot/Pick.js";
import { accessGateLine } from "../run/Attention.js";
import type { BrowserPool } from "../run/BrowserPool.js";
import { type CompletedDownload, StagehandDriver } from "../run/Driver.js";
import { markLinkFields, unresolvedLinks } from "../run/ExtractSchema.js";
import { waitForOutcome } from "../run/Outcome.js";
import {
    diffSnapshots,
    hasSecret,
    type PageSnapshot,
    proposeExpectation,
    redactSecrets,
    redactSnapshot,
    type SecretValue,
    snapshotFromText,
    snapshotPage,
    summarizeChange,
    waitForStablePage,
} from "../run/PageChange.js";
import type { RunStore } from "../run/RunStore.js";
import {
    parseTotpSecret,
    type RunVariables,
    substituteVariables,
    type TotpParameters,
    totpCode,
    withoutSecrets,
    withVisibleValues,
} from "../run/Variables.js";
import { BrowserSession } from "../runtime/BrowserSession.js";
import { DialogOpenError } from "../runtime/JsDialogs.js";
import { createModelBridge } from "../runtime/ModelBridge.js";
import { parameterWarnings, usedParameters } from "../script/ParameterLint.js";
import { LANGUAGE_API, languageReference } from "../script/ScriptApi.js";
import {
    type CheckedScript,
    checkScript,
    type FixedTarget,
    type ScriptBranch,
    ScriptSyntaxError,
} from "../script/ScriptLanguage.js";
import { runScript, type ScriptEvent, urlPattern } from "../script/ScriptRunner.js";
import type {
    Action,
    Automation,
    AutomationParameter,
    AutomationSecret,
    CachedElement,
    ExpectedOutcome,
} from "../store/Automation.js";
import { normalizeParameterValue, VARIABLE_NAME_PATTERN } from "../store/Automation.js";
import { AutomationNotFoundError, type AutomationStore } from "../store/AutomationStore.js";
import type {
    ControlInputEvent,
    CookieKey,
    DirectControlState,
    PendingInput,
    RecordingFile,
    RecordingMessage,
    RecordingResult,
    RecordingState,
    RecordingStatus,
    RenewalState,
} from "../web/Protocol.js";
import { suggestDomains, visitedHosts } from "./Domains.js";
import { Screencaster } from "./Screencaster.js";
import { listSessionCookies, persistSessionCookies } from "./SessionCookies.js";
import { thumbnailDataUrl } from "./Thumbnail.js";

export type { RecordingState } from "../web/Protocol.js";

/** Settings chosen when starting a recording. */
export interface RecordingStart {
    readonly automationId: string;
    readonly startUrl: string;
    /**
     * The saved automation being edited or renewed: its script, element
     * cache, parameters and secrets are loaded. When importing, the imported
     * automation (held in memory only until saved). Absent for a new
     * automation.
     */
    readonly base?: Automation;
    /**
     * `record` (default without `base`): a new automation. `edit` (default
     * with `base`): change it by chat, saving makes a new version. `renew`:
     * the user unlocks the access by hand again (captcha, login) in direct
     * control; a run up to the script's first `gate` checks it, the script
     * stays. `import`: set up an automation exported elsewhere by chat
     * (secrets, login, test run); saving creates it, discarding leaves
     * nothing.
     */
    readonly purpose?: RecordingPurpose;
}

/** What a recording session is for, see {@link RecordingStart.purpose}. */
export type RecordingPurpose = "record" | "edit" | "renew" | "import";

/** Dependencies. */
export interface RecordingDeps {
    readonly ctx: HostContext;
    readonly store: AutomationStore;
    readonly pool: BrowserPool;
    /** Where the check after renewing access is recorded as a run. */
    readonly runs: RunStore;
    readonly resources: { readonly seccompProfile: string; readonly egressScript: string };
    readonly image: () => Promise<string>;
}

/** Edits the user makes on the review form. */
export interface RecordingSave {
    readonly description: string;
    readonly domains: readonly string[];
    readonly requiresPrivileged: boolean;
}

/** Inputs in direct control reset the idle timer at most this often. */
const CONTROL_TOUCH_INTERVAL_MS = 10_000;

/** Tool results shown to the model are cut to this length. */
const MAX_TOOL_TEXT = 4000;

/** A full test run that passed, for finish and the review. */
interface PassedRun {
    /** {@link Recording.scriptVersion} it ran. */
    readonly version: number;
    readonly result: string;
    readonly files: readonly RecordingFile[];
}

/**
 * One recording: a browser session the user steers by chat. The pilot
 * model looks around with Stagehand (nothing is recorded), writes the
 * automation as a script, tests it with run_script and finishes when a
 * full run passed. Secrets and one-time codes go from the UI straight to
 * the secret store / the session, never through the model.
 */
export class Recording {
    readonly recordingId = `rec${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
    private status: RecordingStatus = "starting";
    private error: string | undefined;
    /** The automation's script as the pilot last wrote it. */
    private script = "";
    /** Counts script changes; a passed run counts for the version it ran. */
    private scriptVersion = 0;
    /** Elements of fixed targets by `<method>:<target>`. */
    private readonly elements = new Map<string, CachedElement>();
    /** Blocks full runs entered since the script last changed. */
    private readonly coverage = new Set<string>();
    /** finish pointed out the untested blocks once (since the last change). */
    private hasRemindedCoverage = false;
    /** Editing: finish named the saved description once, for a check. */
    private hasRemindedDescription = false;
    /** The last full run that passed (undefined after a failed one). */
    private lastFullRun: PassedRun | undefined;
    private readonly parameters: AutomationParameter[] = [];
    /** Current parameter values (test runs, %name% in act). */
    private readonly paramValues: Record<string, string> = {};
    private secrets: AutomationSecret[] = [];
    /** Secret values by variable (TOTP seeds are in {@link totp}). */
    private readonly secretTexts: Record<string, string> = {};
    private readonly totp: Record<string, TotpParameters> = {};
    private readonly messages: RecordingMessage[] = [];
    private history: ModelMessage[] = [];
    /** Completed downloads the pilot has been told about. */
    private reportedDownloads = 0;
    private pendingInput: PendingInput | undefined;
    /** Live status line, see {@link RecordingState.activity}. */
    private activity: string | undefined;
    /** Pending throttled emit for activity updates. */
    private activityTimer: NodeJS.Timeout | undefined;
    private resolveInput: ((value: string | null) => void) | undefined;
    /**
     * Requests are shown one after the other: the model often asks for
     * user name and password in one turn (parallel tool calls).
     */
    private inputQueue: Promise<unknown> = Promise.resolve();
    /** Set by {@link close}; queued requests resolve as cancelled. */
    private isClosing = false;
    /** Aborted by {@link close} (stops a test run). */
    private readonly lifetime = new AbortController();
    private result: RecordingResult | undefined;
    private hosts: string[] = [];
    private session: BrowserSession | undefined;
    private driver: StagehandDriver | undefined;
    /** Chooses for the script's pick (the executor model), once the models are ready. */
    private picker: Picker | undefined;
    private screencaster: Screencaster | undefined;
    /** The chat agent (`browser.models.recorder`). */
    private recorder: HostLanguageModel | undefined;
    private release: (() => void) | undefined;
    private readonly listeners = new Set<(state: RecordingState) => void>();
    private queue: Promise<void> = Promise.resolve();
    private idleTimer: NodeJS.Timeout | undefined;
    /**
     * Direct control of the browser by the user, possible once at the start:
     * `available` until anything happens, `active` while the user steers,
     * `finishing` until the session cookie question is answered, then `done`.
     */
    private controlPhase: "available" | "active" | "finishing" | "done" = "available";
    /** The start page as the user took control: what a run sees before the gate. */
    private controlBefore: PageSnapshot | undefined;
    /** URL of the tab the user sees in direct control. */
    private controlUrl: string | undefined;
    /** Session cookies offered to keep after direct control. */
    private pendingCookies: CookieKey[] | undefined;
    /** The user's inputs, in order. */
    private controlInputs: Promise<void> = Promise.resolve();
    /** When an input last reset the idle timer (inputs come many per second). */
    private lastControlTouch = 0;
    /** Polls the URL of the tab the user sees in direct control. */
    private controlUrlTimer: NodeJS.Timeout | undefined;
    /** Told to the pilot with the next instruction (what happened before it). */
    private pilotNote: string | undefined;
    /**
     * The page before the action that opened the dialog now open: the
     * answer's change is compared with it (the page in between is blocked).
     */
    private dialogBefore: PageSnapshot | undefined;

    /**
     * Secret values entered while editing a saved automation: written to the
     * secret store only on save, so a discarded edit never changes the
     * credentials the saved automation runs with. Key = variable.
     */
    private readonly stagedSecrets = new Map<
        string,
        { name: string; value: string; label: string }
    >();
    /** {@link contentSignature} of the loaded automation (edit mode). */
    private readonly baseSignature: string | undefined;
    private readonly prompts: BrowserPrompts;

    constructor(
        private readonly deps: RecordingDeps,
        readonly start: RecordingStart,
    ) {
        this.prompts = new BrowserPrompts(deps.ctx.workspaceDir, deps.ctx.logger);
        const base = start.base;
        if (base === undefined) {
            return;
        }
        this.script = base.script;
        for (const [key, element] of Object.entries(base.elements)) {
            this.elements.set(key, element);
        }
        this.parameters.push(...structuredClone(base.parameters));
        this.secrets = structuredClone(base.secrets);
        for (const parameter of base.parameters) {
            if (parameter.example !== undefined) {
                this.paramValues[parameter.name] = parameter.example;
            }
        }
        this.thumbnail = base.thumbnail;
        // The saved preview stays unless the pilot replaces it; an import
        // brings none and takes its own.
        this.hasTakenThumbnail = start.purpose !== "import";
        this.baseSignature = this.contentSignature();
    }

    /** What this session is for (see {@link RecordingStart.purpose}). */
    get purpose(): RecordingPurpose {
        return this.start.purpose ?? (this.start.base === undefined ? "record" : "edit");
    }

    /**
     * Whether this recording changes a given plan by chat: a saved
     * automation, or one being imported. Secret values entered meanwhile
     * are staged until save.
     */
    get isEditing(): boolean {
        return this.purpose === "edit" || this.isImporting;
    }

    /** Whether this session sets up an imported automation (see {@link RecordingStart.purpose}). */
    get isImporting(): boolean {
        return this.purpose === "import";
    }

    /** Whether this session renews the access of a saved automation by hand. */
    get isRenewing(): boolean {
        return this.purpose === "renew";
    }

    /**
     * Whether an edit changed anything worth a new version: the script,
     * parameters or secrets, a finished goal, a new preview or a new secret
     * value. Always true for a new automation.
     *
     * @returns True when saving would store something new.
     */
    private hasChanges(): boolean {
        const base = this.start.base;
        if (base === undefined || this.isImporting) {
            return true;
        }
        return (
            this.contentSignature() !== this.baseSignature ||
            this.result !== undefined ||
            this.thumbnail !== base.thumbnail ||
            this.stagedSecrets.size > 0
        );
    }

    /**
     * What the automation holds, to tell whether an edit changed it.
     *
     * @returns Serialized script, parameters and secrets.
     */
    private contentSignature(): string {
        return JSON.stringify([this.script, this.parameters, this.secrets]);
    }

    /**
     * Load the values of the edited automation's secrets, so test runs and
     * actions can type them. A missing secret is reported in the chat; the
     * pilot can ask for it again with request_secret.
     */
    private async loadBaseSecrets(): Promise<void> {
        const missing: string[] = [];
        for (const secret of this.secrets) {
            try {
                const value = (await this.deps.ctx.secrets.get(secret.secret)).reveal();
                if (secret.kind === "totp") {
                    this.totp[secret.variable] = parseTotpSecret(value);
                } else {
                    this.secretTexts[secret.variable] = value;
                }
            } catch (error) {
                this.deps.ctx.logger.warn(
                    `browser recording ${this.recordingId}: the secret "${secret.secret}" of automation "${this.start.automationId}" could not be loaded for editing: ${errorText(error)}`,
                );
                missing.push(`"${secret.variable}"`);
            }
        }
        if (missing.length > 0) {
            this.say(
                "system",
                `Not set in the secret store: ${missing.join(", ")}. Ask the assistant to request ${missing.length === 1 ? "it" : "them"} again if the script needs ${missing.length === 1 ? "it" : "them"}.`,
            );
        }
    }

    /**
     * Ask right away for the secrets an imported automation declares: they
     * never travel with the export, and no test run gets far without them.
     * One input after the other; cancelling one stops asking (the pilot can
     * still ask with request_secret).
     */
    private async askImportSecrets(): Promise<void> {
        try {
            for (const secret of [...this.secrets]) {
                if (this.isFinished()) {
                    return;
                }
                if (secret.variable in this.secretTexts || secret.variable in this.totp) {
                    continue;
                }
                const value = await this.askUser({
                    requestId: randomBytes(6).toString("hex"),
                    kind: "secret",
                    variable: secret.variable,
                    label: secret.description ?? secret.variable,
                    secretKind: secret.kind,
                });
                if (value === null) {
                    if (!this.isFinished()) {
                        this.say(
                            "system",
                            `Skipped "${secret.variable}" — ask the assistant for the missing secrets when you want to enter them.`,
                        );
                    }
                    return;
                }
            }
        } finally {
            if (this.status === "working" || this.status === "waiting-input") {
                this.status = "ready";
            }
            this.activity = undefined;
            this.emit();
        }
    }

    /**
     * First chat line when renewing the access: what to do.
     *
     * @param base The automation.
     * @returns Markdown.
     */
    private renewGreeting(base: Automation): string {
        const gate = accessGateLine(base);
        return `Renewing the access of **${base.id}**. The browser shows the start page with the automation's own profile. Click **Take control of the browser**, solve the captcha or log in, and go to the page the automation needs. Then stop direct control; I check right away whether a run gets through again${gate === undefined ? "" : ` up to line ${gate} of its script`}. The script stays as it is.`;
    }

    /**
     * First chat line when importing: what this installation still needs
     * before the automation can run.
     *
     * @param base The imported automation.
     * @returns Markdown.
     */
    private importGreeting(base: Automation): string {
        const lines = base.script.split("\n").length;
        const parts = [
            `Imported **${base.id}**: a script of ${lines} line${lines === 1 ? "" : "s"}, starting at ${base.startUrl}. Nothing of it has run here yet, and the browser has a fresh profile (no logins). To set it up:`,
        ];
        if (base.secrets.length > 0) {
            parts.push(
                `- **Secrets** to enter: ${base.secrets.map((s) => `${s.variable}${s.description ? ` (${s.description})` : ""}`).join(", ")} — I ask for them right now; they are stored only when you save.`,
            );
        }
        if (base.parameters.length > 0) {
            parts.push(
                `- **Parameters** for the test run: ${base.parameters.map((p) => `${p.name} (${p.description})`).join(", ")}.`,
            );
        }
        if (accessGateLine(base) !== undefined) {
            parts.push(
                "- **Log in by hand**: the automation relies on access unlocked by hand. Click **Take control of the browser**, log in or solve the captcha, then stop direct control.",
            );
        }
        parts.push(
            `- **Allowed domains** taken over: ${base.domains.join(", ") || "none"} — check them in the save dialog.`,
            "Then I do a test run. Tell me when you are ready, or what you would like to change; saving creates the automation here.",
        );
        return parts.join("\n");
    }

    /**
     * First chat line when editing: what was loaded.
     *
     * @param base The edited automation.
     * @returns Markdown.
     */
    private editGreeting(base: Automation): string {
        const parameters = base.parameters.map((p) => p.name).join(", ") || "none";
        const secrets = base.secrets.map((s) => s.variable).join(", ") || "none";
        const lines = base.script.split("\n").length;
        return `Loaded **${base.id}** v${base.version}: a script of ${lines} line${lines === 1 ? "" : "s"}, parameters ${parameters}, secrets ${secrets}. The browser shows the start page ${base.startUrl} with the automation's own profile — you see it live on the left. What should I change? Saving stores a new version; discarding leaves v${base.version} as it is.`;
    }

    /**
     * Start the browser (async; state updates report progress).
     */
    async open(): Promise<void> {
        try {
            const settings = readBrowserSettings(this.deps.ctx.config);
            this.setActivity("Waiting for a free browser slot…", true);
            this.release = await this.deps.pool.acquire(this.start.automationId);
            this.setActivity("Preparing the models…", true);
            const inference = this.deps.ctx.inference;
            this.recorder = await inference.languageModel(settings.models.recorder);
            const executor = await inference.languageModel(settings.models.executor);
            this.picker = modelPicker(
                executor,
                () => currentTimeNote(userTimezone(this.deps.ctx.config)),
                this.prompts,
            );
            const vision = settings.models.vision
                ? await inference.languageModel(settings.models.vision)
                : undefined;
            this.setActivity("Starting a fresh, isolated browser…", true);
            const session = await BrowserSession.start({
                sessionId: this.recordingId,
                image: await this.deps.image(),
                seccompProfile: this.deps.resources.seccompProfile,
                egressScript: this.deps.resources.egressScript,
                profileDir: this.deps.store.profileDir(this.start.automationId),
                downloadsDir: this.downloadsDir(),
                allowedHosts: ["*"],
                enforceDomainPolicy: false,
                memoryLimitMb: settings.memoryLimitMb,
                width: settings.width,
                height: settings.height,
                locale: settings.locale,
                domSettleTimeoutMs: settings.domSettleTimeoutMs,
                stagehandLogLevel: settings.stagehandLogLevel,
                log: this.deps.ctx.logger,
            });
            this.session = session;
            const llm = createModelBridge({
                executor,
                currentTime: () => currentTimeNote(userTimezone(this.deps.ctx.config)),
                ...(vision ? { vision } : {}),
                onCallStart: (call) =>
                    this.setActivity(
                        call.hadImage
                            ? `Looking at a screenshot of the page (${call.model})…`
                            : `Reading the page to find the right element (${call.model})…`,
                    ),
                onCall: (call) => {
                    this.deps.ctx.logger.info(
                        `browser recording ${this.recordingId}: Stagehand ${call.kind} call on ${call.model} took ${call.ms} ms (${call.ok ? "ok" : `failed: ${call.error}`}, ${call.inputTokens ?? "?"} in / ${call.outputTokens ?? "?"} out tokens${call.hadImage ? ", with screenshot" : ""})`,
                    );
                    this.setActivity(
                        call.ok
                            ? `Got an answer from the page model after ${(call.ms / 1000).toFixed(1)} s — carrying it out…`
                            : "The page model did not answer cleanly — trying again…",
                    );
                },
            });
            this.driver = new StagehandDriver(
                (selfHeal) => session.useStagehand(llm, selfHeal),
                session.cdp,
                this.start.startUrl,
            );
            this.driver.onDownloadCompleted = (download) => this.announceDownload(download);
            this.driver.onDiagnostic = (message) =>
                this.deps.ctx.logger.warn(`browser recording ${this.recordingId}: ${message}`);
            this.setActivity(`Opening ${this.start.startUrl}…`, true);
            await this.driver.url();
            this.setActivity("Connecting the live view…", true);
            this.screencaster = new Screencaster(session.cdp, {
                width: settings.width,
                height: settings.height,
            });
            await this.screencaster.start(await this.driver.pageTargetId());
            const base = this.start.base;
            if (base !== undefined && !this.isImporting) {
                this.setActivity("Loading the automation's secrets…", true);
                await this.loadBaseSecrets();
            }
            this.status = "ready";
            this.activity = undefined;
            this.say(
                "assistant",
                base !== undefined && this.isRenewing
                    ? this.renewGreeting(base)
                    : base !== undefined && this.isImporting
                      ? this.importGreeting(base)
                      : base !== undefined
                        ? this.editGreeting(base)
                        : `The browser is ready on ${this.start.startUrl} — you see it live on the left. Tell me step by step what to do, e.g. "reject the cookie banner", "log in", "open the invoices", "download the newest one".`,
            );
            this.touch();
            if (this.isImporting) {
                // Instructions typed meanwhile wait behind the questions.
                this.queue = this.queue
                    .then(() => this.askImportSecrets())
                    .catch((error: unknown) => this.say("system", `Error: ${errorText(error)}`));
            }
        } catch (error) {
            this.fail(error);
        }
    }

    /**
     * Point the screencast at the tab Stagehand currently works on (a
     * selfHeal switch re-takes the active tab, which may be another one).
     * Failures only cost the live view, so they are logged, not raised.
     */
    private async syncScreencast(): Promise<void> {
        if (!this.driver || !this.screencaster) {
            return;
        }
        try {
            await this.screencaster.show(await this.driver.pageTargetId());
        } catch (error) {
            this.deps.ctx.logger.warn(
                `browser recording ${this.recordingId}: screencast could not follow the page: ${String(error)}`,
            );
        }
    }

    /** The live screencast (after `open`). */
    get frames(): Screencaster | undefined {
        return this.screencaster;
    }

    /**
     * Current state for the UI.
     *
     * @returns Snapshot.
     */
    state(): RecordingState {
        return {
            recordingId: this.recordingId,
            automationId: this.start.automationId,
            startUrl: this.start.startUrl,
            status: this.status,
            ...(this.error ? { error: this.error } : {}),
            script: this.script,
            parameters: this.parameters,
            secrets: this.secrets,
            visitedHosts: this.hosts,
            suggestedDomains: suggestDomains(this.hosts, new URL(this.start.startUrl).hostname),
            messages: this.messages,
            ...(this.activity ? { activity: this.activity } : {}),
            ...(this.pendingInput ? { pendingInput: this.pendingInput } : {}),
            ...(this.result ? { result: this.result } : {}),
            directControl: this.directControlState(),
            purpose: this.purpose,
            ...(this.renewal !== undefined ? { renewal: this.renewal } : {}),
            ...(this.start.base && this.isEditing
                ? {
                      editing: {
                          version: this.start.base.version,
                          description: this.start.base.description,
                          domains: this.start.base.domains,
                          requiresPrivileged: this.start.base.requiresPrivileged,
                          hasChanges: this.hasChanges(),
                      },
                  }
                : {}),
        };
    }

    /**
     * Direct control as the UI shows it.
     *
     * @returns Its state.
     */
    private directControlState(): DirectControlState {
        const isOngoing = this.controlPhase === "active" || this.controlPhase === "finishing";
        return {
            available: this.isControlAvailable(),
            active: this.controlPhase === "active",
            ...(isOngoing && this.controlUrl !== undefined ? { url: this.controlUrl } : {}),
            ...(this.pendingCookies !== undefined ? { pendingCookies: this.pendingCookies } : {}),
        };
    }

    /**
     * Whether the user may take control of the browser now: only while the
     * assistant is idle, and
     * - when renewing: always (it is the whole point),
     * - when importing: before the first instruction, and for a script that
     *   relies on access unlocked by hand also until a full test run got
     *   through (a failed login can be repeated),
     * - when recording: at the very start — nothing written, nothing asked.
     *
     * @returns True when the "take control" offer stands.
     */
    private isControlAvailable(): boolean {
        if (this.controlPhase !== "available" || this.status !== "ready") {
            return false;
        }
        if (this.isRenewing) {
            return true;
        }
        const hasInstructed = this.messages.some((message) => message.role === "user");
        if (this.isImporting) {
            return !hasInstructed || (this.lastFullRun === undefined && this.hasAccessGate());
        }
        return this.script.trim().length === 0 && !hasInstructed;
    }

    /**
     * Whether the current script marks a call as access gate (gate: true).
     *
     * @returns True when it has one; false also for a script that does not check.
     */
    private hasAccessGate(): boolean {
        return accessGateLine({ script: this.script, parameters: this.parameters }) !== undefined;
    }

    /**
     * Hand the browser to the user (the "take control" button): from now on
     * {@link controlInput} replays the user's inputs until
     * {@link stopDirectControl}. Ignored unless {@link isControlAvailable}.
     */
    async startDirectControl(): Promise<void> {
        const driver = this.driver;
        if (!this.isControlAvailable() || driver === undefined) {
            return;
        }
        this.controlPhase = "active";
        this.controlBefore = await snapshotPage(driver).catch(() => snapshotFromText("", ""));
        this.controlUrl = await driver.url().catch(() => this.start.startUrl);
        this.controlUrlTimer = setInterval(() => void this.refreshControlUrl(), 1000);
        this.deps.ctx.logger.info(
            `browser recording ${this.recordingId}: the user took direct control of the browser on ${this.controlUrl}`,
        );
        this.touch();
        this.emit();
    }

    /**
     * One input of the user in direct control, replayed in the tab the
     * user sees. Inputs reach the browser in order; ignored when the user
     * is not in control. The input itself is never logged (it may be a
     * password).
     *
     * @param event The input.
     */
    controlInput(event: ControlInputEvent): void {
        const screencaster = this.screencaster;
        if (this.controlPhase !== "active" || screencaster === undefined) {
            return;
        }
        if (Date.now() - this.lastControlTouch > CONTROL_TOUCH_INTERVAL_MS) {
            this.lastControlTouch = Date.now();
            this.touch();
        }
        this.controlInputs = this.controlInputs
            .then(() => screencaster.dispatchInput(event))
            .catch((error: unknown) =>
                this.deps.ctx.logger.warn(
                    `browser recording ${this.recordingId}: a ${event.kind} input of the user did not reach the browser: ${errorText(error)}`,
                ),
            );
    }

    /**
     * The user is done steering ("Stop direct control"). Stagehand moves to
     * the tab the user sees; when the browser holds session cookies the user
     * is asked which to keep (answered by {@link finishDirectControl}),
     * otherwise the recording starts at once.
     */
    async stopDirectControl(): Promise<void> {
        if (this.controlPhase !== "active") {
            return;
        }
        this.controlPhase = "finishing";
        clearInterval(this.controlUrlTimer);
        this.emit();
        await this.controlInputs;
        const driver = this.driver;
        const targetId = this.screencaster?.currentTargetId;
        if (driver !== undefined && targetId !== undefined) {
            const isOnTab = await driver.switchToTab(targetId).catch(() => false);
            if (!isOnTab) {
                this.deps.ctx.logger.warn(
                    `browser recording ${this.recordingId}: Stagehand does not know the tab ${targetId} the user ended on; it stays on its own tab`,
                );
            }
        }
        this.controlUrl = (await driver?.url().catch(() => undefined)) ?? this.controlUrl;
        const session = this.session;
        const cookies =
            session === undefined
                ? []
                : await listSessionCookies(session.cdp).catch((error: unknown) => {
                      this.deps.ctx.logger.warn(
                          `browser recording ${this.recordingId}: reading the session cookies after direct control failed: ${errorText(error)}`,
                      );
                      return [];
                  });
        if (cookies.length === 0) {
            await this.finishDirectControl([]);
            return;
        }
        this.pendingCookies = cookies;
        this.emit();
    }

    /**
     * End direct control: keep the chosen session cookies (as persistent
     * ones, so the login survives the browser's restart in the next run),
     * record a goto to the page the user ended on and start the recording
     * there.
     *
     * @param persist The session cookies to keep (only ones offered count).
     */
    async finishDirectControl(persist: readonly CookieKey[]): Promise<void> {
        if (this.controlPhase !== "finishing") {
            return;
        }
        const offered = this.pendingCookies ?? [];
        const chosen = persist.filter((key) =>
            offered.some(
                (cookie) =>
                    cookie.domain === key.domain &&
                    cookie.name === key.name &&
                    cookie.path === key.path,
            ),
        );
        this.pendingCookies = undefined;
        this.setActivity("Taking over the browser where you stopped…", true);
        try {
            const kept =
                this.session === undefined
                    ? []
                    : await persistSessionCookies(this.session.cdp, chosen);
            if (kept.length > 0) {
                const domains = [...new Set(kept.map((cookie) => cookie.domain))];
                this.say(
                    "system",
                    `Kept ${kept.length} session cookie${kept.length === 1 ? "" : "s"} for 400 days: ${domains.join(", ")}`,
                );
            }
            if (this.isRenewing) {
                await this.verifyRenewal();
            } else if (this.isImporting) {
                await this.noteImportLogin();
            } else {
                await this.recordControlEnd();
            }
        } catch (error) {
            this.say(
                "system",
                `${this.isRenewing ? "Checking the renewed access" : "Taking over after direct control"} failed: ${errorText(error)}`,
            );
            if (this.renewal !== undefined && this.renewal.status === "checking") {
                this.renewal = { status: "failed", reason: errorText(error) };
            }
        } finally {
            // A renewal that did not work can be tried again by hand; an
            // import may need a login by hand again.
            this.controlPhase =
                (this.isRenewing || this.isImporting) && !this.isFinished() ? "available" : "done";
            if (this.status === "working") {
                this.status = "ready";
            }
            this.activity = undefined;
            if (!this.isFinished()) {
                this.touch();
            }
            this.emit();
        }
    }

    /** Progress of a renewal (see {@link verifyRenewal}); undefined until the first check. */
    private renewal: RenewalState | undefined;

    /**
     * After the user unlocked the access by hand again: run the script up
     * to its first `gate` the way the next run starts (session cookies gone,
     * profile kept) and record that as a run of origin `renewal`, which
     * clears the automation's attention when it worked. On success the
     * session ends (the profile keeps the new cookies); otherwise the user
     * can try again.
     *
     * @throws Error when the script has no gate.
     */
    private async verifyRenewal(): Promise<void> {
        const base = this.start.base;
        const driver = this.driver;
        if (base === undefined || driver === undefined) {
            return;
        }
        const gate = accessGateLine(base);
        if (gate === undefined) {
            throw new Error(
                "the script marks no call as access gate (gate: true) — edit it by chat to mark the call that needs the access",
            );
        }
        this.status = "working";
        this.renewal = { status: "checking" };
        this.setActivity("Checking: starting over like the next run does…", true);
        const startedAt = new Date();
        await this.refreshHosts();
        const origins = [
            ...new Set([
                new URL(this.start.startUrl).origin,
                ...this.hosts.map((host) => `https://${host}`),
            ]),
        ];
        await driver.resetBrowserState("restarted", origins);
        await driver.goto(this.start.startUrl);
        const outcome = await runScript({
            driver,
            script: checkScript(
                base.script,
                LANGUAGE_API,
                base.parameters.map((parameter) => parameter.name),
            ),
            elements: base.elements,
            params: { ...this.paramValues },
            secrets: { ...this.secretTexts },
            totp: this.totp,
            ...(this.picker ? { pick: this.picker } : {}),
            allowedDomains: base.domains,
            hooks: {
                onEvent: (event) => {
                    if (event.type === "call") {
                        this.setActivity(`Checking, line ${event.line}: ${clip(event.call, 160)}…`);
                    }
                },
            },
            signal: AbortSignal.any([
                this.lifetime.signal,
                AbortSignal.timeout(TEST_RUN_TIMEOUT_MS),
            ]),
            stopAfterGate: true,
        });
        const isRenewed = outcome.ok && outcome.stoppedAtGate === true;
        const reason = isRenewed
            ? undefined
            : outcome.failure !== undefined
              ? `line ${outcome.failure.line}: ${outcome.failure.reason}`
              : `the run did not reach line ${gate}`;
        await this.deps.runs
            .insertFinished({
                id: `renew${Date.now().toString(36)}${randomBytes(3).toString("hex")}`,
                automationId: base.id,
                origin: "renewal",
                prompt: "Renewed the access by hand",
                status: isRenewed ? "succeeded" : "failed",
                result: isRenewed
                    ? { summary: `Access renewed: the automation works again up to line ${gate}.` }
                    : {
                          summary: `Access not renewed: ${reason}`,
                          ...(outcome.failure !== undefined ? { failure: outcome.failure } : {}),
                      },
                error: isRenewed ? null : `Access not renewed: ${reason}`,
                versionUsed: base.version,
                startedAt,
            })
            .catch((error: unknown) =>
                this.deps.ctx.logger.warn(
                    `browser recording ${this.recordingId}: could not record the renewal check of automation "${base.id}" as a run: ${errorText(error)}`,
                ),
            );
        this.deps.ctx.logger.info(
            `browser recording ${this.recordingId}: renewal check of automation "${base.id}" ${isRenewed ? "succeeded" : `failed: ${reason}`}`,
        );
        if (!isRenewed) {
            this.renewal = { status: "failed", reason: reason ?? "unknown" };
            this.say(
                "assistant",
                `The access does not work yet — ${reason}. Take control again and get to the page the automation needs, or edit the automation by chat if the site changed.`,
            );
            return;
        }
        this.renewal = { status: "ok" };
        this.say(
            "assistant",
            `**Access renewed.** A run starting like the next real one got through to line ${gate}. The browser profile keeps the new login.`,
        );
        this.status = "saved";
        this.emit();
        await this.close();
    }

    /**
     * After direct control: tell the pilot where the user ended and suggest
     * the script's first line — an `open` of that page marked as gate, with
     * a check from the change between the start page and that page. The
     * page is not opened again (a login callback URL may not work twice).
     */
    private async recordControlEnd(): Promise<void> {
        const driver = this.driver;
        if (driver === undefined) {
            return;
        }
        const url = await driver.url();
        if (isSamePage(url, this.start.startUrl)) {
            this.say(
                "assistant",
                "You are back on the start page — we start here. Tell me what the automation should do.",
            );
            this.pilotNote = `[Browser note: before this, the user controlled the browser by hand (e.g. to log in or to solve a captcha) and ended on the start page ${url}. What they did is kept in the browser profile for every run; do not script it. Mark the first call that only works thanks to it with gate: true (a run failing there tells the user to renew the access by hand).]`;
            return;
        }
        const secrets = this.secretValues();
        const before = redactSnapshot(this.controlBefore ?? snapshotFromText("", ""), secrets);
        const after = redactSnapshot(await waitForStablePage(driver), secrets);
        const expect = toScriptExpect(
            proposeExpectation(diffSnapshots(before, after), before, after),
        );
        await this.refreshHosts();
        this.say(
            "assistant",
            `We go on from ${url}, where you stopped. Every run opens this page after the start page. Tell me what the automation should do.`,
        );
        this.pilotNote = `[Browser note: before this, the user controlled the browser by hand (e.g. to log in or to solve a captcha) and ended on ${url}. What the user did is kept in the browser profile for every run, so do not script a login unless the user asks for it. The script starts with opening that page, marked as access gate (a run failing there tells the user to renew the access by hand): ${`open(${JSON.stringify(url)}${optionsText({ expect, gate: true })});`}]`;
    }

    /**
     * After the user logged in by hand while setting up an import: nothing
     * is written — the pilot is told where the user ended and checks it with
     * a run.
     */
    private async noteImportLogin(): Promise<void> {
        const url = (await this.driver?.url().catch(() => undefined)) ?? this.start.startUrl;
        this.say(
            "assistant",
            `You stopped on ${url}. What you did stays in the browser profile for every run. Tell me to do a test run when you are ready.`,
        );
        this.pilotNote = `[Browser note: the user controlled the browser by hand (to log in or to solve a captcha) and ended on ${url}. That is kept in the browser profile; the script stays. Check it with run_script start=as-is.]`;
    }

    /** Re-read the URL of the tab the user sees in direct control (shown above the browser). */
    private async refreshControlUrl(): Promise<void> {
        const targetId = this.screencaster?.currentTargetId;
        if (
            this.controlPhase !== "active" ||
            targetId === undefined ||
            this.session === undefined
        ) {
            return;
        }
        try {
            const { targetInfo } = await this.session.cdp.send<{ targetInfo: { url: string } }>(
                "Target.getTargetInfo",
                { targetId },
            );
            if (targetInfo.url !== this.controlUrl) {
                this.controlUrl = targetInfo.url;
                this.emit();
            }
        } catch {
            // The tab is switching (closed popup); the next poll reads the new one.
        }
    }

    /**
     * Listen to state changes.
     *
     * @param listener Callback.
     * @returns Unsubscribe.
     */
    subscribe(listener: (state: RecordingState) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * A chat instruction from the user. Serialized: one at a time.
     *
     * @param text Instruction.
     */
    chat(text: string): void {
        const trimmed = text.trim();
        if (trimmed.length === 0 || this.isFinished()) {
            return;
        }
        if (this.controlPhase === "active" || this.controlPhase === "finishing") {
            return;
        }
        if (this.isRenewing) {
            // No assistant here: to change the plan, the user edits it by chat.
            return;
        }
        if (!this.isImporting) {
            this.controlPhase = "done";
        }
        this.say("user", trimmed);
        this.touch();
        this.queue = this.queue
            .then(() => this.runPilot(trimmed))
            .catch((error: unknown) => this.say("system", `Error: ${errorText(error)}`));
    }

    /**
     * Stop the assistant's current turn: the model call, a tool call under
     * way (the turn does not wait for it; a browser action already sent
     * still finishes in the background), a test run between its calls and
     * a pending input request. What was recorded so far stays.
     *
     * @returns Whether a turn was running.
     */
    stop(): boolean {
        const turn = this.turnAbort;
        if (turn === undefined || turn.signal.aborted) {
            return false;
        }
        turn.abort(new Error("stopped by the user"));
        this.setActivity("Stopping…", true);
        const resolve = this.resolveInput;
        if (resolve !== undefined) {
            this.pendingInput = undefined;
            this.resolveInput = undefined;
            resolve(null);
        }
        this.emit();
        return true;
    }

    /**
     * The user answered a pending secret / code request.
     *
     * @param requestId Request.
     * @param value Value, or null to cancel.
     * @returns Whether a request was answered.
     */
    async submitInput(requestId: string, value: string | null): Promise<boolean> {
        const pending = this.pendingInput;
        if (!pending || pending.requestId !== requestId || !this.resolveInput) {
            return false;
        }
        if (value !== null && pending.kind === "secret") {
            const secretName = `browser/${this.start.automationId}/${pending.variable}`;
            if (pending.secretKind === "totp") {
                parseTotpSecret(value);
            }
            const label = `${this.start.automationId}: ${pending.label}`;
            if (this.isEditing) {
                // The saved automation keeps its credentials until the edit is saved.
                this.stagedSecrets.set(pending.variable, { name: secretName, value, label });
            } else {
                await this.deps.ctx.secrets.set(secretName, value, { label });
            }
            const isNewSecret = !this.secrets.some((s) => s.variable === pending.variable);
            this.secrets = [
                ...this.secrets.filter((s) => s.variable !== pending.variable),
                {
                    variable: pending.variable,
                    kind: pending.secretKind ?? "other",
                    secret: secretName,
                    description: pending.label,
                },
            ];
            if (isNewSecret) {
                this.announceVariable("secret", pending.variable, pending.label);
            }
            if (pending.secretKind === "totp") {
                this.totp[pending.variable] = parseTotpSecret(value);
            } else {
                this.secretTexts[pending.variable] = value;
            }
        }
        const resolve = this.resolveInput;
        this.pendingInput = undefined;
        this.resolveInput = undefined;
        this.status = "working";
        this.setActivity(
            value === null
                ? "Okay, skipped — deciding what to do instead…"
                : "Thanks — continuing…",
            true,
        );
        resolve(value);
        this.touch();
        return true;
    }

    /**
     * Save: a new automation, or — when editing — a new version of the
     * edited one (refused when it was saved elsewhere meanwhile), or — when
     * importing — the imported one as version 1 (refused when the id was
     * taken meanwhile). Secret values entered while editing or importing
     * are written only after the automation is stored.
     *
     * @param edits Review form.
     * @returns The stored automation.
     * @throws If the recording is not in review, has no valid script, an
     *   edit changed nothing, or the edited automation changed meanwhile.
     */
    async save(edits: RecordingSave): Promise<Automation> {
        if (this.status !== "review" && this.status !== "ready") {
            throw new Error(
                "Finish the recording first (the assistant asks when the goal is reached).",
            );
        }
        if (this.script.trim().length === 0) {
            throw new Error("There is no script yet.");
        }
        const checked = this.checkedScript();
        if ("problems" in checked) {
            throw new Error(
                `The script has problems; ask the assistant to fix them first: ${checked.problems.join("; ")}`,
            );
        }
        const base = this.start.base;
        const draft = {
            id: this.start.automationId,
            description: edits.description,
            ...(this.thumbnail ? { thumbnail: this.thumbnail } : {}),
            startUrl: this.start.startUrl,
            domains: [...edits.domains],
            parameters: this.parameters,
            secrets: this.secrets,
            requiresPrivileged: edits.requiresPrivileged,
            script: this.script,
            elements: elementsOfScript(this.elements, checked),
        };
        if (base === undefined) {
            const automation = await this.deps.store.create(draft);
            this.status = "saved";
            this.emit();
            await this.close();
            return automation;
        }
        if (!this.hasChanges()) {
            throw new Error(`Nothing was changed; v${base.version} stays as it is.`);
        }
        const automation = this.isImporting
            ? await this.deps.store.create(draft, "imported")
            : await this.deps.store.update(draft, "edited", base.version);
        const failedSecrets: string[] = [];
        for (const [variable, staged] of this.stagedSecrets) {
            try {
                await this.deps.ctx.secrets.set(staged.name, staged.value, {
                    label: staged.label,
                });
            } catch (error) {
                this.deps.ctx.logger.warn(
                    `browser recording ${this.recordingId}: the secret "${staged.name}" entered while editing automation "${automation.id}" could not be stored: ${errorText(error)}`,
                );
                failedSecrets.push(`"${variable}"`);
            }
        }
        this.stagedSecrets.clear();
        this.deps.ctx.logger.info(
            this.isImporting
                ? `browser recording ${this.recordingId}: saved the imported automation "${automation.id}" as version ${automation.version}`
                : `browser recording ${this.recordingId}: saved the edit of automation "${automation.id}" as version ${automation.version} (was ${base.version})`,
        );
        this.status = "saved";
        this.emit();
        await this.close();
        if (failedSecrets.length > 0) {
            throw new Error(
                `Saved as v${automation.version}, but ${failedSecrets.join(", ")} could not be stored in the secret store. Set ${failedSecrets.length === 1 ? "it" : "them"} again before the next run.`,
            );
        }
        return automation;
    }

    /**
     * Throw the recording away (and the secrets it stored). An edit of a
     * saved automation leaves that automation as it was.
     */
    async discard(): Promise<void> {
        await this.close();
    }

    /**
     * Stop the browser. Idempotent. A recording that ends unsaved — discard,
     * idle timeout, failure, daemon stop — leaves nothing behind: its
     * browser profile (cookies, logins) and its secrets are deleted, so a
     * new recording under the same id starts clean; the same holds for an
     * unsaved import. An edit of a saved automation keeps its profile and
     * secrets; only the secret values entered during the edit are dropped.
     */
    async close(): Promise<void> {
        clearTimeout(this.idleTimer);
        clearInterval(this.controlUrlTimer);
        clearTimeout(this.activityTimer);
        this.activity = undefined;
        this.isClosing = true;
        this.lifetime.abort();
        if (this.resolveInput) {
            this.resolveInput(null);
            this.resolveInput = undefined;
            this.pendingInput = undefined;
        }
        await this.screencaster?.stop().catch(() => undefined);
        await this.session?.close().catch(() => undefined);
        this.session = undefined;
        this.release?.();
        this.release = undefined;
        this.stagedSecrets.clear();
        if (this.status !== "saved" && (this.start.base === undefined || this.isImporting)) {
            await forgetUnsavedAutomation(this.deps, this.start.automationId).catch(
                (error: unknown) =>
                    this.deps.ctx.logger.warn(
                        `browser recording ${this.recordingId}: could not clean up the unsaved automation "${this.start.automationId}": ${errorText(error)}`,
                    ),
            );
        }
        if (this.status !== "saved" && this.status !== "failed") {
            this.status = "closed";
        }
        this.emit();
    }

    /** Whether no more input is accepted. */
    isFinished(): boolean {
        return this.status === "saved" || this.status === "closed" || this.status === "failed";
    }

    /**
     * Preview of the start page: taken right before the pilot's first turn,
     * replaced when the pilot calls `save_thumbnail_screenshot`.
     */
    private thumbnail: string | undefined;
    /** Whether the preview was attempted (it is taken once, before any action). */
    private hasTakenThumbnail = false;

    /** Tool calls in a row, in this turn, that changed neither the page nor the script. */
    private exploringCalls = 0;

    /** What those calls did (live status texts), for a reply the pilot did not write. */
    private exploringLog: string[] = [];

    /** Aborts the running pilot turn (the user's stop button); undefined between turns. */
    private turnAbort: AbortController | undefined;

    /**
     * One pilot turn for a user instruction.
     *
     * @param instruction User text.
     */
    private async runPilot(instruction: string): Promise<void> {
        if (!this.recorder || !this.driver || this.isFinished()) {
            return;
        }
        this.status = "working";
        this.setActivity("Reading your instruction…", true);
        const missed = this.takeUnreportedDownloads();
        const notice =
            missed === undefined
                ? ""
                : `[Browser note: while you were waiting, these files were downloaded: ${missed.map((f) => `${f.name} (${f.bytes} bytes)`).join(", ")}.]\n\n`;
        const pilotNote = this.pilotNote === undefined ? "" : `${this.pilotNote}\n\n`;
        this.pilotNote = undefined;
        this.history.push({ role: "user", content: `${pilotNote}${notice}${instruction}` });
        this.exploringCalls = 0;
        this.exploringLog = [];
        const turn = new AbortController();
        this.turnAbort = turn;
        await this.takeThumbnail();
        const versionBefore = this.scriptVersion;
        try {
            // A turn that thinks until the output limit gets one nudge to
            // decide; if it thinks itself out again, the turn ends.
            let call = await this.runPilotCall();
            if (call.isCut) {
                this.history.push({ role: "user", content: decideNowNote(call.cutReasoning) });
                this.setActivity("Thought too long — asking for a decision now…", true);
                call = await this.runPilotCall();
            }
            if (call.isCut) {
                this.say(
                    "assistant",
                    `I got stuck weighing options and stopped before deciding. ${this.turnSummary(versionBefore)} Tell me a bit more precisely what to do next.`,
                );
                return;
            }
            const text = withoutToolMarkup(call.text).trim();
            // New domains are announced before the reply.
            await this.refreshHosts();
            this.say("assistant", text.length > 0 ? text : this.replyFallback(versionBefore));
        } catch (error) {
            if (turn.signal.aborted) {
                // The turn's own messages are incomplete (tool calls without
                // results): the history keeps only that the user stopped it.
                this.history.push({
                    role: "assistant",
                    content: `[Stopped by the user before I finished. ${this.turnSummary(versionBefore)}]`,
                });
                this.say("system", `Stopped. ${this.turnSummary(versionBefore)}`);
                return;
            }
            this.say(
                "assistant",
                `Something went wrong: ${errorText(error)}. You can repeat the instruction or tell me what to do instead.`,
            );
        } finally {
            this.turnAbort = undefined;
            if (this.status === "working" || this.status === "waiting-input") {
                this.status = "ready";
            }
            this.activity = undefined;
            await this.refreshHosts();
            this.emit();
        }
    }

    /**
     * One streamed pilot call over the history (up to its step limit); its
     * messages are appended to the history — a step cut off while thinking
     * leaves no empty assistant message behind.
     *
     * @returns Whether the call ended at the output limit (cut off while
     *   thinking), the text of its last step and — when cut — what it had
     *   thought in that step (the cut message itself is dropped).
     * @throws The stream's error.
     */
    private async runPilotCall(): Promise<{
        readonly isCut: boolean;
        readonly text: string;
        readonly cutReasoning: string;
    }> {
        const pilot = this.recorder as HostLanguageModel;
        let stepStarted = Date.now();
        let stepNumber = 0;
        let reasoning = "";
        let answer = "";
        // What of this step's text is already in the chat as a remark.
        let shownRemark = "";
        /** The reasoning of the last step that hit the output limit. */
        let cutReasoning = "";
        let streamError: unknown;
        const result = streamText({
            model: pilot.model,
            system: this.systemPrompt(),
            // Plan and downloads change with every tool call. After too much
            // looking around without progress, the pilot has to answer.
            prepareStep: ({ stepNumber: modelStep }) => {
                if (modelStep >= MAX_TURN_STEPS - 1) {
                    // The turn's last step: always end with an answer to the user.
                    return {
                        system: `${this.systemPrompt()}\n\n${LAST_STEP_NOTE}`,
                        toolChoice: "none" as const,
                    };
                }
                if (this.exploringCalls < MAX_EXPLORING_CALLS) {
                    return { system: this.systemPrompt() };
                }
                this.deps.ctx.logger.info(
                    `browser recording ${this.recordingId}: pilot explored ${this.exploringCalls} tool calls without changing the plan; its tools are taken away for this step`,
                );
                this.setActivity("Looked around long enough — reporting back to you…", true);
                return {
                    system: `${this.systemPrompt()}\n\n${exploreStop(this.exploringCalls)}`,
                    toolChoice: "none" as const,
                };
            },
            messages: this.history,
            tools: this.withActivity(this.tools()),
            ...(this.turnAbort ? { abortSignal: this.turnAbort.signal } : {}),
            stopWhen: isStepCount(MAX_TURN_STEPS),
            // A pilot step needs a few hundred tokens; a model that talks
            // itself into circles is cut off and told to decide instead of
            // thinking for minutes.
            maxOutputTokens: PILOT_MAX_OUTPUT_TOKENS,
            maxRetries: 2,
            onError: ({ error }) => {
                streamError = error;
            },
            onChunk: ({ chunk }) => {
                if (chunk.type === "reasoning-delta") {
                    reasoning += chunk.text;
                    const thought = lastThought(reasoning);
                    if (thought) {
                        this.setActivity(`Thinking: ${thought}`);
                    }
                } else if (chunk.type === "text-delta") {
                    answer += chunk.text;
                    this.setActivity(clip(answer.trim(), 240));
                } else if (chunk.type === "tool-input-start") {
                    // The text before a tool call is complete now: show it
                    // before the tool runs and posts its own notes.
                    shownRemark += this.showRemark(answer.slice(shownRemark.length));
                    this.setActivity(
                        `Preparing: ${TOOL_LABELS[chunk.toolName] ?? chunk.toolName}…`,
                    );
                }
            },
            onStepFinish: (step) => {
                const now = Date.now();
                const tools = step.toolCalls.map((call) => call.toolName).join(", ");
                this.deps.ctx.logger.info(
                    `browser recording ${this.recordingId}: pilot step took ${now - stepStarted} ms (model + tools: ${tools || "none"}; ${step.usage.inputTokens ?? "?"} in / ${step.usage.outputTokens ?? "?"} out tokens${step.finishReason === "length" ? "; cut off at the output limit" : ""})`,
                );
                stepStarted = now;
                stepNumber += 1;
                if (step.finishReason === "length") {
                    cutReasoning = reasoning;
                }
                reasoning = "";
                const shown = shownRemark;
                answer = "";
                shownRemark = "";
                if (step.toolCalls.length > 0) {
                    // Text after the last tool call of the step (rare), or all
                    // of it when the stream never announced the tool call.
                    this.showRemark(
                        step.text.startsWith(shown) ? step.text.slice(shown.length) : step.text,
                    );
                    this.setActivity(
                        `Done with step ${stepNumber} — looking at the page and planning the next one…`,
                    );
                }
                return this.syncScreencast();
            },
        });
        await result.consumeStream();
        if (this.turnAbort?.signal.aborted) {
            throw new Error("stopped by the user");
        }
        if (streamError !== undefined) {
            throw streamError;
        }
        // All steps' messages (tool calls with their step ids and results),
        // not only the last step's (`response.messages`).
        const messages = await result.responseMessages;
        this.history = [
            ...this.history,
            ...messages
                .map(withoutToolMarkupInMessage)
                .filter((message) => !isEmptyAssistantMessage(message)),
        ];
        return {
            isCut: (await result.finishReason) === "length",
            text: await result.text,
            cutReasoning,
        };
    }

    /**
     * Reply when the pilot ended its turn without text: after looking
     * around in vain, what it tried and a question; else what changed.
     *
     * @param versionBefore Script version before the turn.
     * @returns Chat text.
     */
    private replyFallback(versionBefore: number): string {
        if (this.exploringCalls < MAX_EXPLORING_CALLS) {
            return this.turnSummary(versionBefore);
        }
        const tried = this.exploringLog.map((line) => `- ${line.replace(/…$/, "")}`).join("\n");
        return `I looked around for a while without getting further:\n${tried}\n\n${this.turnSummary(versionBefore)} How should I go on?`;
    }

    /**
     * Closing chat line when the pilot ended its turn without text.
     *
     * @param versionBefore Script version before the turn.
     * @returns Message.
     */
    private turnSummary(versionBefore: number): string {
        return this.scriptVersion === versionBefore
            ? "Done — the script did not change this time. What should I do next?"
            : "Done — I changed the script. What's next?";
    }

    /**
     * Wrap every tool so that its start shows up as the live status, and
     * count calls that changed neither the page nor the script.
     *
     * @param tools Tool set.
     * @returns The same tools, announcing themselves.
     */
    private withActivity<T extends ToolSet>(tools: T): T {
        const wrapped: Record<string, unknown> = {};
        for (const [name, definition] of Object.entries(tools)) {
            const execute = definition.execute;
            wrapped[name] =
                execute === undefined
                    ? definition
                    : {
                          ...definition,
                          execute: async (input: unknown, options: unknown) => {
                              if (this.turnAbort?.signal.aborted) {
                                  return { ok: false, error: "stopped by the user" };
                              }
                              this.setActivity(describeToolCall(name, input), true);
                              const contentBefore = this.contentSignature();
                              const tabsBefore = OPENS_TABS.has(name)
                                  ? await this.otherTabs()
                                  : undefined;
                              const raw = await this.untilStopped(
                                  (execute as (i: unknown, o: unknown) => Promise<unknown>)(
                                      input,
                                      options,
                                  ),
                              ).catch((error: unknown) => {
                                  if (this.turnAbort?.signal.aborted) {
                                      return { ok: false, error: "stopped by the user" };
                                  }
                                  throw error;
                              });
                              const isExploring =
                                  EXPLORING_TOOLS.has(name) &&
                                  this.contentSignature() === contentBefore &&
                                  !(OPENS_TABS.has(name) && hasChangedPage(raw));
                              this.exploringCalls = isExploring ? this.exploringCalls + 1 : 0;
                              this.exploringLog = isExploring
                                  ? [...this.exploringLog, describeToolCall(name, input)]
                                  : [];
                              const result =
                                  tabsBefore === undefined
                                      ? raw
                                      : await this.withNewTabNotice(raw, tabsBefore);
                              return this.withDialogNotice(this.withDownloadNotice(result));
                          },
                      };
        }
        return wrapped as T;
    }

    /**
     * URLs of the tabs besides the automation's own; empty when they
     * cannot be read (that only costs the notice).
     *
     * @returns URLs.
     */
    private async otherTabs(): Promise<string[]> {
        return (await this.driver?.otherTabUrls().catch(() => [])) ?? [];
    }

    /**
     * Tell the pilot about tabs a tool call opened: the automation keeps
     * working in its own tab and never sees them otherwise. Files a page
     * opens in a tab of their own (`blob:`) turn into downloads and their
     * tab closes, so a blob tab is reported only if it is still there
     * after that.
     *
     * @param result Tool result.
     * @param before Tab URLs before the call.
     * @returns The result, with `newTabs` when tabs were opened.
     */
    private async withNewTabNotice(result: unknown, before: readonly string[]): Promise<unknown> {
        const opened = async () => {
            const remaining = [...before];
            return (await this.otherTabs()).filter((url) => {
                const index = remaining.indexOf(url);
                if (index >= 0) {
                    remaining.splice(index, 1);
                    return false;
                }
                return true;
            });
        };
        let tabs = await opened();
        if (tabs.some((url) => url.startsWith("blob:"))) {
            await new Promise((resolve) => setTimeout(resolve, BLOB_TAB_SETTLE_MS));
            tabs = await opened();
        }
        if (tabs.length === 0 || typeof result !== "object" || result === null) {
            return result;
        }
        return {
            ...result,
            newTabs: tabs,
            newTabsNote:
                "The action opened a tab the automation does not work in (it stays in its own tab, and later runs never look at other tabs). If what you need is in that tab, open its URL with goto instead, or ask the user.",
        };
    }

    /**
     * Add the native dialogs to a tool result: alerts and "leave page?"
     * confirmed automatically since the last call, and a `confirm` /
     * `prompt` that is open now (part of the page's state).
     *
     * @param result Tool result.
     * @returns The result with the dialog notes.
     */
    private withDialogNotice(result: unknown): unknown {
        const driver = this.driver;
        if (driver === undefined || typeof result !== "object" || result === null) {
            return result;
        }
        const secrets = this.secretValues();
        const answered = driver.takeAutoAnsweredDialogs();
        const open = driver.openDialog();
        const isReported = "dialog" in result;
        if (answered.length === 0 && (open === undefined || isReported)) {
            return result;
        }
        return {
            ...result,
            ...(answered.length > 0
                ? {
                      autoConfirmedDialogs: answered.map(
                          (dialog) => `${dialog.type}: "${redactSecrets(dialog.message, secrets)}"`,
                      ),
                      autoConfirmedNote:
                          "The page showed these messages; alerts and 'leave this page?' are confirmed with OK automatically, in later runs too. Nothing to record for them.",
                  }
                : {}),
            ...(open !== undefined && !isReported
                ? {
                      dialog: {
                          type: open.type,
                          message: redactSecrets(open.message, secrets),
                      },
                      dialogNote: DIALOG_NOTE,
                  }
                : {}),
        };
    }

    /**
     * Add the downloads the pilot has not heard of yet to a tool result,
     * so it learns about files whatever started them (a click it did not
     * expect to download, a page that downloads on its own).
     *
     * @param result Tool result.
     * @returns The result, with `downloadedFiles` when files arrived.
     */
    private withDownloadNotice(result: unknown): unknown {
        const files = this.takeUnreportedDownloads();
        if (files === undefined || typeof result !== "object" || result === null) {
            return result;
        }
        return {
            ...result,
            downloadedFiles: files,
            downloadNote:
                "These files were downloaded since your last tool call. If you did not expect a download, find out what started it before going on.",
        };
    }

    /**
     * Update the live status. Throttled (streamed reasoning changes it many
     * times a second); `immediate` pushes at once.
     *
     * @param text Status line.
     * @param immediate Skip the throttle.
     */
    private setActivity(text: string, immediate = false): void {
        this.activity = text;
        if (immediate) {
            clearTimeout(this.activityTimer);
            this.activityTimer = undefined;
            this.emit();
            return;
        }
        if (this.activityTimer === undefined) {
            this.activityTimer = setTimeout(() => {
                this.activityTimer = undefined;
                this.emit();
            }, 300);
        }
    }

    /**
     * The pilot's tools: looking around (nothing is recorded), the script,
     * parameters and secrets, test runs, finish.
     *
     * @returns AI SDK tool set.
     */
    private tools() {
        const driver = this.driver as StagehandDriver;
        return {
            open_url: tool({
                description:
                    "Open a URL in the browser (nothing is recorded). The result shows what changed and a suggested script line with a check.",
                inputSchema: jsonSchema<{ url: string }>({
                    type: "object",
                    properties: { url: { type: "string" } },
                    required: ["url"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const downloadsBefore = driver.completedDownloads().length;
                        const before = await snapshotPage(driver).catch(() =>
                            snapshotFromText("", ""),
                        );
                        await driver.goto(input.url);
                        const observed = await this.observeChange(before, downloadsBefore, false);
                        return {
                            ...observed.report,
                            suggestedLine: `open(${this.scriptText(input.url)}${optionsText({ expect: observed.expect })});`,
                        };
                    }),
            }),
            act: tool({
                description:
                    "Do one action on the page (click, type, select, press a key) described in natural language; nothing is recorded. Write %name% for a parameter's current value or a secret (typed without you seeing it). The result shows what was done, what changed on the page and a suggested script line with a check.",
                inputSchema: jsonSchema<{ instruction: string }>({
                    type: "object",
                    properties: {
                        instruction: {
                            type: "string",
                            description:
                                "What to do, e.g. 'click the Sign in button', 'type %password% into the password field'.",
                        },
                    },
                    required: ["instruction"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.guard(() => this.exploreAct(input.instruction)),
            }),
            read_page: tool({
                description:
                    "Read the page's visible text, line by line (nothing is recorded). Use it to see what the page says — headings, notices, a list's entries — before deciding; observe only lists elements.",
                inputSchema: jsonSchema<Record<string, never>>({
                    type: "object",
                    properties: {},
                    additionalProperties: false,
                }),
                execute: async () =>
                    this.guard(async () => {
                        const page = await this.redactedSnapshot();
                        if (page === undefined) {
                            return { ok: false, error: "the page could not be read" };
                        }
                        const lines = page.lines.slice(0, READ_PAGE_LINE_LIMIT);
                        return {
                            url: page.url,
                            lines: lines.join("\n"),
                            ...(page.lines.length > lines.length
                                ? {
                                      cut: `The first ${lines.length} of ${page.lines.length} lines.`,
                                  }
                                : {}),
                            note: "Repeated lines and paragraphs longer than 200 characters are left out.",
                        };
                    }),
            }),
            observe: tool({
                description:
                    "List actionable elements matching a description (nothing is recorded). Its descriptions are the reading model's guesses: to know what the page says, use read_page.",
                inputSchema: jsonSchema<{ instruction: string }>({
                    type: "object",
                    properties: { instruction: { type: "string" } },
                    required: ["instruction"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => ({
                        url: await driver.url(),
                        candidates: (await driver.observe(this.withValues(input.instruction)))
                            .slice(0, 15)
                            .map((a) => a.description),
                    })),
            }),
            extract: tool({
                description:
                    "Read structured data from the page with a model (nothing is recorded); `schema` is a JSON Schema (a list: type array, or an object with one array property). Link fields (named url/link/href or with format uri) get the element's real URL. screenshot=true only when the content exists only as an image. The result shows the data and a suggested script line.",
                inputSchema: jsonSchema<{
                    instruction: string;
                    schema: Record<string, unknown>;
                    screenshot?: boolean;
                }>({
                    type: "object",
                    properties: {
                        instruction: { type: "string" },
                        schema: { type: "object" },
                        screenshot: { type: "boolean" },
                    },
                    required: ["instruction", "schema"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const schema = asObjectSchema(input.schema);
                        if (schema === undefined) {
                            return {
                                ok: false,
                                message: "schema must be a JSON Schema of type object or array",
                            };
                        }
                        if (
                            input.screenshot === true &&
                            readBrowserSettings(this.deps.ctx.config).models.vision === null
                        ) {
                            return {
                                ok: false,
                                message:
                                    "No vision model is configured (browser.models.vision in config.yml). Read without screenshot, or ask the user to configure a vision model.",
                            };
                        }
                        const raw = await driver.extract(
                            this.withValues(input.instruction),
                            schema,
                            input.screenshot === true ? { screenshot: true } : undefined,
                        );
                        const unresolved = unresolvedLinks(raw, markLinkFields(schema));
                        if (unresolved.length > 0) {
                            return {
                                ok: false,
                                message: `Links could not be resolved (${unresolved.slice(0, 3).join(", ")}). Ask for the link elements, e.g. "the link of each article's title".`,
                            };
                        }
                        const data =
                            schema !== input.schema &&
                            typeof raw === "object" &&
                            raw !== null &&
                            "items" in raw
                                ? (raw as { items: unknown }).items
                                : raw;
                        return {
                            data: clip(redactSecrets(JSON.stringify(data), this.secretValues())),
                            suggestedLine: `const data = extract(${this.scriptText(input.instruction)}, ${JSON.stringify(input.schema)}${input.screenshot === true ? ", { screenshot: true }" : ""});`,
                        };
                    }),
            }),
            answer_dialog: tool({
                description:
                    "Answer the native dialog the page shows and waits on (a confirm or a prompt). accept=true is OK, false is Cancel. Nothing is recorded.",
                inputSchema: jsonSchema<{ accept: boolean; promptText?: string }>({
                    type: "object",
                    properties: {
                        accept: { type: "boolean" },
                        promptText: { type: "string" },
                    },
                    required: ["accept"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        if (driver.openDialog() === undefined) {
                            return {
                                ok: false,
                                message:
                                    "No dialog is open (alerts and 'leave this page?' are confirmed automatically).",
                            };
                        }
                        const before = this.dialogBefore ?? snapshotFromText("", "");
                        this.dialogBefore = undefined;
                        await driver.answerDialog(
                            input.accept,
                            input.promptText === undefined
                                ? undefined
                                : this.withValues(input.promptText),
                        );
                        const observed = await this.observeChange(before, undefined, false);
                        return {
                            ...observed.report,
                            suggestedLine: `answer_dialog(${input.accept}${input.promptText === undefined ? "" : `, ${this.scriptText(input.promptText)}`});`,
                        };
                    }),
            }),
            wait: tool({
                description: "Wait a moment in the browser (nothing is recorded).",
                inputSchema: jsonSchema<{ ms: number }>({
                    type: "object",
                    properties: { ms: { type: "number", minimum: 100, maximum: 30000 } },
                    required: ["ms"],
                    additionalProperties: false,
                }),
                execute: async (input) => {
                    await new Promise((resolve) => setTimeout(resolve, input.ms));
                    return { ok: true };
                },
            }),
            request_user_intervention: tool({
                description:
                    "While exploring: ask the user to do something outside the browser or by hand (approve the login in an app, confirm a mail link) and wait until the page shows it is done — instead of polling with wait or read_page. The request appears in the chat. until is what the page shows once it is done: a text, a text that goes away (absent) or a URL part (* as wildcard). In the script, the same is request_user_intervention(notice, until).",
                inputSchema: jsonSchema<{
                    notice: string;
                    until: { text?: string; absent?: string; url?: string };
                    timeoutSeconds?: number;
                }>({
                    type: "object",
                    properties: {
                        notice: {
                            type: "string",
                            description: "What the user should do, in the user's language.",
                        },
                        until: {
                            type: "object",
                            properties: {
                                text: { type: "string" },
                                absent: { type: "string" },
                                url: { type: "string" },
                            },
                            additionalProperties: false,
                        },
                        timeoutSeconds: { type: "number", minimum: 10, maximum: 600 },
                    },
                    required: ["notice", "until"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.waitForUser(input),
            }),
            define_parameter: tool({
                description:
                    "Declare a value that differs per run; the script reads it as params.<name> (always a text; a number parameter as digits). Runs fill it from the caller's request: a model turns the request's plain words into this value, so describe the exact format and the default for runs whose caller says nothing (\"default: the newest\"). type: text (a value the script uses as it is — a date, a search term, a name), number (a count), choice (the script branches on it: options lists the values, the model maps the request onto one). Never one free text the script takes apart itself. currentValue is the value test runs and %name% in act use now. Calling it again with the same name updates it.",
                inputSchema: jsonSchema<{
                    name: string;
                    description: string;
                    example: string;
                    currentValue: string;
                    type?: "text" | "number" | "choice";
                    options?: string[];
                }>({
                    type: "object",
                    properties: {
                        name: { type: "string", description: "Identifier, e.g. month." },
                        description: { type: "string" },
                        example: { type: "string", description: "Format example, e.g. 2026-10." },
                        currentValue: { type: "string" },
                        type: { type: "string", enum: ["text", "number", "choice"] },
                        options: {
                            type: "array",
                            items: { type: "string" },
                            description:
                                'For choice: the values, e.g. ["unread", "newest", "all"].',
                        },
                    },
                    required: ["name", "description", "example", "currentValue"],
                    additionalProperties: false,
                }),
                execute: async (input) => {
                    if (!VARIABLE_NAME_PATTERN.test(input.name)) {
                        return {
                            ok: false,
                            message: "name must be an identifier (letters, digits, _)",
                        };
                    }
                    const type = input.type ?? "text";
                    const options = [...new Set((input.options ?? []).map((o) => o.trim()))].filter(
                        (o) => o !== "",
                    );
                    if (type === "choice" && options.length < 2) {
                        return { ok: false, message: "a choice needs at least two options" };
                    }
                    if (type !== "choice" && options.length > 0) {
                        return { ok: false, message: "options belong to type choice only" };
                    }
                    const parameter: AutomationParameter = {
                        name: input.name,
                        description: input.description,
                        example: input.example,
                        ...(type === "text" ? {} : { type }),
                        ...(type === "choice" ? { options } : {}),
                    };
                    const current = normalizeParameterValue(parameter, input.currentValue);
                    if ("problem" in current) {
                        return { ok: false, message: `currentValue: ${current.problem}` };
                    }
                    const index = this.parameters.findIndex((p) => p.name === input.name);
                    if (index >= 0) {
                        this.parameters[index] = parameter;
                    } else {
                        this.parameters.push(parameter);
                        this.announceVariable("parameter", input.name, input.description);
                    }
                    this.paramValues[input.name] = current.value;
                    this.emit();
                    const warnings = this.parameterWarnings();
                    return {
                        ok: true,
                        use: `params.${input.name}`,
                        ...(warnings.length > 0 ? { warnings } : {}),
                    };
                },
            }),
            remove_parameter: tool({
                description:
                    "Remove a parameter the script no longer reads (params.<name> must appear nowhere in the script). Runs then stop filling it.",
                inputSchema: jsonSchema<{ name: string }>({
                    type: "object",
                    properties: { name: { type: "string" } },
                    required: ["name"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.removeParameter(input.name),
            }),
            request_secret: tool({
                description:
                    'Ask the user for a login secret in a protected input of the UI. It goes to the secret store; you never see it. The script types it with fill(…, secret("<variable>")); act takes %variable%. kind totp = the authenticator seed (secret() then gives the current code).',
                inputSchema: jsonSchema<{
                    variable: string;
                    kind: AutomationSecret["kind"];
                    label: string;
                }>({
                    type: "object",
                    properties: {
                        variable: { type: "string", description: "Identifier, e.g. password." },
                        kind: { type: "string", enum: ["username", "password", "totp", "other"] },
                        label: { type: "string", description: "What to enter, shown to the user." },
                    },
                    required: ["variable", "kind", "label"],
                    additionalProperties: false,
                }),
                execute: async (input) => {
                    if (!VARIABLE_NAME_PATTERN.test(input.variable)) {
                        return { ok: false, message: "variable must be an identifier" };
                    }
                    const use = `secret(${JSON.stringify(input.variable)})`;
                    if (
                        this.secrets.some((s) => s.variable === input.variable) &&
                        (input.variable in this.secretTexts || input.variable in this.totp)
                    ) {
                        return { ok: true, use, note: "already stored" };
                    }
                    const value = await this.askUser({
                        requestId: randomBytes(6).toString("hex"),
                        kind: "secret",
                        variable: input.variable,
                        label: input.label,
                        secretKind: input.kind,
                    });
                    if (value === null) {
                        return { ok: false, message: "the user cancelled" };
                    }
                    return { ok: true, use };
                },
            }),
            write_script: tool({
                description:
                    "Replace the whole script. It is checked at once; problems are reported with their line (the script is kept anyway, so you can fix it with edit_script).",
                inputSchema: jsonSchema<{ script: string }>({
                    type: "object",
                    properties: { script: { type: "string" } },
                    required: ["script"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.changeScript(input.script),
            }),
            edit_script: tool({
                description:
                    "Change the script: replace `old` (must occur exactly once; include enough of the surrounding lines) by `new`. Checked at once like write_script.",
                inputSchema: jsonSchema<{ old: string; new: string }>({
                    type: "object",
                    properties: { old: { type: "string" }, new: { type: "string" } },
                    required: ["old", "new"],
                    additionalProperties: false,
                }),
                execute: async (input) => {
                    const count = this.script.split(input.old).length - 1;
                    if (input.old.length === 0 || count !== 1) {
                        return {
                            ok: false,
                            message:
                                count === 0
                                    ? "`old` does not occur in the script (it is in the system prompt, without line numbers)."
                                    : `\`old\` occurs ${count} times; include more of the surrounding lines.`,
                        };
                    }
                    return this.changeScript(this.script.replace(input.old, () => input.new));
                },
            }),
            run_script: tool({
                description:
                    "Run the script. Without snippet: the whole script like a later run, from the start page in the browser state `start` (restarted | as-is | fresh). With start=here and a snippet: only those lines, on the current page (to try a part; may use params and secrets). The report lists every call with its line, result and URL change, elements found and healed, warnings and, on failure, the line and reason; the browser stays where it stopped. Ask the user first when the script changes something on the site (books, sends, deletes).",
                inputSchema: jsonSchema<RunScriptInput>({
                    type: "object",
                    properties: {
                        start: {
                            type: "string",
                            enum: ["restarted", "as-is", "fresh", "here"],
                            description:
                                "restarted = like the next run: session cookies gone, the kept profile's persistent cookies and site data stay. as-is = cookies and site data as they are (e.g. still logged in), then the start page. fresh = no cookies or site data, like the very first run. here = no reset and no start page (only with snippet).",
                        },
                        snippet: {
                            type: "string",
                            description:
                                "Lines to run instead of the script (only with start=here).",
                        },
                        params: {
                            type: "object",
                            additionalProperties: { type: "string" },
                            description:
                                "Parameter values for this run, by name (default: the current values).",
                        },
                    },
                    required: ["start"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.guard(() => this.runScriptTool(input)),
            }),
            save_thumbnail_screenshot: tool({
                description:
                    "Save what the browser shows right now as the automation's preview image (the tile in the automation list). Call it once the start page looks clean, e.g. right after closing a cookie banner.",
                inputSchema: jsonSchema<Record<string, never>>({
                    type: "object",
                    properties: {},
                    additionalProperties: false,
                }),
                execute: async () =>
                    this.guard(async () => {
                        const frame = this.screencaster?.latestFrame;
                        if (!frame) {
                            return { ok: false, error: "the live view has no frame yet" };
                        }
                        this.thumbnail = await thumbnailDataUrl(frame);
                        this.hasTakenThumbnail = true;
                        return { ok: true, note: "Preview image saved." };
                    }),
            }),
            finish: tool({
                description:
                    "The goal is reached and a full run_script passed after the last change: show the result to the user for review and saving.",
                inputSchema: jsonSchema<{ description: string }>({
                    type: "object",
                    properties: {
                        description: { type: "string", description: DESCRIPTION_GUIDE },
                    },
                    required: ["description"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.guard(async () => this.finish(input.description)),
            }),
        };
    }

    /**
     * The `act` tool: observe the action first and replay what was observed
     * (Stagehand's observe-then-act), else act from the instruction; report
     * the change and a script line for it.
     *
     * @param instruction The pilot's instruction (with %variables%).
     * @returns Tool result.
     */
    private async exploreAct(instruction: string): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const variables = this.currentVariables();
        const secrets = this.secretValues();
        const visible = withVisibleValues(instruction, variables, Object.keys(this.secretTexts));
        const downloadsBefore = driver.completedDownloads().length;
        const before = await snapshotPage(driver).catch(() => snapshotFromText("", ""));
        let performed: Action | undefined;
        const planned = (await driver.observe(visible, variables).catch(() => []))[0];
        const isUsable =
            planned?.method !== undefined &&
            !(planned.arguments ?? []).some((argument) => hasSecret(argument, secrets));
        if (planned !== undefined && isUsable) {
            try {
                await driver.replay(planned, variables);
                performed = planned;
            } catch (error) {
                this.deps.ctx.logger.info(
                    `browser recording ${this.recordingId}: the observed action for "${instruction}" failed (${errorText(error)}), acting from the instruction instead`,
                );
            }
        }
        if (performed === undefined) {
            const result = await driver.act(visible, variables);
            if (!result.success || result.performed.length === 0) {
                return { ok: false, message: result.message };
            }
            performed = result.performed[0];
        }
        const observed = await this.observeChange(before, downloadsBefore, true);
        const description = redactSecrets(performed?.description ?? instruction, secrets);
        return {
            performed: description,
            ...observed.report,
            ...(performed === undefined
                ? {}
                : {
                      suggestedLine: this.suggestedLine(performed, observed.expect),
                  }),
        };
    }

    /**
     * What an action changed: the page diff (secrets redacted), downloads,
     * a dialog it opened, and the check a script line could use.
     *
     * @param before Page before the action.
     * @param downloadsBefore Completed downloads before (undefined: not a click).
     * @param isClick Whether a click may have started a slow download.
     * @returns Report fields for the pilot and the proposed `expect`.
     */
    private async observeChange(
        before: PageSnapshot,
        downloadsBefore: number | undefined,
        isClick: boolean,
    ): Promise<{ report: Record<string, unknown>; expect: ScriptExpect | undefined }> {
        const driver = this.driver as StagehandDriver;
        const secrets = this.secretValues();
        const dialog = driver.openDialog();
        if (dialog !== undefined) {
            this.dialogBefore = redactSnapshot(before, secrets);
            const message = redactSecrets(dialog.message, secrets);
            return {
                report: { dialog: { type: dialog.type, message }, dialogNote: DIALOG_NOTE },
                expect: { dialog: dialogCheckText(message) },
            };
        }
        const after = redactSnapshot(await waitForStablePage(driver), secrets);
        const beforeRedacted = redactSnapshot(before, secrets);
        const change = diffSnapshots(beforeRedacted, after);
        const looksUnchanged =
            change.urlBefore === change.urlAfter &&
            change.appeared.length === 0 &&
            change.disappeared.length === 0;
        if (downloadsBefore !== undefined) {
            await driver.settleDownloads(looksUnchanged && isClick ? DOWNLOAD_BEGIN_GRACE_MS : 0);
        }
        const hasDownloaded =
            downloadsBefore !== undefined && driver.completedDownloads().length > downloadsBefore;
        const proposed = hasDownloaded
            ? undefined
            : proposeExpectation(change, beforeRedacted, after);
        const expect = hasDownloaded ? { downloads: 1 } : toScriptExpect(proposed);
        return {
            report: {
                change: summarizeChange(change),
                ...(hasDownloaded ? { downloaded: true } : {}),
                ...(looksUnchanged && !hasDownloaded
                    ? {
                          warning:
                              "The page did not visibly change (typing and choosing only change field values, which is fine).",
                      }
                    : {}),
            },
            expect,
        };
    }

    /**
     * A script line for a performed action: the method on the element's
     * description, values as parameters or secrets, the proposed check.
     *
     * @param action The performed action.
     * @param expect Proposed check.
     * @returns Script line.
     */
    private suggestedLine(action: Action, expect: ScriptExpect | undefined): string {
        const target = this.scriptText(action.description);
        const argument = action.arguments?.[0];
        const value = argument === undefined ? undefined : this.valueText(String(argument));
        const options = optionsText({ expect });
        switch (action.method) {
            case "fill":
            case "type":
                return `fill(${target}, ${value ?? '""'}${options});`;
            case "selectOptionFromDropdown":
                return `select(${target}, ${value ?? '""'}${options});`;
            case "press":
                return `press(${target}, ${value ?? '"Enter"'}${options});`;
            default:
                return `click(${target}${options});`;
        }
    }

    /**
     * A text as a script expression: values of parameters become
     * `${params.name}` in a template, otherwise a string literal.
     *
     * @param text Text with real values (or %name% for parameters).
     * @returns Script expression.
     */
    private scriptText(text: string): string {
        let template = text.replace(/[`\\]/g, "\\$&").replace(/\$\{/g, "\\${");
        let hasParameter = false;
        for (const parameter of this.parameters) {
            const placeholder = `%${parameter.name}%`;
            if (template.includes(placeholder)) {
                template = template.split(placeholder).join(`\${params.${parameter.name}}`);
                hasParameter = true;
            }
            const value = this.paramValues[parameter.name];
            if (value !== undefined && value.length >= 2 && template.includes(value)) {
                template = template.split(value).join(`\${params.${parameter.name}}`);
                hasParameter = true;
            }
        }
        return hasParameter ? `\`${template}\`` : JSON.stringify(text);
    }

    /**
     * A typed value as a script expression: `secret("name")` for a secret,
     * else like {@link scriptText}.
     *
     * @param argument The action's argument (%name% for variables).
     * @returns Script expression.
     */
    private valueText(argument: string): string {
        const match = /^%([A-Za-z][A-Za-z0-9_]*)%$/.exec(argument.trim());
        const name = match?.[1];
        if (name !== undefined && this.secrets.some((secret) => secret.variable === name)) {
            return `secret(${JSON.stringify(name)})`;
        }
        return this.scriptText(argument);
    }

    /**
     * Set the script, check it and tell the user.
     *
     * @param script New script.
     * @returns Tool result: the problems, or ok with its branches.
     */
    private changeScript(script: string): Record<string, unknown> {
        this.script = script;
        this.scriptVersion += 1;
        this.coverage.clear();
        this.hasRemindedCoverage = false;
        this.messages.push({
            role: "system",
            text: `Script ${this.scriptVersion === 1 ? "written" : "changed"} (${script.split("\n").length} lines).`,
            at: new Date().toISOString(),
            scriptChanged: true,
        });
        this.emit();
        const checked = this.checkedScript();
        if ("problems" in checked) {
            return { ok: false, problems: checked.problems };
        }
        const warnings = parameterWarnings(checked, this.parameters);
        return {
            ok: true,
            lines: script.split("\n").length,
            ...(warnings.length > 0 ? { warnings } : {}),
            note:
                warnings.length > 0
                    ? "Checked, with warnings: fix them before testing."
                    : "Checked. Test it with run_script.",
        };
    }

    /**
     * Warnings about how the current script uses the parameters.
     *
     * @returns Warning lines (none when the script does not parse).
     */
    private parameterWarnings(): string[] {
        const checked = this.checkedScript();
        return "problems" in checked ? [] : parameterWarnings(checked, this.parameters);
    }

    /**
     * The script, parsed and checked against the current parameters.
     *
     * @param source Script text (default: the recording's script).
     * @returns The checked script, or its problems.
     */
    private checkedScript(source = this.script): CheckedScript | { problems: string[] } {
        try {
            return checkScript(
                source,
                LANGUAGE_API,
                this.parameters.map((parameter) => parameter.name),
            );
        } catch (error) {
            if (error instanceof ScriptSyntaxError) {
                return {
                    problems: error.issues.map(
                        (issue) => `line ${issue.line}:${issue.column}: ${issue.message}`,
                    ),
                };
            }
            throw error;
        }
    }

    /**
     * The `run_script` tool: the whole script like a later run, or a
     * snippet on the current page; reports every call.
     *
     * @param input Tool input.
     * @returns Report for the pilot.
     */
    private async runScriptTool(input: RunScriptInput): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const isSnippet = input.snippet !== undefined;
        if (isSnippet !== (input.start === "here")) {
            return {
                ok: false,
                message:
                    "A snippet runs with start=here, the whole script with restarted / as-is / fresh.",
            };
        }
        const checked = this.checkedScript(input.snippet ?? this.script);
        if ("problems" in checked) {
            return { ok: false, problems: checked.problems };
        }
        if (!isSnippet && this.script.trim().length === 0) {
            return { ok: false, message: "There is no script yet: write it with write_script." };
        }
        const params: Record<string, string> = {};
        for (const parameter of this.parameters) {
            const value = input.params?.[parameter.name] ?? this.paramValues[parameter.name];
            if (value === undefined) {
                return {
                    ok: false,
                    message: `No value for params.${parameter.name}: pass it in params.`,
                };
            }
            const normalized = normalizeParameterValue(parameter, value);
            if ("problem" in normalized) {
                return { ok: false, message: normalized.problem };
            }
            params[parameter.name] = normalized.value;
        }
        const unknown = Object.keys(input.params ?? {}).filter(
            (name) => !this.parameters.some((parameter) => parameter.name === name),
        );
        if (unknown.length > 0) {
            return { ok: false, message: `Not parameters: ${unknown.join(", ")}.` };
        }
        const label = RUN_STARTS[input.start];
        if (!isSnippet) {
            if (input.start === "restarted" || input.start === "fresh") {
                this.setActivity(`Test run: resetting the browser (${label})…`, true);
                await this.refreshHosts();
                const origins = [
                    ...new Set([
                        new URL(this.start.startUrl).origin,
                        ...this.hosts.map((host) => `https://${host}`),
                    ]),
                ];
                await driver.resetBrowserState(input.start, origins);
            }
            this.setActivity(`Test run: opening ${this.start.startUrl}…`, true);
            try {
                await driver.goto(this.start.startUrl);
            } catch (error) {
                return {
                    ok: false,
                    failure: `the start page did not open: ${clip(errorText(error), 300)}`,
                    note: "Nothing ran. If the site itself is broken or slow, tell the user — do not change the script for it.",
                };
            }
            this.messages.push({
                role: "system",
                text: `Test run started (${label}).`,
                at: new Date().toISOString(),
                testRun: "started",
            });
            this.emit();
        }
        const version = this.scriptVersion;
        const secrets = this.secretValues();
        const report: string[] = [];
        const approved: number[] = [];
        let currentLine = 0;
        const downloadsBefore = driver.completedDownloads().length;
        const outcome = await runScript({
            driver,
            script: checked,
            elements: Object.fromEntries(this.elements),
            params,
            secrets: { ...this.secretTexts },
            totp: this.totp,
            ...(this.picker ? { pick: this.picker } : {}),
            hooks: {
                approve: async () => {
                    approved.push(currentLine);
                    return { allowed: true };
                },
                userCode: async (codeLabel) => {
                    const value = await this.askUser({
                        requestId: randomBytes(6).toString("hex"),
                        kind: "code",
                        variable: "code",
                        label: codeLabel,
                    });
                    if (value === null) {
                        throw new Error("the code was not entered");
                    }
                    return value;
                },
                intervene: (notice, signal) => {
                    const index = this.showIntervention(notice);
                    return new Promise((resolve) =>
                        signal.addEventListener(
                            "abort",
                            () => {
                                this.settleIntervention(index, "done");
                                resolve({ allowed: true });
                            },
                            { once: true },
                        ),
                    );
                },
                onEvent: (event) => {
                    if (event.type === "call") {
                        currentLine = event.line;
                        this.setActivity(`Test run, line ${event.line}: ${clip(event.call, 160)}…`);
                    }
                    const line = describeScriptEvent(event);
                    if (line !== undefined) {
                        report.push(clip(redactSecrets(line, secrets), 400));
                    }
                },
            },
            signal: AbortSignal.any([
                this.lifetime.signal,
                ...(this.turnAbort ? [this.turnAbort.signal] : []),
                AbortSignal.timeout(TEST_RUN_TIMEOUT_MS),
            ]),
            isRecording: true,
            onBranch: (branchId) => {
                if (!isSnippet) {
                    this.coverage.add(branchId);
                }
            },
        });
        if (outcome.ok) {
            for (const [key, element] of outcome.elements) {
                this.elements.set(key, element);
            }
        }
        const downloads = outcome.downloads.slice(downloadsBefore);
        if (!isSnippet && version === this.scriptVersion) {
            this.lastFullRun = outcome.ok
                ? {
                      version,
                      result: outcome.result ?? "",
                      files: downloads.map(toRecordingFile),
                  }
                : undefined;
        }
        const failure = outcome.failure;
        if (!isSnippet) {
            this.messages.push({
                role: "system",
                text: failure
                    ? `Test run failed at line ${failure.line}: ${clip(failure.reason, 300)}`
                    : `Test run passed.${outcome.result ? ` Result: ${clip(outcome.result, 300)}` : ""}`,
                at: new Date().toISOString(),
                testRun: failure ? "failed" : "passed",
            });
            this.emit();
        }
        const uncovered = isSnippet ? [] : this.uncoveredBranches(checked);
        return {
            ok: outcome.ok,
            ...(isSnippet ? { snippet: true } : { start: input.start }),
            report:
                report.length > MAX_REPORT_LINES
                    ? [
                          ...report.slice(0, MAX_REPORT_LINES),
                          `… ${report.length - MAX_REPORT_LINES} more lines`,
                      ]
                    : report,
            ...(outcome.result !== undefined ? { result: outcome.result } : {}),
            ...(failure ? { failure } : {}),
            ...(outcome.healed.length > 0
                ? { healed: outcome.healed, healedNote: "the cache keeps the new elements" }
                : {}),
            ...(approved.length > 0
                ? {
                      approvalLines: approved,
                      approvalNote:
                          "actions marked approval were let through without asking in this test; real runs ask the user",
                  }
                : {}),
            ...(downloads.length > 0
                ? { downloads: downloads.map((download) => download.suggestedFilename) }
                : {}),
            ...(!outcome.ok && !isSnippet
                ? {}
                : uncovered.length > 0
                  ? {
                        untested: uncovered.map((branch) => `line ${branch.line} (${branch.kind})`),
                        untestedNote:
                            "No run since the last change entered these blocks. Test them when a start state reaches them (e.g. the logged-in case with start=as-is).",
                    }
                  : {}),
            url: await driver.url(),
            note: outcome.ok
                ? isSnippet
                    ? "The snippet ran. The browser stays here."
                    : "Tell the user the result in a few lines. Suggest a test with another start state when a block is still untested; otherwise suggest finish."
                : "The browser stays where the run stopped. Look at the page (read_page), fix the script with edit_script and test again. If the cause is unclear, tell the user what you see and ask.",
        };
    }

    /**
     * Blocks of a script no full run entered since its last change.
     *
     * @param checked The checked script.
     * @returns Those blocks.
     */
    private uncoveredBranches(checked: CheckedScript): ScriptBranch[] {
        return checked.branches.filter(
            (branch) => branch.hasBrowserCall && !this.coverage.has(branch.id),
        );
    }

    /**
     * Fixed targets of a script that have no element yet: no passing run
     * reached them. A later run searches them when it gets there.
     *
     * @param checked The checked script.
     * @returns Those targets.
     */
    private targetsWithoutElement(checked: CheckedScript): FixedTarget[] {
        return checked.fixedTargets.filter(
            (target) => !this.elements.has(`${target.method}:${target.target}`),
        );
    }

    /**
     * The `finish` tool: the script parses, passed a full run after its last
     * change, every fixed target has an element; untested blocks are
     * pointed out once.
     *
     * @param description The automation's description.
     * @returns Tool result.
     */
    private async finish(description: string): Promise<Record<string, unknown>> {
        const checked = this.checkedScript();
        if ("problems" in checked) {
            return { ok: false, problems: checked.problems };
        }
        if (this.script.trim().length === 0) {
            return { ok: false, message: "There is no script yet." };
        }
        const lastRun = this.lastFullRun;
        if (lastRun === undefined || lastRun.version !== this.scriptVersion) {
            return {
                ok: false,
                message:
                    "No full run passed since the last change of the script: run it with run_script (start=restarted or fresh) first.",
            };
        }
        const unused = this.unusedParameters(checked);
        if (unused.length > 0) {
            return {
                ok: false,
                message: `The script never reads ${unused.map((name) => `params.${name}`).join(", ")}: remove ${unused.length === 1 ? "it" : "them"} with remove_parameter (runs would otherwise have to fill ${unused.length === 1 ? "it" : "them"} from every request), or use ${unused.length === 1 ? "it" : "them"} in the script if that was the intent. Then call finish again.`,
            };
        }
        const uncovered = this.uncoveredBranches(checked);
        const missing = this.targetsWithoutElement(checked);
        if ((uncovered.length > 0 || missing.length > 0) && !this.hasRemindedCoverage) {
            this.hasRemindedCoverage = true;
            return {
                ok: false,
                message: [
                    "Not reached by any run since the last change of the script:",
                    ...(uncovered.length > 0
                        ? [
                              `- blocks: ${uncovered.map((branch) => `line ${branch.line} (${branch.kind})`).join(", ")}`,
                          ]
                        : []),
                    ...(missing.length > 0
                        ? [
                              `- fixed targets without a stored element (a later run searches them when it gets there): ${missing.map((target) => `line ${target.line} ${target.method}("${target.target}")`).join(", ")}`,
                          ]
                        : []),
                    "Test what a start state or other params can reach: start=fresh runs like a first login on a new device, and a test run asks the user in the chat for app approvals and codes, so a login with an app approval or an SMS code is testable (ask the user first to have the app ready). Only what no start state produces may stay untested: tell the user which lines and why, then call finish again — it will pass. Do not change the script just to get past this note.",
                ].join("\n"),
            };
        }
        const base = this.start.base;
        if (
            this.isEditing &&
            base !== undefined &&
            description.trim() === base.description.trim() &&
            !this.hasRemindedDescription
        ) {
            this.hasRemindedDescription = true;
            return {
                ok: false,
                message: `You passed the saved description unchanged: "${base.description}". Check it against what the script does now (parameters, selection, result, site; a copy still carries its original's description). If it no longer fits, call finish with an updated one; if it does, call finish again with it.`,
            };
        }
        this.result = {
            description,
            summary: lastRun.result || "Done",
            ...(lastRun.files.length > 0 ? { files: lastRun.files } : {}),
        };
        this.status = "review";
        this.messages.push({
            role: "assistant",
            text: "Goal reached — please check the result. Save it with the Save button above, or keep giving instructions if something is not right.",
            at: new Date().toISOString(),
            result: this.result,
        });
        await this.refreshHosts();
        this.emit();
        return { ok: true, note: "The user now reviews the result and the domains and saves." };
    }

    /**
     * System prompt of the recording pilot.
     *
     * @returns Prompt.
     */
    private systemPrompt(): string {
        const checked = this.script.trim().length === 0 ? undefined : this.checkedScript();
        const status: string[] = [];
        if (checked === undefined) {
            status.push("No script yet.");
        } else if ("problems" in checked) {
            status.push(
                `Problems:\n${checked.problems.map((problem) => `- ${problem}`).join("\n")}`,
            );
        } else {
            status.push(
                this.lastFullRun?.version === this.scriptVersion
                    ? "A full run passed after the last change."
                    : "No full run passed since the last change.",
            );
            const uncovered = this.uncoveredBranches(checked);
            if (uncovered.length > 0) {
                status.push(
                    `Blocks with browser calls no full run entered since the last change: ${uncovered.map((branch) => `line ${branch.line} (${branch.kind})`).join(", ")}.`,
                );
            }
            const missing = this.targetsWithoutElement(checked);
            if (missing.length > 0) {
                status.push(
                    `Fixed targets no run reached yet (searched by the first run that gets there): ${missing.map((target) => `line ${target.line}`).join(", ")}.`,
                );
            }
        }
        return this.prompts.render("recorder", {
            AUTOMATION_ID: this.start.automationId,
            START_URL: this.start.startUrl,
            LANGUAGE: languageReference(),
            MAX_EXPLORING_CALLS: String(MAX_EXPLORING_CALLS),
            MODE_NOTE: this.modeNote(),
            CURRENT_TIME: currentTimeNote(userTimezone(this.deps.ctx.config)),
            PARAMETERS:
                this.parameters.length === 0
                    ? "none"
                    : this.parameters
                          .map(
                              (parameter) =>
                                  `\n- params.${parameter.name} (${parameter.type === "choice" ? `choice: ${(parameter.options ?? []).map((option) => JSON.stringify(option)).join(" | ")}` : (parameter.type ?? "text")}): ${parameter.description} (example ${parameter.example ?? "-"}; now ${JSON.stringify(this.paramValues[parameter.name] ?? null)})`,
                          )
                          .join(""),
            SECRETS:
                this.secrets.length === 0
                    ? "none"
                    : this.secrets
                          .map(
                              (secret) =>
                                  `secret("${secret.variable}") (${secret.kind}${secret.variable in this.secretTexts || secret.variable in this.totp ? "" : ", no value yet"})`,
                          )
                          .join(", "),
            DOWNLOADS: this.downloadList(),
            SCRIPT:
                this.script.length === 0
                    ? "(empty)"
                    : this.script
                          .split("\n")
                          .map((line, index) => `${String(index + 1).padStart(3)}  ${line}`)
                          .join("\n"),
            SCRIPT_STATUS: status.join("\n"),
        });
    }

    /**
     * The note for editing or importing.
     *
     * @returns Markdown, or "" for a new automation.
     */
    private modeNote(): string {
        const base = this.start.base;
        if (base === undefined || this.isRenewing) {
            return "";
        }
        if (this.isImporting) {
            const gate = accessGateLine(base);
            return `\n${this.prompts.render("recorder-importing", {
                AUTOMATION_ID: base.id,
                GATE_NOTE:
                    gate === undefined
                        ? "If a site needs a login by hand that the script does not cover, the user can take control of the browser only before their first instruction; nothing of that is recorded."
                        : `The script relies on access unlocked by hand (gate: true in line ${gate}). If the user has not logged in by hand yet, ask them to click “Take control of the browser”, log in or solve the captcha and stop direct control. Then test with run_script start=as-is.`,
            })}\n`;
        }
        return `\n${this.prompts.render("recorder-editing", {
            AUTOMATION_ID: base.id,
            VERSION: String(base.version),
            DESCRIPTION: base.description,
        })}\n`;
    }

    /**
     * Downloads of this recording for the pilot's context.
     *
     * @returns One line per file, or "none".
     */
    private downloadList(): string {
        const downloads = this.driver?.completedDownloads() ?? [];
        if (downloads.length === 0) {
            return "none";
        }
        return downloads
            .map((d, index) => `\n${index + 1}. ${d.suggestedFilename} (${d.bytes} bytes)`)
            .join("");
    }

    /**
     * Parameter values written into a text a model reads (act, observe,
     * extract): `%name%` → the current value; secrets stay `%name%`.
     *
     * @param text Text with `%variables%`.
     * @returns The text with values.
     */
    private withValues(text: string): string {
        return substituteVariables(
            text,
            withoutSecrets(this.currentVariables(), Object.keys(this.secretTexts)),
        );
    }

    /** Variables for Stagehand calls: parameters, secrets, fresh TOTP codes. */
    private currentVariables(): RunVariables {
        const variables: RunVariables = {};
        for (const parameter of this.parameters) {
            const value = this.paramValues[parameter.name];
            if (value !== undefined) {
                variables[parameter.name] = { value, description: parameter.description };
            }
        }
        for (const secret of this.secrets) {
            const value = this.secretTexts[secret.variable];
            if (value !== undefined) {
                variables[secret.variable] = {
                    value,
                    description: secret.description ?? secret.kind,
                };
            }
        }
        for (const [name, params] of Object.entries(this.totp)) {
            variables[name] = { value: totpCode(params), description: "current one-time code" };
        }
        return variables;
    }

    /**
     * Values of the secrets entered in this recording, with their variables.
     *
     * @returns Secret values (never shown to the pilot).
     */
    private secretValues(): SecretValue[] {
        return Object.entries(this.secretTexts).map(([variable, value]) => ({ variable, value }));
    }

    /**
     * The current page with secret values redacted.
     *
     * @returns Snapshot, or undefined when the page cannot be read right now.
     */
    private async redactedSnapshot(): Promise<PageSnapshot | undefined> {
        if (this.driver === undefined) {
            return undefined;
        }
        const page = await snapshotPage(this.driver).catch(() => undefined);
        return page === undefined ? undefined : redactSnapshot(page, this.secretValues());
    }

    /**
     * Folder the recording browser downloads into (files named by download id).
     *
     * @returns Absolute path.
     */
    private downloadsDir(): string {
        return path.join(
            this.deps.store.runsDir(this.start.automationId),
            this.recordingId,
            "downloads",
        );
    }

    /**
     * Tell the user about a finished download at once, whatever caused it.
     *
     * @param download The download.
     */
    private announceDownload(download: CompletedDownload): void {
        this.messages.push({
            role: "system",
            text: "Downloaded a file:",
            at: new Date().toISOString(),
            files: [toRecordingFile(download)],
        });
        this.emit();
    }

    /**
     * Downloads the pilot has not been told about yet (expected or not),
     * marked as told.
     *
     * @returns File names and sizes, or undefined when there are none.
     */
    private takeUnreportedDownloads(): { name: string; bytes: number }[] | undefined {
        const downloads = this.driver?.completedDownloads() ?? [];
        const fresh = downloads.slice(this.reportedDownloads);
        this.reportedDownloads = downloads.length;
        return fresh.length > 0
            ? fresh.map((d) => ({ name: d.suggestedFilename, bytes: d.bytes }))
            : undefined;
    }

    /**
     * A file the recording browser downloaded, for the download route.
     *
     * @param fileId Download id.
     * @returns Path on disk and file name, or undefined for an unknown id.
     */
    downloadedFile(fileId: string): { readonly file: string; readonly name: string } | undefined {
        const download = this.driver
            ?.completedDownloads()
            .find((candidate) => candidate.guid === fileId);
        if (download === undefined) {
            return undefined;
        }
        return {
            file: path.join(this.downloadsDir(), download.guid),
            name: download.suggestedFilename,
        };
    }

    /**
     * Wait for a secret / code from the UI. Requests queue up behind the
     * one on screen instead of replacing it.
     *
     * @param request What to ask.
     * @returns The value, or null when cancelled / closed.
     */
    private askUser(request: PendingInput): Promise<string | null> {
        const answer = this.inputQueue.then(() => this.showInput(request));
        this.inputQueue = answer.catch(() => undefined);
        return answer;
    }

    /**
     * Show one request and wait for its answer.
     *
     * @param request What to ask.
     * @returns The value, or null when cancelled / closed.
     */
    private showInput(request: PendingInput): Promise<string | null> {
        if (this.isClosing) {
            return Promise.resolve(null);
        }
        this.pendingInput = request;
        this.status = "waiting-input";
        this.activity = undefined;
        this.emit();
        return new Promise((resolve) => {
            this.resolveInput = resolve;
        });
    }

    /**
     * Run a tool body; errors become a result the model can react to.
     *
     * @param body Tool body.
     * @returns Result or error object.
     */
    private async guard<T extends object>(
        body: () => Promise<T>,
    ): Promise<T | { ok: false; error: string }> {
        try {
            const result = await body();
            this.touch();
            return result;
        } catch (error) {
            if (error instanceof DialogOpenError) {
                return { ok: false, error: `${error.message}. ${DIALOG_NOTE}` };
            }
            return { ok: false, error: clip(errorText(error), 600) };
        } finally {
            this.emit();
        }
    }

    /**
     * Wait for a tool's work, but give up as soon as the user stops the
     * turn: a browser call can hang (a frozen tab), and the stop button must
     * end the turn anyway. The work goes on in the background and its late
     * result or error is dropped.
     *
     * @param work The running work.
     * @returns Its result.
     * @throws When the turn was stopped first, or the work's own error.
     */
    private async untilStopped<T>(work: Promise<T>): Promise<T> {
        const signal = this.turnAbort?.signal;
        if (signal === undefined) {
            return work;
        }
        let onAbort: (() => void) | undefined;
        const stopped = new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(new Error("stopped by the user"));
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
            }
        });
        try {
            return await Promise.race([work, stopped]);
        } finally {
            if (onAbort !== undefined) {
                signal.removeEventListener("abort", onAbort);
            }
            work.catch(() => undefined);
            stopped.catch(() => undefined);
        }
    }

    /**
     * Keep the live view's current frame of the start page as the
     * automation's preview — once, before the pilot's first action. A
     * failure only costs the preview (the list shows a placeholder), so it
     * is logged, not raised.
     */
    private async takeThumbnail(): Promise<void> {
        if (this.hasTakenThumbnail) {
            return;
        }
        this.hasTakenThumbnail = true;
        const frame = this.screencaster?.latestFrame;
        if (!frame) {
            this.deps.ctx.logger.warn(
                `browser recording ${this.recordingId}: no live view frame yet, automation "${this.start.automationId}" gets no preview image`,
            );
            return;
        }
        try {
            this.thumbnail = await thumbnailDataUrl(frame);
        } catch (error) {
            this.deps.ctx.logger.warn(
                `browser recording ${this.recordingId}: preview image of automation "${this.start.automationId}" failed: ${errorText(error)}`,
            );
        }
    }

    /** Re-read the egress log; hosts seen for the first time get a chat note. */
    private async refreshHosts(): Promise<void> {
        if (!this.session) {
            return;
        }
        const hosts = visitedHosts(await this.session.egressLog().catch(() => []));
        const known = new Set(this.hosts);
        const added = hosts.filter((host) => !known.has(host));
        this.hosts = hosts;
        if (added.length > 0) {
            this.messages.push({
                role: "system",
                text: `Visited: ${added.join(", ")}`,
                at: new Date().toISOString(),
                addedDomains: added,
            });
        }
    }

    /**
     * Chat note that a placeholder or secret was added.
     *
     * @param kind Placeholder (`parameter`) or secret.
     * @param name Variable name (used as `%name%`).
     * @param description What it holds.
     */
    private announceVariable(
        kind: "parameter" | "secret",
        name: string,
        description: string,
    ): void {
        this.messages.push({
            role: "system",
            text: `${kind === "parameter" ? "Placeholder" : "Secret"} added: %${name}%`,
            at: new Date().toISOString(),
            addedVariable: { kind, name, description },
        });
    }

    /**
     * The `remove_parameter` tool: drop a parameter the script does not read.
     *
     * @param name Parameter name.
     * @returns Tool result.
     */
    private removeParameter(name: string): Record<string, unknown> {
        const index = this.parameters.findIndex((parameter) => parameter.name === name);
        if (index < 0) {
            return {
                ok: false,
                message: `There is no parameter ${name} (parameters: ${this.parameters.map((p) => p.name).join(", ") || "none"}).`,
            };
        }
        // A script that does not parse right now is searched as text.
        const checked = this.checkedScript();
        const isRead =
            "problems" in checked
                ? new RegExp(`\\bparams\\.${name}\\b`).test(this.script)
                : usedParameters(checked).has(name);
        if (isRead) {
            return {
                ok: false,
                message: `The script still reads params.${name}: change the script first.`,
            };
        }
        this.parameters.splice(index, 1);
        delete this.paramValues[name];
        this.messages.push({
            role: "system",
            text: `Placeholder removed: %${name}%`,
            at: new Date().toISOString(),
        });
        this.emit();
        return { ok: true, removed: name };
    }

    /**
     * Parameters the script does not read.
     *
     * @param checked The checked script.
     * @returns Their names.
     */
    private unusedParameters(checked: CheckedScript): string[] {
        const used = usedParameters(checked);
        return this.parameters.map((parameter) => parameter.name).filter((name) => !used.has(name));
    }

    /**
     * Keep what the pilot says between tool calls in the chat, as a remark.
     *
     * @param text Text of the step not shown yet.
     * @returns The text taken (to mark as shown), also when it was blank.
     */
    private showRemark(text: string): string {
        const said = withoutToolMarkup(text).trim();
        if (said.length > 0) {
            this.messages.push({
                role: "assistant",
                text: said,
                at: new Date().toISOString(),
                interim: true,
            });
            this.emit();
        }
        return text;
    }

    /**
     * The exploring `request_user_intervention` tool: show the request and
     * poll the page until `until` holds, the time is up or the turn stops.
     *
     * @param input Notice, condition, timeout.
     * @returns Tool result.
     */
    private async waitForUser(input: {
        readonly notice: string;
        readonly until: { text?: string; absent?: string; url?: string };
        readonly timeoutSeconds?: number;
    }): Promise<Record<string, unknown>> {
        const driver = this.driver;
        if (driver === undefined) {
            return { ok: false, message: "The browser is not ready." };
        }
        const until = {
            ...(input.until.text === undefined ? {} : { visibleText: input.until.text }),
            ...(input.until.absent === undefined ? {} : { absentText: input.until.absent }),
            ...(input.until.url === undefined ? {} : { urlMatches: urlPattern(input.until.url) }),
        };
        if (Object.keys(until).length === 0) {
            return { ok: false, message: "Give until: a text, an absent text or a URL part." };
        }
        const index = this.showIntervention(input.notice);
        const timeoutMs = (input.timeoutSeconds ?? DEFAULT_INTERVENTION_WAIT_SECONDS) * 1000;
        const signals = [this.lifetime.signal, ...(this.turnAbort ? [this.turnAbort.signal] : [])];
        this.setActivity(`Waiting for you: ${clip(input.notice, 160)}`);
        const check = await waitForOutcome(driver, until, 0, timeoutMs, {
            shouldStop: () => signals.some((signal) => signal.aborted),
        });
        this.settleIntervention(index, check.held ? "done" : "stopped");
        if (!check.held) {
            return {
                ok: false,
                message: `Not done after ${Math.round(check.afterMs / 1000)} s (${check.failures.join("; ")}). Do not wait again on your own: end your turn and ask the user what is going on.`,
            };
        }
        return { ok: true, url: await driver.url(), note: "Done — the page shows it." };
    }

    /**
     * Ask the user in the chat to do something outside the browser.
     *
     * @param notice What to do.
     * @returns The message's index (to settle it).
     */
    private showIntervention(notice: string): number {
        this.messages.push({
            role: "assistant",
            text: `${notice}\n\nI go on by myself as soon as the page shows it is done.`,
            at: new Date().toISOString(),
            intervention: { status: "waiting" },
        });
        this.emit();
        return this.messages.length - 1;
    }

    /**
     * Mark an intervention request as done or given up.
     *
     * @param index Its message index.
     * @param status New status.
     */
    private settleIntervention(index: number, status: "done" | "stopped"): void {
        const message = this.messages[index];
        if (message?.intervention?.status !== "waiting") {
            return;
        }
        this.messages[index] = { ...message, intervention: { status } };
        this.emit();
    }

    /**
     * Add a chat line.
     *
     * @param role Speaker.
     * @param text Text.
     */
    private say(role: RecordingMessage["role"], text: string): void {
        this.messages.push({ role, text, at: new Date().toISOString() });
        this.emit();
    }

    /** Push state to listeners. */
    private emit(): void {
        const snapshot = this.state();
        for (const listener of this.listeners) {
            try {
                listener(snapshot);
            } catch {
                // a broken viewer must not break the recording
            }
        }
    }

    /** Reset the idle timer. */
    private touch(): void {
        clearTimeout(this.idleTimer);
        const minutes = readBrowserSettings(this.deps.ctx.config).recordingIdleMinutes;
        this.idleTimer = setTimeout(() => {
            this.say("system", `Closed after ${minutes} minutes without input.`);
            void this.close();
        }, minutes * 60_000);
    }

    /**
     * Mark as failed.
     *
     * @param error Cause.
     */
    private fail(error: unknown): void {
        this.status = "failed";
        this.activity = undefined;
        this.error = errorText(error);
        this.say("system", `The browser could not be started: ${this.error}`);
        void this.close();
    }
}

/**
 * Delete what an unsaved recording of an automation left behind: its
 * folder (browser profile with cookies and logins, downloads) and its
 * secrets `browser/<id>/*`. A saved automation of that id is never
 * touched.
 *
 * @param deps Store and host context.
 * @param automationId Automation id.
 * @throws Error when the store cannot be read or a deletion fails.
 */
export async function forgetUnsavedAutomation(
    deps: Pick<RecordingDeps, "store" | "ctx">,
    automationId: string,
): Promise<void> {
    const saved = await deps.store.get(automationId).catch((error: unknown) => {
        if (error instanceof AutomationNotFoundError) {
            return undefined;
        }
        throw error;
    });
    if (saved) {
        return;
    }
    for (const secret of await deps.ctx.secrets.list(`browser/${automationId}/`)) {
        await deps.ctx.secrets.delete(secret.name);
    }
    await deps.store.delete(automationId);
}

/**
 * Error message text.
 *
 * @param error Thrown value.
 * @returns Message.
 */
function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Cut long text for model context.
 *
 * @param text Text.
 * @param max Max length.
 * @returns Clipped text.
 */
function clip(text: string, max = MAX_TOOL_TEXT): string {
    return text.length > max ? `${text.slice(0, max)}… (${text.length - max} more chars)` : text;
}

/**
 * A completed download as the page shows it.
 *
 * @param download Completed download.
 * @returns File entry with the download id as address.
 */
function toRecordingFile(download: CompletedDownload): RecordingFile {
    return { fileId: download.guid, name: download.suggestedFilename, bytes: download.bytes };
}

/**
 * An extract schema as type object: a schema of type array is wrapped as
 * the only property `items` (loops go through an object's one array).
 *
 * @param schema Schema the pilot gave.
 * @returns Object schema, or undefined for anything else.
 */
export function asObjectSchema(
    schema: Record<string, unknown>,
): Record<string, unknown> | undefined {
    if (schema.type === "object") {
        return schema;
    }
    if (schema.type === "array") {
        return { type: "object", properties: { items: schema }, required: ["items"] };
    }
    return undefined;
}

/**
 * Model steps per pilot turn. Generous: a login with its checks takes
 * fifteen; looking around without progress is stopped earlier by
 * {@link MAX_EXPLORING_CALLS}.
 */
const MAX_TURN_STEPS = 30;

/** Instruction for a turn's last model step (its tools are off). */
const LAST_STEP_NOTE =
    "[Recorder note] This is the last step of this turn; you cannot call tools — write plain text only, no tool call syntax. Tell the user in a few lines what you did, what the page shows now and what you would do next (e.g. check the logged-in case), and ask whether to go on.";

/** Exploring tool calls in a row after which the pilot has to report back to the user. */
const MAX_EXPLORING_CALLS = 5;

/** How long a blob tab gets to turn into a download before it is reported. */
const BLOB_TAB_SETTLE_MS = 2500;

/**
 * Instruction once the pilot looked around too long without progress (its
 * tools are taken away for that step).
 *
 * @param calls Exploring calls in a row.
 * @returns Note for the system prompt.
 */
function exploreStop(calls: number): string {
    return `[Recorder note] You made ${calls} tool calls in a row without changing the script or the page. Stop exploring: tell the user in a few lines what you tried and found, and ask how to go on. You cannot call tools in this answer — write plain text only, no tool call syntax.`;
}

/**
 * Whether an act / goto result reports that the page changed: another URL,
 * or lines that appeared or disappeared.
 *
 * @param result Tool result.
 * @returns true for a changed page.
 */
export function hasChangedPage(result: unknown): boolean {
    if (typeof result !== "object" || result === null || !("change" in result)) {
        return false;
    }
    const change = result.change as
        | { url?: unknown; appeared?: unknown; disappeared?: unknown }
        | undefined;
    if (change === undefined || change === null) {
        return false;
    }
    const hasUrlChanged = typeof change.url === "string" && !change.url.startsWith("unchanged:");
    const hasLines = (lines: unknown) => Array.isArray(lines) && lines.length > 0;
    return hasUrlChanged || hasLines(change.appeared) || hasLines(change.disappeared);
}

/** A tool call a model wrote as text when it could not call tools (DeepSeek's DSML markup). */
const TOOL_MARKUP_PATTERN =
    /<[|｜]+DSML[|｜]+tool_calls>[\s\S]*?(?:<\/[|｜]+DSML[|｜]+tool_calls>|$)/g;

/** Leftover single tags of that markup. */
const TOOL_MARKUP_TAG_PATTERN = /<\/?[|｜]+DSML[|｜]+[^>]*>/g;

/**
 * Text without tool calls written as text.
 *
 * @param text Model text.
 * @returns Cleaned text.
 */
export function withoutToolMarkup(text: string): string {
    return text.replace(TOOL_MARKUP_PATTERN, "").replace(TOOL_MARKUP_TAG_PATTERN, "");
}

/**
 * A history message with tool-call markup removed from its text parts.
 *
 * @param message Response message.
 * @returns Cleaned message.
 */
function withoutToolMarkupInMessage(message: ModelMessage): ModelMessage {
    if (message.role !== "assistant") {
        return message;
    }
    if (typeof message.content === "string") {
        return { ...message, content: withoutToolMarkup(message.content) };
    }
    return {
        ...message,
        content: message.content.map((part) =>
            part.type === "text" ? { ...part, text: withoutToolMarkup(part.text) } : part,
        ),
    };
}

/** Output tokens (reasoning included) per pilot model call. */
const PILOT_MAX_OUTPUT_TOKENS = 8000;

/** Shortest text a dialog check may use (shorter ones match too easily). */
const MIN_DIALOG_CHECK_LENGTH = 8;

/** Longest text a dialog check uses. */
const MAX_DIALOG_CHECK_LENGTH = 80;

/**
 * The part of a dialog's message a run checks: the longest piece without
 * digits (dates, amounts and counts change per run), cut to
 * {@link MAX_DIALOG_CHECK_LENGTH}; the first line when no such piece is
 * long enough.
 *
 * @param message The dialog's message.
 * @returns A substring of it.
 */
export function dialogCheckText(message: string): string {
    const pieces = message
        .split(/[\d\n]+/)
        .map((piece) => piece.trim())
        .filter((piece) => piece.length >= MIN_DIALOG_CHECK_LENGTH)
        .sort((a, b) => b.length - a.length);
    const chosen = pieces[0] ?? message.split("\n")[0]?.trim() ?? message;
    return chosen.slice(0, MAX_DIALOG_CHECK_LENGTH).trim();
}

/** Longest part of a cut-off thought handed back to the pilot (its end: the latest conclusions). */
const MAX_CUT_REASONING = 6000;

/**
 * The note sent once per turn when the pilot thought until the output
 * limit. The cut step's message is dropped from the history (it holds no
 * answer), so the note carries the end of what it had thought — the
 * pilot builds on it instead of thinking it all through again.
 *
 * @param reasoning The cut step's reasoning.
 * @returns The note.
 */
export function decideNowNote(reasoning: string): string {
    const note =
        "[Recorder note] You thought until the output limit without acting. Decide now — act or ask the user. No more thinking turns.";
    const thought = reasoning.trim();
    if (thought.length === 0) {
        return note;
    }
    const kept =
        thought.length > MAX_CUT_REASONING
            ? `(earlier part omitted) …${thought.slice(-MAX_CUT_REASONING)}`
            : thought;
    return `${note}\n\nWhat you had thought when you were cut off — build on it, do not start over:\n${kept}`;
}

/**
 * Whether a response message is an assistant message without text and
 * without tool calls (what a step cut off while thinking leaves).
 *
 * @param message Response message.
 * @returns True for such an empty message.
 */
function isEmptyAssistantMessage(message: ModelMessage): boolean {
    if (message.role !== "assistant") {
        return false;
    }
    if (typeof message.content === "string") {
        return message.content.trim().length === 0;
    }
    return message.content.every(
        (part) => part.type === "reasoning" || (part.type === "text" && part.text.trim() === ""),
    );
}

/**
 * The latest complete thought of streamed reasoning (its last sentence),
 * for the live status.
 *
 * @param reasoning Reasoning so far.
 * @returns A sentence, or undefined while there is none yet.
 */
function lastThought(reasoning: string): string | undefined {
    const sentences = reasoning
        .split(/(?<=[.!?:])\s+|\n+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 12);
    // The last piece may still be growing; prefer the one before it.
    const complete = /[.!?:]$/.test(sentences.at(-1) ?? "") ? sentences.at(-1) : sentences.at(-2);
    const thought = complete ?? sentences.at(-1);
    return thought ? clip(thought, 200) : undefined;
}

/**
 * How the pilot writes an automation's description: the assistant reads
 * it to choose the automation and to phrase the run prompt, so it speaks
 * from the caller's side and stays short.
 */
const DESCRIPTION_GUIDE = [
    "Read by the assistant that decides when to run the automation and writes the run prompt. One to three short sentences in the user's language, from the caller's point of view: what it gets or does and on which site, then what the prompt must say (with the default) and one or two example prompts.",
    "Leave out how it works: no clicks, cookie banners, login details, tiles or menus, no %variables%, no URLs.",
    "Examples:",
    "- \"Logs in to the customer portal of the energy provider and downloads invoices as PDF. Say in the prompt which invoices (default: the newest). Examples: 'October 2026', 'all of 2026'.\"",
    '- "Reads the tracking status and the expected delivery day of a parcel from the shipping company\'s website. The prompt must contain the tracking number."',
    "- \"Books a meeting room in the coworking space's booking portal. Give date, start time and duration, e.g. 'Thursday 14:00 for 2 hours'.\"",
    '- "Reads the current balance and the last transactions of the prepaid card. No input needed."',
].join("\n");

/**
 * Whether two URLs name the same page (ignoring a trailing slash and the
 * fragment).
 *
 * @param a URL.
 * @param b URL.
 * @returns Whether they match.
 */
function isSamePage(a: string, b: string): boolean {
    const normalize = (value: string): string => {
        try {
            const url = new URL(value);
            url.hash = "";
            return url.href.replace(/\/$/, "");
        } catch {
            return value.replace(/\/$/, "");
        }
    };
    return normalize(a) === normalize(b);
}

/** Input of the pilot's run_script tool. */
interface RunScriptInput {
    readonly start: "restarted" | "as-is" | "fresh" | "here";
    readonly snippet?: string;
    readonly params?: Readonly<Record<string, string>>;
}

/** How each start state is told to the user. */
const RUN_STARTS: Record<RunScriptInput["start"], string> = {
    restarted: "browser restarted, like the next run",
    "as-is": "browser as it is now",
    fresh: "fresh browser, like the first run",
    here: "on the current page",
};

/** Longest test run in a recording. */
const TEST_RUN_TIMEOUT_MS = 20 * 60_000;

/** Report lines of a test run shown to the pilot at most. */
const MAX_REPORT_LINES = 120;

/** How long a click that changed nothing visible gets for a download to begin. */
const DOWNLOAD_BEGIN_GRACE_MS = 2000;

/** Lines read_page returns at most. */
const READ_PAGE_LINE_LIMIT = 1500;

/** Tools a pilot uses to look around; a call that changes neither page nor script counts as exploring. */
const EXPLORING_TOOLS = new Set([
    "observe",
    "read_page",
    "extract",
    "act",
    "open_url",
    "wait",
    "run_script",
]);

/** How long the exploring request_user_intervention waits by default. */
const DEFAULT_INTERVENTION_WAIT_SECONDS = 300;

/** What the pilot is told while a native dialog blocks the page. */
const DIALOG_NOTE =
    "The page waits on this dialog and does nothing else until it is answered: call answer_dialog (accept=true = OK, false = Cancel). In the script, the action that opens it expects { dialog: … } and answer_dialog(…) follows.";

/** A check of a script action, as `expect` writes it. */
interface ScriptExpect {
    readonly text?: string;
    readonly absent?: string;
    readonly url?: string;
    readonly downloads?: number;
    readonly dialog?: string;
}

/**
 * A proposed expectation in the script's form: the URL regex becomes a
 * `*` pattern.
 *
 * @param expected Expectation from {@link proposeExpectation}.
 * @returns The script's `expect`, or undefined when there is none.
 */
export function toScriptExpect(expected: ExpectedOutcome | undefined): ScriptExpect | undefined {
    if (expected === undefined) {
        return undefined;
    }
    const result: ScriptExpect = {
        ...(expected.visibleText ? { text: expected.visibleText } : {}),
        ...(expected.absentText ? { absent: expected.absentText } : {}),
        ...(expected.urlMatches
            ? {
                  url: expected.urlMatches
                      .replace(/\\d\+/g, "*")
                      .replace(/\.\*/g, "*")
                      .replace(/\\(.)/g, "$1"),
              }
            : {}),
        ...(expected.downloads ? { downloads: expected.downloads } : {}),
        ...(expected.dialogText ? { dialog: expected.dialogText } : {}),
    };
    return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * The options argument of a script line: `, { expect: { … } }`, or "".
 *
 * @param options Options to write.
 * @returns Script text with a leading comma, or "".
 */
export function optionsText(options: {
    readonly expect?: ScriptExpect | undefined;
    readonly gate?: boolean;
}): string {
    const parts: string[] = [];
    if (options.expect !== undefined) {
        const fields = Object.entries(options.expect).map(
            ([key, value]) => `${key}: ${JSON.stringify(value)}`,
        );
        parts.push(`expect: { ${fields.join(", ")} }`);
    }
    if (options.gate) {
        parts.push("gate: true");
    }
    return parts.length === 0 ? "" : `, { ${parts.join(", ")} }`;
}

/**
 * One line of a test run's report.
 *
 * @param event Script event.
 * @returns The line, or undefined for events not worth reporting.
 */
export function describeScriptEvent(event: ScriptEvent): string | undefined {
    const at = `L${event.line}`;
    switch (event.type) {
        case "call":
        case "selector-fallback":
            return undefined;
        case "call-done":
            return `${at} ${event.call} → ok${event.result ? `: ${event.result}` : ""}${event.url ? ` (now on ${event.url})` : ""}`;
        case "call-failed":
            return `${at} ${event.call} → FAILED: ${event.reason}`;
        case "skipped":
            return `${at} ${event.call} → skipped: ${event.reason}`;
        case "element":
            return `${at} element for "${event.target}" from the ${event.via}: ${event.chose}`;
        case "heal":
            return `${at} healing "${event.target}" (${event.stage}): ${event.ok ? "worked" : "did not work"} — ${event.detail}`;
        case "consent":
            return `${at} consent banner ${event.dismissed ? "dismissed" : "not dismissed"} — ${event.detail}`;
        case "extract-retry":
            return `${at} the list was empty, read again${event.isEmpty ? " — still empty" : ""}`;
        case "pick":
            return `${at} pick chose ${event.chosen} of ${event.of}: ${event.reason}`;
        case "intervention":
            return `${at} user intervention ${event.status}: ${event.notice}`;
        case "dialog":
            return `${at} ${event.dialogType} "${event.message}" answered with ${event.accepted ? "OK" : "Cancel"}${event.isExpected ? "" : " (no answer_dialog in the script: cancelled)"}`;
        case "warning":
            return `${at} WARNING: ${event.message}`;
    }
}

/** Tools whose action may open a tab. */
const OPENS_TABS = new Set(["act", "open_url"]);

/** Plain-language names of the pilot's tools for the live status. */
const TOOL_LABELS: Record<string, string> = {
    open_url: "opening a page",
    answer_dialog: "answering a dialog",
    act: "an action on the page",
    extract: "reading data from the page",
    read_page: "reading the page",
    observe: "looking at the page",
    define_parameter: "a parameter",
    remove_parameter: "removing a parameter",
    request_secret: "asking you for a login value",
    write_script: "writing the script",
    edit_script: "changing the script",
    run_script: "a test run",
    wait: "waiting for the page",
    request_user_intervention: "waiting for you",
    finish: "wrapping up",
};

/**
 * Live status line for a tool call the pilot starts.
 *
 * @param name Tool name.
 * @param input Tool input.
 * @returns Status text.
 */
function describeToolCall(name: string, input: unknown): string {
    const field = (key: string): string => {
        const value = (input as Record<string, unknown> | null)?.[key];
        return typeof value === "string" ? clip(value, 160) : "";
    };
    switch (name) {
        case "open_url":
            return `Opening ${field("url")}…`;
        case "answer_dialog":
            return (input as { accept?: unknown } | null)?.accept === true
                ? "Answering the page's dialog with OK…"
                : "Answering the page's dialog with Cancel…";
        case "act":
            return `On the page: ${field("instruction")}…`;
        case "extract":
            return `Reading from the page: ${field("instruction")}…`;
        case "read_page":
            return "Reading the page…";
        case "observe":
            return `Looking at the page: ${field("instruction")}…`;
        case "define_parameter":
            return `Adding the parameter ${field("name")}…`;
        case "request_secret":
            return `Asking you: ${field("label")}…`;
        case "write_script":
            return "Writing the script…";
        case "edit_script":
            return "Changing the script…";
        case "run_script":
            return `Starting a test run (${RUN_STARTS[field("start") as RunScriptInput["start"]] ?? field("start")})…`;
        case "wait":
            return "Waiting for the page…";
        case "request_user_intervention":
            return `Waiting for you: ${field("notice")}…`;
        case "finish":
            return "Checking the result and wrapping up…";
        default:
            return `Working: ${TOOL_LABELS[name] ?? name}…`;
    }
}

/**
 * The cached elements a script still uses: entries of fixed targets an
 * earlier version had are dropped.
 *
 * @param elements Elements found while recording.
 * @param checked The script to save.
 * @returns Elements by `<method>:<target>`.
 */
export function elementsOfScript(
    elements: ReadonlyMap<string, CachedElement>,
    checked: CheckedScript,
): Record<string, CachedElement> {
    const used = new Set(checked.fixedTargets.map((target) => `${target.method}:${target.target}`));
    return Object.fromEntries([...elements].filter(([key]) => used.has(key)));
}
