import { randomBytes } from "node:crypto";
import * as path from "node:path";
import type { HostContext, HostLanguageModel } from "@getfamiliar/shared";
import { isStepCount, jsonSchema, type ModelMessage, streamText, type ToolSet, tool } from "ai";
import { z } from "zod";
import { readBrowserSettings } from "../BrowserConfig.js";
import { currentTimeNote, userTimezone } from "../CurrentTime.js";
import { CHECK_SCHEMA, checkInstruction } from "../pilot/Pilot.js";
import { accessGateOf } from "../run/Attention.js";
import type { BrowserPool } from "../run/BrowserPool.js";
import { type CompletedDownload, StagehandDriver } from "../run/Driver.js";
import { markLinkFields, unresolvedLinks } from "../run/ExtractSchema.js";
import {
    classifyListChange,
    detectList,
    itemIdentity,
    itemTexts,
    type ListRows,
    linkFieldNames,
    locateInRow,
    type RowAnchor,
    resolveInRow,
} from "../run/LoopRows.js";
import { waitForOutcome } from "../run/Outcome.js";
import { repeatUntil, untilWithValues, waitForPageChange } from "../run/Repeat.js";
import {
    describeCondition,
    INTERVENTION_TIMEOUT_MS,
    itemVariables,
    type RunEvent,
    type RunHooks,
    runAutomation,
    runLoopTrial,
    toArray,
} from "../run/Runner.js";
import type { RunStore } from "../run/RunStore.js";
import { shortSelector, withShortSelectors } from "../run/SelectorGenerator.js";
import {
    conditionWithValues,
    parseTotpSecret,
    type RunVariables,
    referencedVariables,
    substituteVariables,
    type TotpParameters,
    totpCode,
    withoutSecrets,
    withVisibleValues,
} from "../run/Variables.js";
import { BrowserSession } from "../runtime/BrowserSession.js";
import { DialogOpenError, type JsDialog } from "../runtime/JsDialogs.js";
import { createModelBridge } from "../runtime/ModelBridge.js";
import type {
    Action,
    Automation,
    AutomationParameter,
    AutomationSecret,
    ExpectedOutcome,
    Step,
    StepCondition,
    WaitCondition,
} from "../store/Automation.js";

export type { RecordingState } from "../web/Protocol.js";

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
import {
    allSteps,
    childStepLists,
    FIND_METHODS,
    type FindMethod,
    isFindMethodWithArgument,
    MAX_REPEATS,
    normalizeUrlPattern,
    StepSchema,
    VARIABLE_NAME_PATTERN,
} from "../store/Automation.js";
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
import {
    actVariableProblem,
    elementText,
    literalValueHint,
    lookAlikeProblem,
    lookAlikes,
} from "./FindRules.js";
import { Screencaster } from "./Screencaster.js";
import { listSessionCookies, persistSessionCookies } from "./SessionCookies.js";
import { findTurnedIntoReplay, resolveStepEdits } from "./StepEdits.js";
import {
    checkOnSnapshot,
    pathStateKey,
    type StepPageState,
    verifyStepEdits,
} from "./StepStateCheck.js";
import { thumbnailDataUrl } from "./Thumbnail.js";

/** Settings chosen when starting a recording. */
export interface RecordingStart {
    readonly automationId: string;
    readonly startUrl: string;
    /**
     * The saved automation being edited or renewed: its plan, parameters and
     * secrets are loaded. When importing, the imported automation (held in
     * memory only until saved). Absent for a new automation.
     */
    readonly base?: Automation;
    /**
     * `record` (default without `base`): a new automation. `edit` (default
     * with `base`): change it by chat, saving makes a new version. `renew`:
     * the user unlocks the access by hand again (captcha, login) in direct
     * control; a run up to the access gate checks it, the plan stays.
     * `import`: set up an automation exported elsewhere by chat (secrets,
     * login, test run); saving creates it, discarding leaves nothing.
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

/** Open loop while recording a forEach body. */
interface LoopFrame {
    readonly kind: "loop";
    readonly source: string;
    readonly as: string;
    readonly intent: string;
    readonly body: Step[];
    /** The list when the loop began (the first item is bound). */
    readonly items: readonly unknown[];
    /** Selector of the list's rows, found by begin_loop from all entries. */
    readonly row?: string;
    /** Page when the loop began (the forEach step's state). */
    readonly before?: PageSnapshot;
}

/** Open branch path: steps that run only when the page shows `when`. */
interface PathFrame {
    readonly kind: "path";
    readonly intent: string;
    /** Absent = the "otherwise" path (only with `addTo`). */
    readonly when?: StepCondition;
    /** Branch step the path joins; absent = end_path creates a new branch. */
    readonly addTo?: string;
    readonly body: Step[];
    /** Page when the path began (what `when` describes). */
    readonly before?: PageSnapshot;
}

/** Open loop or path; new steps go into the innermost one. */
type Frame = LoopFrame | PathFrame;

/**
 * One recording: a browser session the user steers by chat. The pilot
 * model turns each instruction into Stagehand calls; every call whose
 * expected outcome holds becomes a step (intent + concrete actions +
 * expectation). Secrets and one-time codes go from the UI straight to
 * the secret store / the session, never through the model.
 */
export class Recording {
    readonly recordingId = `rec${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
    private status: RecordingStatus = "starting";
    private error: string | undefined;
    private readonly steps: Step[] = [];
    private readonly openFrames: Frame[] = [];
    private readonly parameters: AutomationParameter[] = [];
    private secrets: AutomationSecret[] = [];
    private readonly messages: RecordingMessage[] = [];
    private readonly variables: RunVariables = {};
    private readonly totp: Record<string, TotpParameters> = {};
    private readonly extracts: Record<string, unknown> = {};
    private readonly extractSchemas: Record<string, Record<string, unknown>> = {};
    private loopVariables: RunVariables = {};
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
    /** Aborted by {@link close} (stops a loop trial). */
    private readonly lifetime = new AbortController();
    private result: RecordingResult | undefined;
    private hosts: string[] = [];
    private session: BrowserSession | undefined;
    private driver: StagehandDriver | undefined;
    private screencaster: Screencaster | undefined;
    /** The chat agent (`browser.models.recorder`). */
    private recorder: HostLanguageModel | undefined;
    private release: (() => void) | undefined;
    private readonly listeners = new Set<(state: RecordingState) => void>();
    private queue: Promise<void> = Promise.resolve();
    private stepCounter = 0;
    /** The step set_expectation refers to. */
    private lastRecordedId: string | undefined;
    /** The pilot's last tool call and the step it touched, for the plan's freshness note. */
    private lastToolSummary: string | undefined;
    /** finish reminded once about the logged-in case. */
    private hasRemindedLoggedInCase = false;
    /** Pages before / after each recorded step, to check later edits against. */
    private readonly pageStates = new Map<string, StepPageState>();
    private idleTimer: NodeJS.Timeout | undefined;
    /**
     * Direct control of the browser by the user, possible once at the start:
     * `available` until anything happens, `active` while the user steers,
     * `finishing` until the session cookie question is answered, then `done`.
     */
    private controlPhase: "available" | "active" | "finishing" | "done" = "available";
    /** The start page as the user took control: what a run sees before the goto. */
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
     * Direct control ended on the start page: the first mandatory top-level
     * step recorded next becomes the access gate.
     */
    private isAccessGatePending = false;
    /**
     * The page before the action that opened the dialog now open: the
     * answer's step is compared with it (the page in between is blocked).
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
    /** {@link planSignature} of the loaded automation (edit mode). */
    private readonly baseSignature: string | undefined;

    constructor(
        private readonly deps: RecordingDeps,
        readonly start: RecordingStart,
    ) {
        const base = start.base;
        if (base === undefined) {
            return;
        }
        // Copies: the recording mutates its plan in place.
        this.steps.push(...structuredClone(base.steps));
        this.parameters.push(...structuredClone(base.parameters));
        this.secrets = structuredClone(base.secrets);
        for (const parameter of base.parameters) {
            if (parameter.example !== undefined) {
                this.variables[parameter.name] = {
                    value: parameter.example,
                    description: parameter.description,
                };
            }
        }
        this.checkIntent = base.result.check;
        this.thumbnail = base.thumbnail;
        // The saved preview stays unless the pilot replaces it; an import
        // brings none and takes its own.
        this.hasTakenThumbnail = start.purpose !== "import";
        this.baseSignature = this.planSignature();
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
     * Whether an edit changed anything worth a new version: the plan,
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
            this.planSignature() !== this.baseSignature ||
            this.result !== undefined ||
            this.thumbnail !== base.thumbnail ||
            this.stagedSecrets.size > 0
        );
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
                    this.variables[secret.variable] = {
                        value,
                        description: secret.description ?? secret.kind,
                    };
                }
            } catch (error) {
                this.deps.ctx.logger.warn(
                    `browser recording ${this.recordingId}: the secret "${secret.secret}" of automation "${this.start.automationId}" could not be loaded for editing: ${errorText(error)}`,
                );
                missing.push(`%${secret.variable}%`);
            }
        }
        if (missing.length > 0) {
            this.say(
                "system",
                `Not set in the secret store: ${missing.join(", ")}. Ask the assistant to request ${missing.length === 1 ? "it" : "them"} again if a step needs ${missing.length === 1 ? "it" : "them"}.`,
            );
        }
    }

    /**
     * First chat line when renewing the access: what to do.
     *
     * @param base The automation.
     * @returns Markdown.
     */
    private renewGreeting(base: Automation): string {
        const gate = accessGateOf(base);
        const target =
            gate?.type === "goto" && gate.url !== undefined ? ` — the page ${gate.url}` : "";
        return `Renewing the access of **${base.id}**. The browser shows the start page with the automation's own profile. Click **Take control of the browser**, solve the captcha or log in, and go to the page the automation needs${target}. Then stop direct control; I check right away whether a run gets through again${gate ? ` up to “${gate.intent}”` : ""}. The steps stay as they are.`;
    }

    /**
     * First chat line when importing: what this installation still needs
     * before the automation can run.
     *
     * @param base The imported automation.
     * @returns Markdown.
     */
    private importGreeting(base: Automation): string {
        const steps = allSteps(base.steps);
        const lines = [
            `Imported **${base.id}**: ${steps.length} step${steps.length === 1 ? "" : "s"}, starting at ${base.startUrl}. Nothing of it has run here yet, and the browser has a fresh profile (no logins). To set it up:`,
        ];
        if (base.secrets.length > 0) {
            lines.push(
                `- **Secrets** to enter: ${base.secrets.map((s) => `%${s.variable}%${s.description ? ` (${s.description})` : ""}`).join(", ")} — I ask for them; they are stored only when you save.`,
            );
        }
        if (base.parameters.length > 0) {
            lines.push(
                `- **Parameters** for the test run: ${base.parameters.map((p) => `%${p.name}% (${p.description})`).join(", ")}.`,
            );
        }
        const gate = accessGateOf(base);
        if (gate !== undefined) {
            lines.push(
                `- **Log in by hand**: the automation relies on access unlocked by hand (step “${gate.intent}”). Click **Take control of the browser**, log in or solve the captcha, then stop direct control.`,
            );
        }
        const manual = steps.filter(
            (step) =>
                step.type === "intervention" || step.type === "userCode" || step.approval === true,
        );
        if (manual.length > 0) {
            lines.push(
                `- **Needs you at run time**: ${manual.map((step) => `“${step.intent}”`).join(", ")} (an action outside the browser, a code or your approval).`,
            );
        }
        lines.push(
            `- **Allowed domains** taken over: ${base.domains.join(", ") || "none"} — check them in the save dialog.`,
            "Then I do a test run. Tell me when you are ready, or what you would like to change; saving creates the automation here.",
        );
        return lines.join("\n");
    }

    /**
     * First chat line when editing: what was loaded.
     *
     * @param base The edited automation.
     * @returns Markdown.
     */
    private editGreeting(base: Automation): string {
        const parameters = base.parameters.map((p) => `%${p.name}%`).join(", ") || "none";
        const secrets = base.secrets.map((s) => `%${s.variable}%`).join(", ") || "none";
        const steps = allSteps(base.steps).length;
        return `Loaded **${base.id}** v${base.version}: ${steps} step${steps === 1 ? "" : "s"}, parameters ${parameters}, secrets ${secrets}. The browser shows the start page ${base.startUrl} with the automation's own profile — you see it live on the left. What should I change? Saving stores a new version; discarding leaves v${base.version} as it is.`;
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
        const frame = this.openFrames.at(-1);
        return {
            recordingId: this.recordingId,
            automationId: this.start.automationId,
            startUrl: this.start.startUrl,
            status: this.status,
            ...(this.error ? { error: this.error } : {}),
            steps: this.steps,
            ...(frame
                ? {
                      openFrame: {
                          kind: frame.kind,
                          label: frame.kind === "loop" ? frame.source : frame.intent,
                          steps: frame.body.length,
                      },
                  }
                : {}),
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
     * Whether the user may take control of the browser now: only at the very
     * start — the browser is ready, nothing is recorded and nothing asked.
     *
     * @returns True when the "take control" offer stands.
     */
    private isControlAvailable(): boolean {
        if (this.controlPhase !== "available" || this.status !== "ready") {
            return false;
        }
        // Renewing access is direct control and nothing else; an import may
        // need a login by hand at any point of its setup.
        return (
            this.isRenewing ||
            this.isImporting ||
            (this.steps.length === 0 && !this.messages.some((message) => message.role === "user"))
        );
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
     * After the user unlocked the access by hand again: run the plan up to
     * its access gate the way the next run starts (session cookies gone,
     * profile kept) and record that as a run of origin `renewal`, which
     * clears the automation's attention when it worked. On success the
     * session ends (the profile keeps the new cookies); otherwise the user
     * can try again.
     *
     * @throws Error when the automation has no access gate.
     */
    private async verifyRenewal(): Promise<void> {
        const base = this.start.base;
        const driver = this.driver;
        if (base === undefined || driver === undefined) {
            return;
        }
        const gate = accessGateOf(base);
        if (gate === undefined) {
            throw new Error(
                "the automation has no step marked as access gate — edit it by chat to mark the step that needs the access",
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
        const secrets = this.secretValues();
        const outcome = await runAutomation({
            driver,
            automation: base,
            variables: { ...this.variables },
            totp: this.totp,
            hooks: this.runHooks((event) => {
                if (event.type === "step-start") {
                    this.setActivity(`Checking: ${event.intent}…`);
                }
            }),
            signal: AbortSignal.any([
                this.lifetime.signal,
                AbortSignal.timeout(TEST_RUN_TIMEOUT_MS),
            ]),
            loopItemLimit: 1,
            stopAfter: gate.id,
        });
        const failure = outcome.failure
            ? { ...outcome.failure, reason: redactSecrets(outcome.failure.reason, secrets) }
            : undefined;
        const isRenewed = outcome.ok && outcome.stoppedAfter === gate.id;
        const reason = isRenewed
            ? undefined
            : failure !== undefined
              ? `step "${failure.intent}": ${failure.reason}`
              : `the run did not reach "${gate.intent}"`;
        await this.deps.runs
            .insertFinished({
                id: `renew${Date.now().toString(36)}${randomBytes(3).toString("hex")}`,
                automationId: base.id,
                origin: "renewal",
                prompt: "Renewed the access by hand",
                status: isRenewed ? "succeeded" : "failed",
                result: isRenewed
                    ? {
                          summary: `Access renewed: the automation works again up to “${gate.intent}”.`,
                      }
                    : {
                          summary: `Access not renewed: ${reason}`,
                          ...(failure !== undefined ? { failedStep: failure } : {}),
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
            `**Access renewed.** A run starting like the next real one got through to “${gate.intent}”. The browser profile keeps the new login.`,
        );
        this.status = "saved";
        this.emit();
        await this.close();
    }

    /**
     * Record the goto to the page the user ended on in direct control — the
     * page is there already, so it is not opened again (a login callback URL
     * may not work twice). The expectation comes from the change between
     * the start page and that page, as a run sees it. On the start page
     * itself nothing is recorded.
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
                "You are back on the start page — the recording starts here. Tell me step by step what to do.",
            );
            this.pilotNote = `[Browser note: before this, the user controlled the browser by hand (e.g. to log in or to solve a captcha) and ended on the start page ${url}. What they did is kept in the browser profile for every run; do not record it again. The first mandatory step you record next is marked accessGate: a run failing there tells the user to renew the access by hand.]`;
            this.isAccessGatePending = true;
            return;
        }
        await this.recordWithChange(this.controlBefore ?? snapshotFromText("", ""), {
            type: "goto",
            intent: "Open the page the user reached by hand (after logging in or solving a captcha)",
            url,
            // Works only as long as the site accepts what the user did by hand.
            accessGate: true,
        });
        await this.refreshHosts();
        this.say(
            "assistant",
            `The recording starts on ${url}, where you stopped. Every run opens this page after the start page. Tell me step by step what to do.`,
        );
        this.pilotNote = `[Browser note: before this, the user controlled the browser by hand (e.g. to log in or to solve a captcha) and ended on ${url}. That is recorded as the first step (a goto, marked accessGate: a run failing there tells the user to renew the access by hand); what the user did is kept in the browser profile for every run, so do not record a login unless the user asks for it.]`;
    }

    /**
     * After the user logged in by hand while setting up an import: the plan
     * already holds the way through (its access gate), so nothing is
     * recorded — the pilot is told where the user ended and checks it with
     * a test run.
     */
    private async noteImportLogin(): Promise<void> {
        const url = (await this.driver?.url().catch(() => undefined)) ?? this.start.startUrl;
        const base = this.start.base;
        const gate = base === undefined ? undefined : accessGateOf(base);
        this.say(
            "assistant",
            `You stopped on ${url}. What you did stays in the browser profile for every run. Tell me to do a test run when you are ready.`,
        );
        this.pilotNote = `[Browser note: the user controlled the browser by hand (to log in or to solve a captcha) and ended on ${url}. That is kept in the browser profile; nothing was recorded, the plan stays.${gate ? ` The plan's access gate is step ${gate.id} (“${gate.intent}”): check the login with test_run untilStep=${gate.id}, start=as-is.` : ""}]`;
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
     * Stop the assistant's current turn: the model call, a test run or
     * loop trial (between steps — a browser action under way finishes),
     * and a pending input request. What was recorded so far stays.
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
                this.variables[pending.variable] = { value, description: pending.label };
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
     * @throws If the recording is not in review or has no steps, an edit
     *   changed nothing, or the edited automation changed meanwhile.
     */
    async save(edits: RecordingSave): Promise<Automation> {
        if (this.status !== "review" && this.status !== "ready") {
            throw new Error(
                "Finish the recording first (the assistant asks when the goal is reached).",
            );
        }
        if (this.openFrames.length > 0) {
            throw new Error("A loop or path is still open; tell the assistant to finish it first.");
        }
        if (this.steps.length === 0) {
            throw new Error("Nothing was recorded yet.");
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
            result: this.checkIntent ? { check: this.checkIntent } : {},
            steps: this.steps,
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
                failedSecrets.push(`%${variable}%`);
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

    /** Intent of the optional control check, given by the pilot's `finish`. */
    private checkIntent: string | undefined;

    /** Tool calls in a row, in this turn, that looked around without changing the plan. */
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
        const stepsBefore = new Set(this.allStepIds());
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
                    `I got stuck weighing options and stopped before deciding. ${this.turnSummary(stepsBefore)} Tell me a bit more precisely what to do next.`,
                );
                return;
            }
            const text = withoutToolMarkup(call.text).trim();
            // New domains are announced before the reply, like recorded steps.
            await this.refreshHosts();
            this.say("assistant", text.length > 0 ? text : this.replyFallback(stepsBefore));
        } catch (error) {
            if (turn.signal.aborted) {
                // The turn's own messages are incomplete (tool calls without
                // results): the history keeps only that the user stopped it.
                this.history.push({
                    role: "assistant",
                    content: `[Stopped by the user before I finished. ${this.turnSummary(stepsBefore)}]`,
                });
                this.say("system", `Stopped. ${this.turnSummary(stepsBefore)}`);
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
                answer = "";
                if (step.toolCalls.length > 0) {
                    const said = step.text.trim();
                    this.setActivity(
                        said.length > 0
                            ? clip(said, 240)
                            : `Done with step ${stepNumber} — looking at the page and planning the next one…`,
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
     * around in vain, what it tried and a question; else what was recorded.
     *
     * @param stepsBefore Step ids before the turn.
     * @returns Chat text.
     */
    private replyFallback(stepsBefore: ReadonlySet<string>): string {
        if (this.exploringCalls < MAX_EXPLORING_CALLS) {
            return this.turnSummary(stepsBefore);
        }
        const tried = this.exploringLog.map((line) => `- ${line.replace(/…$/, "")}`).join("\n");
        return `I looked around for a while without getting further:\n${tried}\n\n${this.turnSummary(stepsBefore)} How should I go on?`;
    }

    /**
     * Closing chat line when the pilot ended its turn without text: what
     * was recorded in it.
     *
     * @param stepsBefore Step ids before the turn.
     * @returns Message.
     */
    private turnSummary(stepsBefore: ReadonlySet<string>): string {
        const added = this.allSteps().filter((step) => !stepsBefore.has(step.id));
        if (added.length === 0) {
            return "Done — nothing new was recorded this time. What should I do next?";
        }
        const intents = added.map((step) => `“${step.intent}”`).join(", ");
        return `Done — recorded ${added.length === 1 ? "one step" : `${added.length} steps`}: ${intents}. What's next?`;
    }

    /** Every recorded step, loop bodies, paths and open frames included. */
    private allSteps(): Step[] {
        return [
            ...allSteps(this.steps),
            ...this.openFrames.flatMap((frame) => allSteps(frame.body)),
        ];
    }

    /** Whether a loop is open (extracts then collect one entry per item). */
    private isInLoop(): boolean {
        return this.openFrames.some((frame) => frame.kind === "loop");
    }

    /** Ids of {@link allSteps}. */
    private allStepIds(): string[] {
        return this.allSteps().map((step) => step.id);
    }

    /**
     * Wrap every tool so that its start shows up as the live status.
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
                              const planBefore = this.planSignature();
                              const tabsBefore = OPENS_TABS.has(name)
                                  ? await this.otherTabs()
                                  : undefined;
                              const raw = await (
                                  execute as (i: unknown, o: unknown) => Promise<unknown>
                              )(input, options);
                              // Progress is a changed plan or, for act / goto, a changed
                              // page (finding the way back somewhere is not exploring).
                              const isExploring =
                                  EXPLORING_TOOLS.has(name) &&
                                  this.planSignature() === planBefore &&
                                  !(OPENS_TABS.has(name) && hasChangedPage(raw));
                              this.exploringCalls = isExploring ? this.exploringCalls + 1 : 0;
                              this.exploringLog = isExploring
                                  ? [...this.exploringLog, describeToolCall(name, input)]
                                  : [];
                              const result =
                                  tabsBefore === undefined
                                      ? raw
                                      : await this.withNewTabNotice(raw, tabsBefore);
                              const stepId =
                                  typeof result === "object" &&
                                  result !== null &&
                                  "stepId" in result &&
                                  typeof result.stepId === "string"
                                      ? result.stepId
                                      : undefined;
                              this.lastToolSummary = `${name}${stepId ? ` → ${stepId}` : ""}`;
                              return this.withDialogNotice(this.withDownloadNotice(result));
                          },
                      };
        }
        return wrapped as T;
    }

    /**
     * What the plan holds, to tell whether a tool call changed it.
     *
     * @returns Serialized plan, open frames and parameters.
     */
    private planSignature(): string {
        return JSON.stringify([
            this.steps,
            this.openFrames.map((frame) => frame.body),
            this.parameters,
            this.secrets,
        ]);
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
     * System prompt of the recording pilot.
     *
     * @returns Prompt.
     */
    private systemPrompt(): string {
        const variableNames = Object.keys({
            ...this.variables,
            ...this.totp,
            ...this.loopVariables,
        });
        return [
            "You record a browser automation together with the user. The user tells you, step by step, what to do in the browser; you do it with the tools. Every tool call that works becomes a recorded step that later runs automatically, without you.",
            `Automation "${this.start.automationId}". A run returns a summary text plus whatever the steps extract and download; when the automation changes something, finish with a control check that proves success. Start URL ${this.start.startUrl}.`,
            `The browser already shows the start URL: every run opens it by itself before the first step. Do not call goto for it — begin with what to do on that page. Use goto only to jump to another URL.`,
            "",
            "Rules:",
            "- One small step per tool call (one click, one field, one navigation). Give each step an `intent`: the user's instruction as a short, general imperative that will still make sense next month (no concrete dates or numbers that change).",
            "- act and goto record the step once the action ran. Their result shows what changed on the page (URL, lines that appeared, lines that disappeared) and the expectation derived from it — the check later runs use to see that the step worked. Read the change: it is the real page text. If the expectation names something that differs next time (a date, an amount, a name, a count), replace it with set_expectation (a stable heading or label, a URL pattern, or a text that is gone such as a closed banner), or clear it when no stable sign exists — the next step then serves as the check. If the action did the wrong thing, take it out with edit_steps and fix the page before going on. Secret values the page shows (e.g. the login name echoed after entering it) appear as %variable% in the change; never build a check or condition on them.",
            "- act or find — is the element the same in every run? act records the element it acted on, and later runs act on exactly that element again, without looking. Use act for everything that is the same in every run: navigation, menus, tabs, buttons like 'Log in', 'Next', 'Save', form fields — typing or choosing a %variable% is still act ('type %date% into the date field', 'select %account% in the account dropdown': the field is the same, only the value differs). find records a search: every run looks for the element again with `query` and then does `method` on it. Use find whenever *which* element it is gets decided at run time — by a value of the run ('the course tile starting at %start_time%', 'the order %order_number%'), by the page's current content ('the song with the most plays', 'the newest unread message', 'the cheapest offer'), or in a loop by the entry ('the PDF download button of the invoice from %inv_date%'). Ask yourself: would acting on the same spot next week be wrong? Then it is find. act refuses an instruction that names a %variable% it could only use to pick the element.",
            "  Write a query as what tells the element apart, the way the page shows it — never its position ('the third row', 'the left column'): positions are what changes. Name values as %variables%, not as the values you see now (%start_time%, not 16:30); never name a secret. The query must single out exactly one element in every run: before writing it, look at the whole page for other elements showing the same values — a time recurs on other days of a week view, an amount in other rows — and name what tells the right one apart (often a second parameter, e.g. the day). find refuses a query whose values the chosen element shares with others. After a find, look at what it chose (the result shows the element's text). Then make sure the step's check would fail for a wrong pick: when the page afterwards shows the chosen value in a place only the opened detail has (a dialog heading, a detail title, the URL), set_expectation with the %variable% in it. A text the page showed before the click as well (the tile itself) proves nothing.",
            "  Examples. Value of the run — booking: the day view shows course tiles like 'BASE 16:30 - 17:30 Svenja P.' and the user wants \"the course I name\" → define_parameter start_time (written like the tiles, e.g. 16:30), then find query='the course tile starting at %start_time%', method=click, intent='Open the course starting at %start_time%'; the popup's heading shows the time → set_expectation on that heading with %start_time%. Page content — \"open the song with the most plays\" → find query='the song with the highest play count in the chart table', method=click (no variable needed). Loop entry — in a loop over invoices as %inv% → find query='the PDF download button of the invoice from %inv_date%', method=click, download=true. Same element every run → act: 'click Courses in the menu', 'tick the terms checkbox', 'type %date% into the date field'.",
            '- Login forms often offer "stay logged in", "remember me", "trust this device" or "don\'t ask again on this device". These help later runs, since the profile is kept: when you see such an option, tell the user and suggest ticking it, and tick it (as its own step) once the user agrees. If it was missed and the login is already done, repair the state with record=false (log out, log in again up to the option), record ticking it, then move that step to its place with edit_steps.',
            "- How checks and conditions match: urlMatches is a JavaScript regex searched anywhere in the URL (alternatives with |). '/' needs no escaping — write 'account/overview', never 'account\\/overview'; only a literal dot or question mark gets one backslash in the regex ('\\.', in JSON \"\\\\.\"). visibleText / absentText look for a substring anywhere in the page's visible text (case-sensitive), so choose a text that only the intended state shows.",
            "- Anything that only has to be closed or dismissed (cookie banners, newsletter or survey popups, chat widgets, 'what's new' dialogs, notices) gets a condition that checks it is really there: act with onlyIfVisibleText = a stable text of that banner or dialog (its heading or a button label), plus optional=true. Later runs then skip the step whenever it does not show, instead of trying to click something that is not there.",
            "- Give a condition right away as an act/goto option (onlyIfVisibleText / onlyIfUrlMatches, describing the page before the step) rather than adding it later. If a condition or expectation was missed, add it with edit_steps: the recording kept the page before and after every step, and edit_steps checks each new condition against the page before its step and each new expectation against the page after it (refusing what does not hold, and naming the lines a text was found in).",
            "- Logins: the browser profile (cookies, logins) is kept between runs, so later runs often start already logged in. Record a login as a path: before its first step call begin_path with `when` = a text only the logged-out page shows (e.g. the login button's label), record the login, and call end_path on the page behind the login — that state is where both cases end. Then, in the same turn and without asking, check the logged-in case: open the page the login started from again without recording (goto with record=false) while still logged in, look at it, call begin_path with addTo = the branch's step id and `when` = a text only the logged-in page shows (e.g. 'Log out'), record the way to the same end state (it may be empty) and call end_path. Steps inside a path need no optional and no onlyIf. Something that may show after the branch in either case (a notice, a banner, a tour) goes after end_path, as an optional step with onlyIfVisibleText = its text, like a cookie banner; one recorded inside the login path goes there with edit_steps.",
            '- Paths in general: a branch step runs the first path whose `when` holds — order matters — and every path ends in the branch\'s common state (its expectation). Give every path its own positive condition; a path without `when` ("otherwise") may only be the last. Nest branches only when really needed.',
            "- Native dialogs: alerts and 'leave this page?' are confirmed with OK automatically (the result lists them under autoConfirmedDialogs). A confirm or prompt dialog (e.g. 'Really cancel the booking?') stays open and is part of the page's state: the result shows it as `dialog`, the action that opened it is recorded with the dialog's text as its check, and the page does nothing until you answer it with answer_dialog — accept=true for OK, false for Cancel (both can be what the automation needs). The answer is recorded as its own step and later runs answer the same way.",
            "- When the user has to do something outside the browser (approve the login in a banking or authenticator app, click a link in a mail), call request_user_intervention at once, before anything else, with `until` = how the page looks once it is done — often negative: untilAbsentText = the text asking for the approval, or untilUrlChanges. The user is often quick: if the page moved on already, call it anyway — it is then recorded from the page after the last recorded step.",
            "- One-time pages (save this device, news, new terms) may show only on some runs: record their steps when they show, with optional=true and onlyIfVisibleText = a text of that page. When the step before them ends on different pages depending on the case, let its expectation name both (urlMatches with |) — add the second with edit_steps once you have seen it.",
            "- Whether later runs work is shown by test_run, not by speculation. You start test runs yourself (the user has no button for them during the recording). Before finish, suggest them to the user and run them once the user agrees: start=restarted (like the next run: logged out, but what the browser remembers stays — a login may then look different, e.g. a 'remember this device' box is gone) and start=as-is (still logged in); start=fresh when the very first run matters. When the user asks for a test run, call test_run. When the plan changes something on the site, ask before testing. A failed test leaves the browser where it stopped: fix the plan (edit_steps: onlyIf, optional, another path with begin_path addTo, a better instruction) and test again; untilStep tests the part up to a step.",
            '- Selecting items: a selection the user states once and for all ("all unread", "the newest") goes straight into the extract instruction. Only when it should change per run ("only the newest", "all of 2026" as the caller says) define a parameter and put it into the instruction ("the invoices matching: %selection%; the newest first") — parameters are filled in for extract. Then loop over the result. Do not try to make clicks conditional.',
            "- Keep the step list clean. To get the browser into a state without recording (log out, go back, redo something), use act/goto with record=false. To change the plan itself (remove a failed attempt, reorder, insert a step recorded later at its place, fix a field) call edit_steps: once without arguments to read the plan, once with the complete new list. An extract with the same key replaces itself. The user sees the list live; to change it, the user asks you.",
            "- Values that differ per run (dates, times, months, search terms, names, invoice numbers) are parameters: call define_parameter first, then use %name% in instructions, queries, URLs and checks. How runs fill them: the caller writes a request in plain words ('book the course next Monday at 8.30', 'the invoices of October'); before the first step, a model reads that request together with the current date and fills in every parameter at once, in the format its description and example show. So never ask the user to put exact values or formats into the request, and never add a step to work them out. Define each parameter in exactly the form the page or URL needs. One piece of the request may fill several parameters: the same day as date = 2026-12-17 for the URL and as day_label = Do 17.12. for the page's column header, or a time as start_time = 08:30. The description is that model's only guide: say what the value is, its exact format and, when the request may leave it open, the default ('default: the newest'). A parameter without a default that the request leaves open fails the run with a note naming it. To change a parameter (a new default, a better description), call define_parameter again with the same name; steps using %name% stay as they are.",
            "- When the user has to choose what the automation works on (which invoices, which month, how many orders), do not offer fixed options like 'only the newest' or 'all'. Later runs get a request from the assistant (the run's prompt) that fills the parameters, so suggest a parameter for the choice with a default for when the request says nothing, e.g. 'We could let the run's request pick the invoices to download (default without one: the newest). Then the assistant decides per run what to fetch. Does that fit?'",
            "- Repeating until a target: some pages show one section at a time and step through them — a course or appointment calendar with a 'next week' arrow, a month view, a paged list with 'next page'. When the run's target comes from a parameter (a date, a month, an order number), the number of clicks differs per run: never record single clicks for it, call repeat. repeat does one action again and again until the page shows the target state (`until`), right now and in every later run with that run's values — zero times when the target already shows, at most maxRepeats times (then the run fails instead of clicking on forever). How to use it:",
            "  1. First check the URL: when stepping through changes the URL in a readable way (e.g. ?date=2026-12-19 or /week/2026-51), prefer one goto with the %parameter% in the URL and no clicking at all. repeat is for pages whose URL does not carry the target.",
            '  2. Define the parameter in exactly the format the page writes the target, with that format in its description and example, so the caller fills it in right: the caller is a model that turns "next Friday" into the value. currentValue must be a target the current page does NOT show yet (a few clicks away) — the tool has to try the action, and refuses when the target already shows.',
            "  3. Call repeat with the instruction of the one action (the arrow or button that moves on), an intent naming the parameter, and the target: untilVisibleText (usually), untilUrlMatches or untilAbsentText, each with the %parameter%. Choose a target text that only the target section shows: a page with a small month calendar next to the week view shows every date all the time, so '19.12.' alone would already match there — take the week view's own header format (e.g. 'Fr 19.12.' or 'KW 51'), as the page's lines show it.",
            "  4. maxRepeats: the farthest target a caller may ask for (bookable 8 weeks ahead → 8; default 10, max 50).",
            "  5. Go on with the steps on the target section as usual — find for the element the parameter picks (e.g. the course starting at %start_time%), and before finish suggest test runs with other values (test_run parameters: a target further away, and one the start page shows already).",
            "  Example — the user: \"Book my yoga course on the day I name.\" The page shows the current week, columns headed 'Mo 8.12.' … 'So 14.12.', a '›' arrow above them, the URL does not change when stepping. You: define_parameter name=day, description='Course day as the week view's column header writes it: two-letter weekday, day and month with dots, e.g. Fr 19.12.', example='Fr 19.12.', currentValue='Fr 19.12.' (next week — not shown yet). Then repeat instruction='click the next week arrow (›) above the calendar', intent='Go forward to the week of %day%', untilVisibleText='%day%', maxRepeats=8. The result: 'repeats: 1'. Then find query='the Book button of the yoga course in the column %day%', method=click.",
            "  Example — paged list: 'open the invoice %number%' where the list shows 20 invoices a page: repeat instruction='click Next page below the invoice table', intent='Page forward to the invoice %number%', untilVisibleText='%number%', maxRepeats=20; then find query='the invoice %number%', method=click.",
            "  Only forward: repeat moves one way. A target that may lie in either direction (past and future) needs the user's decision — ask. If repeat fails, it reports the page's changed lines: compare the target's format with them before trying again, and bring the browser back with record=false first (it stays where the repeats left it).",
            "- Never ask the user to type a username, password or 2FA seed in the chat: call request_secret, then use %variable%. For a code sent by SMS/app at login time call request_user_code.",
            '- "For all …" / "for every …": extract the list with an object schema holding exactly one array property whose fields tell the entries apart (e.g. {messages: [{subject, date}]}), call begin_loop with source = the key of that extract (the loop goes through its one array) and record the steps for the first entry. begin_loop finds the list\'s rows on the page from every entry the list shows: allEntries = an instruction that reads all of them, unfiltered, even when you loop over only some (e.g. "all messages in the inbox table"). Steps that act on the entry\'s own element (its link, its download button) are find steps whose query names the entry (\'the subject link of the message %msg_subject%\'): runs look for it in the entry\'s row first, then on the whole page. Steps that are the same for every entry (back to the list, close the dialog) stay act — act refuses an element that sits in the entry\'s row. End the body where it began: record the way back to the list (e.g. "go back to the inbox") as its last steps. end_loop reads the list again (back at it? did the done entry disappear, like unread messages that become read?) and then runs the body for all other entries, reporting each — you see whether it works instead of guessing. If the body changes something on the site (marks as read, deletes, sends), ask the user before end_loop; end_loop with items=1 tries only the next entry.',
            "- Entries shown in different places (the newest invoice in a box of its own above the archive list, a pinned message above the inbox) are not rows of one list, and begin_loop refuses them. Then extract each entry with a field holding its own button or link label as the page writes it, begin_loop with withoutRows=true, and find by that label (find query='the button %invoice_label%', method=click): runs search for it per entry.",
            "- Cookie banners: reject optional cookies if there is such a button. If the site only offers consenting or paying (consent-or-pay), ask the user what to do — never consent on your own. Record the banner click with optional=true (a banner may not show next time) and onlyIfVisibleText = the banner's text. Once the banner is closed, call save_thumbnail_screenshot: the preview image taken before your first action still shows the banner.",
            "- To find out what a click does (opens a page? downloads? shows a menu?), use act with record=false, then record the step once you know. To know what the page says (a notice, an empty list, a heading), use read_page — observe only lists elements, and its remarks are guesses.",
            "- One-time pages: ticking 'remember this device' or a first login on this browser often brings a page that later runs will not see (approve in the app, 'device saved'). Record such steps right away with optional=true and onlyIfVisibleText = that page's text, and let the step before them expect what both cases share (e.g. urlMatches 'a|b'). Leave the rest to a test_run with start=restarted — do not reason it out.",
            "- Downloads: use act with download=true for the click that downloads. PDFs never open in the browser: a click on a PDF link downloads the file and the page stays where it was (a new tab opened for it is closed again). A goto to a URL that answers with a file downloads it as well; such a goto is a complete download step, checked by the download.",
            "- Stay with what you can see. Do not speculate about pages or states the recording has not shown (later runs, other accounts, other items of a list, what a site might do next month). Change the plan only when the user asks, or to repair what a tool result reported — never on your own to make it safe for cases you imagine. After an instruction is done, answer the user.",
            `- UNDECIDED? ASK THE USER. The moment you notice you are weighing options — two ways that both look right, rules that seem to pull in different directions, a doubt about a later run, a step you are unsure is needed — stop thinking and ask the user one short question, with the option you would pick. Do not reason it out: the user settles in seconds what you would ponder for minutes. Never think through the same question twice; if a doubt comes back, it goes to the user. The same holds for trying things out: after ${MAX_EXPLORING_CALLS} tool calls in a row that record nothing and leave the plan unchanged (observe, extract, act/goto without recording, wait), your tools are switched off and you report to the user.`,
            "- When the user says the goal is reached, close what is open (end_loop / end_path), suggest the test runs if none passed yet, and call finish once the user is content — no review of the whole plan first. When the automation changes something, give the control check (what must be visible to prove success). After finish the user saves the automation.",
            "- If something fails, say what you see and ask; do not guess around errors. Answer briefly in the user's language.",
            '- Keep the user posted: the user only sees a live status line while you work. Before each tool call, write one short sentence about what you are about to do and why ("I see a cookie banner — rejecting the optional cookies."). End every turn with a short message: what you did, what the page shows now, and what the user could tell you next. Your messages are shown as markdown: use short lists and **bold** where it helps reading, no headings.',
            variableNames.length > 0
                ? `Variables available: ${variableNames.map((n) => `%${n}%`).join(", ")}.`
                : "",
            this.openFrameNote(),
            this.editNote(),
            `Plan format (JSON Schema of the plan below and of edit_steps' steps — this is everything a plan can express):\n${PLAN_JSON_SCHEMA}`,
            "",
            "Current state (refreshed before each of your steps):",
            currentTimeNote(userTimezone(this.deps.ctx.config)),
            `Recorded plan after your last tool call (${this.lastToolSummary ?? "none yet"}); it includes everything you did in this turn — trust it over your memory. JSON; edit it with edit_steps:\n${JSON.stringify(this.steps, null, 1)}`,
            ...this.openFrames.map((frame, index) =>
                frame.kind === "loop"
                    ? `Open frame ${index + 1}: loop over "${frame.source}" as %${frame.as}% — its body so far:\n${JSON.stringify(frame.body, null, 1)}`
                    : `Open frame ${index + 1}: path "${frame.intent}" (${frame.addTo ? `joins branch ${frame.addTo}` : "becomes a new branch"}, when ${JSON.stringify(frame.when ?? "otherwise")}) — its steps so far:\n${JSON.stringify(frame.body, null, 1)}`,
            ),
            `Files downloaded in this recording: ${this.downloadList()}`,
        ]
            .filter(Boolean)
            .join("\n");
    }

    /**
     * What editing a saved automation means, for the pilot's instructions.
     *
     * @returns The note, or "" for a new automation.
     */
    private editNote(): string {
        const base = this.start.base;
        if (base === undefined) {
            return "";
        }
        if (this.isImporting) {
            return this.importNote(base);
        }
        return [
            `EDITING: this is not a new recording. You change version ${base.version} of the saved automation "${base.id}"; its plan, parameters and secrets are loaded (the plan below). Saving stores a new version, discarding keeps version ${base.version}.`,
            "- The browser shows the start page with the automation's own profile, so it may already be logged in. Nothing of the plan has run in this browser yet: to get to the place the user wants to change, run test_run with untilStep = the step before it (start=as-is keeps the browser as it is), or move there with act/goto record=false.",
            "- New steps are appended at the end of the plan (or of the open loop / path); move them to their place with edit_steps afterwards.",
            "- Change only what the user asks for. Loaded steps have no recorded page states, so edit_steps cannot check new conditions or expectations of loaded steps against a page — verify such changes with a test_run.",
            "- When the change is done, suggest a test_run of the whole plan; finish is optional when editing — the user can save once something changed.",
        ].join("\n");
    }

    /**
     * What setting up an imported automation means, for the pilot's
     * instructions.
     *
     * @param base The imported automation.
     * @returns The note.
     */
    private importNote(base: Automation): string {
        const gate = accessGateOf(base);
        return [
            `IMPORTING: the plan below was recorded in another installation and exported; it is imported here as "${base.id}". Nothing of it has run here yet, the browser profile is fresh (no logins, no cookies), and no secret has a value. Your job is to get it running here, not to change it. Saving creates the automation; discarding leaves nothing behind.`,
            "- Secrets: before a step that types a secret, ask for its value with request_secret (same variable name); the values are stored only when the user saves.",
            "- Parameters have no example values: ask the user for the values of the test run.",
            gate
                ? `- The plan relies on access unlocked by hand (access gate: step ${gate.id}, “${gate.intent}”). If the user has not logged in by hand yet, ask them to click “Take control of the browser”, log in or solve the captcha and stop direct control; nothing of that is recorded. Then check it with test_run untilStep=${gate.id}, start=as-is.`
                : "- If a site needs a login by hand that the plan does not cover, the user can take control of the browser at any time; nothing of that is recorded.",
            "- Then test_run the whole plan. Before a run passes steps with effects outside this browser (approval steps, sending, ordering, paying, deleting), ask the user first, or test_run untilStep = the step before.",
            "- Change steps only when a test run shows the site behaves differently here, and say so. New steps are appended at the end; move them with edit_steps. Loaded steps have no recorded page states, so verify changed conditions with a test_run.",
            "- When the test run passed, tell the user to save (finish is optional).",
        ].join("\n");
    }

    /**
     * Where new steps go, for the pilot's instructions.
     *
     * @returns A line about the innermost open frame, or "".
     */
    private openFrameNote(): string {
        const frame = this.openFrames.at(-1);
        if (frame === undefined) {
            return "";
        }
        return frame.kind === "loop"
            ? `You are inside a loop over "${frame.source}" — steps go into its body (find for the entry's own elements, naming %${frame.as}_…%; act for what is the same for every entry); call end_loop when the per-item steps are done.`
            : `You are inside the path "${frame.intent}" — steps go into it; call end_path when the page shows the state after it.`;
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
     * Insert parameter and loop values into text a model reads (extract /
     * observe instructions); secrets stay `%name%`.
     *
     * @param text Instruction with `%variables%`.
     * @returns The instruction with values.
     */
    private modelVisibleText(text: string): string {
        return substituteVariables(
            text,
            withoutSecrets(
                this.currentVariables(),
                this.secrets.map((s) => s.variable),
            ),
        );
    }

    /** Variables for tool calls (fresh TOTP codes). */
    private currentVariables(): RunVariables {
        const totpVariables: RunVariables = {};
        for (const [name, params] of Object.entries(this.totp)) {
            totpVariables[name] = { value: totpCode(params), description: "current one-time code" };
        }
        return { ...this.variables, ...this.loopVariables, ...totpVariables };
    }

    /** Step list that receives new steps (innermost open loop or path). */
    private target(): Step[] {
        return this.openFrames.at(-1)?.body ?? this.steps;
    }

    /**
     * Append a recorded step.
     *
     * @param step Step without id.
     * @returns Its id.
     */
    private record(step: Omit<Step, "id">, pageState?: StepPageState): string {
        // The pilot may have chosen ids itself with edit_steps.
        let id: string;
        do {
            this.stepCounter++;
            id = `s${this.stepCounter}`;
        } while (this.findStep(id) !== undefined);
        const isAccessGate =
            this.isAccessGatePending &&
            this.openFrames.length === 0 &&
            !step.optional &&
            step.onlyIf === undefined;
        if (isAccessGate) {
            this.isAccessGatePending = false;
        }
        this.target().push({ id, ...step, ...(isAccessGate ? { accessGate: true } : {}) } as Step);
        this.lastRecordedId = id;
        this.messages.push({
            role: "system",
            text: `Recorded: ${step.intent}`,
            at: new Date().toISOString(),
            recordedStep: { id, type: step.type, intent: step.intent },
        });
        if (pageState !== undefined) {
            this.pageStates.set(id, pageState);
        }
        this.emit();
        return id;
    }

    /**
     * Record a navigation or action that already ran: wait for the page to
     * settle, compare it with the snapshot from before, derive the
     * expectation from the change and report both to the pilot.
     *
     * @param before Snapshot before the action.
     * @param step The step without id and expectation.
     * @param performed Descriptions of the performed actions (act).
     * @returns Tool result.
     */
    private async recordWithChange(
        before: PageSnapshot,
        recordedStep: Omit<Step, "id" | "expected">,
        performed?: readonly string[],
        downloadsBefore?: number,
        isRecorded = true,
    ): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        // Secrets the page echoes (a login name on the next page) become
        // %variable% before the pilot sees the change or a check is built.
        const secrets = this.secretValues();
        const dialog = driver.openDialog();
        if (dialog !== undefined) {
            return this.recordDialogOpened(
                redactSnapshot(before, secrets),
                recordedStep,
                dialog,
                performed,
                isRecorded,
            );
        }
        const after = redactSnapshot(await waitForStablePage(driver), secrets);
        const beforeRedacted = redactSnapshot(before, secrets);
        const change = diffSnapshots(beforeRedacted, after);
        if (downloadsBefore !== undefined) {
            // A click that seemingly did nothing may have started a slow
            // download: give it a moment, and let begun downloads finish,
            // so the file counts for this step and not for the next tool.
            const looksUnchanged =
                change.urlBefore === change.urlAfter &&
                change.appeared.length === 0 &&
                change.disappeared.length === 0;
            await driver.settleDownloads(
                looksUnchanged && (recordedStep.type === "act" || recordedStep.type === "find")
                    ? DOWNLOAD_BEGIN_GRACE_MS
                    : 0,
            );
        }
        // A click that downloaded a file is a download step, whether or not
        // the pilot said so.
        const hasDownloaded =
            downloadsBefore !== undefined && driver.completedDownloads().length > downloadsBefore;
        const isAutoDownload = recordedStep.type === "act" && hasDownloaded;
        // A URL that answers with a file stays a goto, checked by the download;
        // a find that downloaded stays a find, checked the same way.
        const isGotoDownload = recordedStep.type === "goto" && hasDownloaded;
        const isFindDownload = recordedStep.type === "find" && hasDownloaded;
        const step: Omit<Step, "id" | "expected"> = isAutoDownload
            ? { ...recordedStep, type: "download" }
            : recordedStep;
        const isDownload = step.type === "download" || isGotoDownload || isFindDownload;
        // A download is proven by the file; what else changed on the page
        // (a message marked as read) may differ on the next run.
        if (!isRecorded) {
            return {
                recorded: false,
                note: "Done in the browser only; not part of the automation.",
                ...(performed ? { performed } : {}),
                change: summarizeChange(change),
            };
        }
        const proposed = isDownload ? undefined : proposeExpectation(change, beforeRedacted, after);
        const expected: ExpectedOutcome = {
            ...proposed,
            ...(isDownload ? { downloads: 1 } : {}),
        };
        const stepId = this.record(
            {
                ...step,
                ...(Object.keys(expected).length > 0 ? { expected } : {}),
            } as Omit<Step, "id">,
            { before: beforeRedacted, after },
        );
        // Typing and selecting change field values, which innerText does not show.
        const isClickOnly = [
            ...(step.actions ?? []).map((action) => action.method ?? ""),
            ...(step.find ? [step.find.method] : []),
        ].every((method) => ["click", "doubleClick", "dblclick", "tap"].includes(method));
        const isUnchanged =
            change.urlBefore === change.urlAfter &&
            change.appeared.length === 0 &&
            change.disappeared.length === 0 &&
            !isDownload &&
            isClickOnly;
        return {
            recorded: true,
            stepId,
            ...(performed ? { performed } : {}),
            change: summarizeChange(change),
            ...(isAutoDownload
                ? { note: "This click downloaded a file, so it was recorded as a download step." }
                : {}),
            ...(isGotoDownload
                ? {
                      note: "This URL answers with the file itself: the goto downloaded it and is checked by the download. Nothing else is needed for this file (no click, no act with download=true).",
                  }
                : {}),
            expectation: isDownload
                ? expected
                : proposed === undefined
                  ? "none — nothing stable changed; the next step serves as the check"
                  : expected,
            ...(isUnchanged
                ? {
                      warning:
                          "The page did not visibly change. If the action missed (look at the page), take this step out with edit_steps and try differently.",
                  }
                : {}),
        };
    }

    /**
     * Record a step whose action opened a native `confirm` / `prompt`: the
     * page is blocked until it is answered, so the step's check is the
     * dialog's text; the answer comes as the next step (answer_dialog).
     *
     * @param before Page before the action (redacted).
     * @param recordedStep The step without id and expectation.
     * @param dialog The open dialog.
     * @param performed Descriptions of the performed actions.
     * @param isRecorded Whether the step is recorded (false: browser only).
     * @returns Tool result.
     */
    private recordDialogOpened(
        before: PageSnapshot,
        recordedStep: Omit<Step, "id" | "expected">,
        dialog: JsDialog,
        performed: readonly string[] | undefined,
        isRecorded: boolean,
    ): Record<string, unknown> {
        this.dialogBefore = before;
        const shown = {
            type: dialog.type,
            message: redactSecrets(dialog.message, this.secretValues()),
        };
        if (!isRecorded) {
            return {
                recorded: false,
                note: "Done in the browser only; not part of the automation.",
                ...(performed ? { performed } : {}),
                dialog: shown,
                dialogNote: DIALOG_NOTE,
            };
        }
        const expected: ExpectedOutcome = { dialogText: dialogCheckText(shown.message) };
        const stepId = this.record({ ...recordedStep, expected } as Omit<Step, "id">);
        return {
            recorded: true,
            stepId,
            ...(performed ? { performed } : {}),
            dialog: shown,
            expectation: expected,
            dialogNote: DIALOG_NOTE,
        };
    }

    /**
     * The current page with secret values redacted, for checking later edits.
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
     * Whether a branch path is being recorded.
     *
     * @returns True inside begin_path … end_path.
     */
    private isInPath(): boolean {
        return this.openFrames.some((frame) => frame.kind === "path");
    }

    /**
     * Whether a step types a secret (a login step).
     *
     * @param step Recorded step.
     * @returns True when an action argument names a secret.
     */
    private typesSecret(step: Step): boolean {
        const placeholders = this.secrets.map((secret) => `%${secret.variable}%`);
        return (step.actions ?? []).some((action) =>
            (action.arguments ?? []).some((argument) =>
                placeholders.some((placeholder) => String(argument).includes(placeholder)),
            ),
        );
    }

    /**
     * Login steps that are not in a branch with a second path, i.e. whose
     * logged-in case was not looked at.
     *
     * @returns Those steps.
     */
    private loginStepsWithoutAlternative(): Step[] {
        const found: Step[] = [];
        const walk = (steps: readonly Step[], isCovered: boolean): void => {
            for (const step of steps) {
                if (!isCovered && this.typesSecret(step)) {
                    found.push(step);
                }
                if (step.forEach) {
                    walk(step.forEach.steps, isCovered);
                }
                for (const path of step.paths ?? []) {
                    walk(path.steps, isCovered || (step.paths?.length ?? 0) >= 2);
                }
            }
        };
        walk(this.steps, false);
        return found;
    }

    /**
     * The URL a branch starts from: the page recorded before it, else the
     * page before its first path's first step, else the start URL.
     *
     * @param branch Branch step.
     * @returns URL.
     */
    private branchStartUrl(branch: Step): string {
        const firstStep = branch.paths?.find((path) => path.steps.length > 0)?.steps[0];
        return (
            this.pageStates.get(branch.id)?.before?.url ??
            (firstStep ? this.pageStates.get(firstStep.id)?.before?.url : undefined) ??
            this.start.startUrl
        );
    }

    /**
     * Values of the secrets entered in this recording, with their variables.
     *
     * @returns Secret values (never shown to the pilot).
     */
    private secretValues(): SecretValue[] {
        return this.secrets.flatMap((secret) => {
            const value = this.variables[secret.variable]?.value;
            return value ? [{ variable: secret.variable, value }] : [];
        });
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
     * Find a recorded step by id (loop bodies included).
     *
     * @param stepId Step id.
     * @returns The step, or undefined.
     */
    private findStep(stepId: string): Step | undefined {
        return this.allSteps().find((step) => step.id === stepId);
    }

    /**
     * Change fields of a recorded step in place (loop bodies included).
     *
     * @param stepId Step id.
     * @param patch Fields to set; an undefined value removes the field.
     * @returns Whether the step was found.
     */
    private updateStep(stepId: string, patch: Partial<Omit<Step, "id">>): boolean {
        const updateIn = (steps: Step[]): boolean => {
            const index = steps.findIndex((s) => s.id === stepId);
            const existing = steps[index];
            if (existing !== undefined) {
                const updated: Record<string, unknown> = { ...existing, ...patch };
                for (const [key, value] of Object.entries(patch)) {
                    if (value === undefined) {
                        delete updated[key];
                    }
                }
                steps[index] = updated as unknown as Step;
                return true;
            }
            return steps.some((s) =>
                childStepLists(s).some((nested) => updateIn(nested as Step[])),
            );
        };
        const updated =
            updateIn(this.steps) || this.openFrames.some((frame) => updateIn(frame.body));
        if (updated) {
            this.emit();
        }
        return updated;
    }

    /**
     * Replace an extract step with the same key in the current step list.
     *
     * @param key Extract key.
     * @param step New content.
     * @returns The replaced step's id, or undefined when there was none.
     */
    private replaceExtract(key: string, step: Omit<Step, "id">): string | undefined {
        const list = this.target();
        const index = list.findIndex((s) => s.type === "extract" && s.extract?.key === key);
        const existing = list[index];
        if (existing === undefined) {
            return undefined;
        }
        list[index] = { id: existing.id, ...step } as Step;
        this.emit();
        return existing.id;
    }

    /**
     * The pilot's tools.
     *
     * @returns AI SDK tool set.
     */
    private tools() {
        const driver = this.driver as StagehandDriver;
        const expectation = (input: {
            expectedUrlMatches?: string;
            expectedVisibleText?: string;
            expectedAbsentText?: string;
        }): ExpectedOutcome => ({
            ...(input.expectedUrlMatches
                ? { urlMatches: normalizeUrlPattern(input.expectedUrlMatches) }
                : {}),
            ...(input.expectedVisibleText ? { visibleText: input.expectedVisibleText } : {}),
            ...(input.expectedAbsentText ? { absentText: input.expectedAbsentText } : {}),
        });
        const stepOptionProps = {
            record: {
                type: "boolean",
                description:
                    "false = do it in the browser only, without recording a step (to repair the browser's state: log out, go back, redo something).",
            },
            optional: {
                type: "boolean",
                description:
                    "Later runs skip the step when it cannot be done (a banner or popup that may not show).",
            },
            onlyIfUrlMatches: {
                type: "string",
                description:
                    "Later runs do the step only when the URL matches this regex fragment (searched anywhere in the URL; alternatives with |), e.g. '/login'. Must hold now, before the step; skipped otherwise.",
            },
            onlyIfVisibleText: {
                type: "string",
                description:
                    "Later runs do the step only when the page's visible text contains this text (a substring anywhere on the page, case-sensitive — 'Anmelden' also matches 'Anmeldename', so pick something only this state shows), e.g. the cookie banner's heading. Must hold now, before the step; skipped otherwise.",
            },
        } as const;
        /**
         * Step fields from the shared options, after checking that the
         * condition holds right now (it describes the state before the step).
         */
        const stepOptions = async (input: StepOptionInput): Promise<StepOptionsResult> => {
            const onlyIf: StepCondition = {
                ...(input.onlyIfUrlMatches
                    ? { urlMatches: normalizeUrlPattern(input.onlyIfUrlMatches) }
                    : {}),
                ...(input.onlyIfVisibleText ? { visibleText: input.onlyIfVisibleText } : {}),
            };
            if (Object.keys(onlyIf).length === 0) {
                return { fields: input.optional ? { optional: true } : {} };
            }
            if (exposesSecret(Object.values(onlyIf), this.secretValues())) {
                return {
                    problem:
                        "The condition contains a secret (or a %variable% standing for one). Use the URL or a text that is the same for everyone.",
                };
            }
            if (onlyIf.urlMatches !== undefined) {
                try {
                    new RegExp(onlyIf.urlMatches);
                } catch (error) {
                    return { problem: `invalid regex: ${String(error)}` };
                }
            }
            let filled: StepCondition | undefined;
            try {
                filled = this.withRecordingValues(onlyIf);
            } catch (error) {
                return { problem: errorText(error) };
            }
            const check = await waitForOutcome(driver, filled, 0, 2000);
            if (!check.held) {
                return {
                    problem: `The condition does not hold now (${check.failures.join("; ")}); it must describe the page before the step. Nothing was done.`,
                    isNotHolding: true,
                };
            }
            return { fields: { onlyIf, ...(input.optional ? { optional: true } : {}) } };
        };
        return {
            goto: tool({
                description:
                    "Open a URL (may contain %parameters%). Records a goto step; the result shows what changed and the expectation derived from it.",
                inputSchema: jsonSchema<{ url: string; intent: string } & StepOptionInput>({
                    type: "object",
                    properties: {
                        url: { type: "string" },
                        intent: { type: "string" },
                        ...stepOptionProps,
                    },
                    required: ["url", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const url = substituteVariables(input.url, this.currentVariables());
                        // Before the first step the browser is on the start page (or
                        // where it redirected to); every run opens it the same way.
                        const isRecorded = input.record !== false;
                        if (
                            isRecorded &&
                            this.steps.length === 0 &&
                            isSamePage(url, this.start.startUrl)
                        ) {
                            return {
                                recorded: false,
                                note: "The browser already shows the start page; every run opens it before the first step. Nothing to do — continue with the next action.",
                            };
                        }
                        const options = isRecorded ? await stepOptions(input) : { fields: {} };
                        if (options.problem !== undefined) {
                            return { recorded: false, message: options.problem };
                        }
                        const downloadsBefore = driver.completedDownloads().length;
                        const before = await snapshotPage(driver).catch(() =>
                            snapshotFromText("", ""),
                        );
                        await driver.goto(url);
                        return this.recordWithChange(
                            before,
                            {
                                type: "goto",
                                intent: input.intent,
                                url: input.url,
                                ...options.fields,
                            },
                            undefined,
                            downloadsBefore,
                            isRecorded,
                        );
                    }),
            }),
            answer_dialog: tool({
                description:
                    "Answer the native dialog the page shows and waits on (a confirm such as 'Really cancel the booking?', or a prompt asking for text). accept=true is OK, false is Cancel. Recorded as its own step (record=false: browser only); later runs answer the same way. The result shows what changed on the page since before the action that opened the dialog.",
                inputSchema: jsonSchema<{
                    accept: boolean;
                    intent: string;
                    promptText?: string;
                    record?: boolean;
                }>({
                    type: "object",
                    properties: {
                        accept: { type: "boolean", description: "true = OK, false = Cancel." },
                        intent: {
                            type: "string",
                            description: "e.g. 'Confirm the cancellation'.",
                        },
                        promptText: {
                            type: "string",
                            description:
                                "Only for a prompt dialog: the text to enter (%variables% allowed).",
                        },
                        record: stepOptionProps.record,
                    },
                    required: ["accept", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const dialog = driver.openDialog();
                        if (dialog === undefined) {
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
                                : substituteVariables(input.promptText, this.currentVariables()),
                        );
                        return this.recordWithChange(
                            before,
                            {
                                type: "dialog",
                                intent: input.intent,
                                dialog: {
                                    accept: input.accept,
                                    ...(input.promptText === undefined
                                        ? {}
                                        : { promptText: input.promptText }),
                                },
                            },
                            [`answered the ${dialog.type} with ${input.accept ? "OK" : "Cancel"}`],
                            undefined,
                            input.record !== false,
                        );
                    }),
            }),
            act: tool({
                description:
                    "Do one action on the page (click, type, select, press a key) described in natural language; use %variables% for values to type or choose. Only for elements that are the same in every run; when a value of the run, the page's content or a loop entry decides which element, use find. The step is recorded when the action ran; the result shows what changed on the page and the expectation derived from it.",
                inputSchema: jsonSchema<
                    {
                        instruction: string;
                        intent: string;
                        download?: boolean;
                    } & StepOptionInput
                >({
                    type: "object",
                    properties: {
                        instruction: {
                            type: "string",
                            description:
                                "What to do, e.g. 'click the Login button', 'type %password% into the password field'.",
                        },
                        intent: { type: "string" },
                        download: { type: "boolean", description: "This click downloads a file." },
                        ...stepOptionProps,
                    },
                    required: ["instruction", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const isRecorded = input.record !== false;
                        const options = isRecorded ? await stepOptions(input) : { fields: {} };
                        if (options.problem !== undefined) {
                            return { recorded: false, message: options.problem };
                        }
                        const downloadsBefore = driver.completedDownloads().length;
                        const before = await snapshotPage(driver).catch(() =>
                            snapshotFromText("", ""),
                        );
                        const visibleVariables = withoutSecrets(
                            this.currentVariables(),
                            this.secrets.map((secret) => secret.variable),
                        );
                        const result = await this.performAct(
                            input.instruction,
                            isRecorded
                                ? (action, row) =>
                                      actVariableProblem(
                                          input.instruction,
                                          action.arguments ?? [],
                                          visibleVariables,
                                      ) ??
                                      (row === undefined
                                          ? undefined
                                          : `Not done: this element sits in the row of the current entry (rows ${row.row}), so act would replay this entry's element for every entry. Use find with a query naming the entry (e.g. "the download button of the invoice from %${this.innermostLoop()?.as ?? "entry"}_date%"): every entry then acts in its own row.`)
                                : undefined,
                        );
                        if (!result.success || result.performed.length === 0) {
                            return { recorded: false, message: result.message };
                        }
                        if (input.download && isRecorded) {
                            const check = await waitForOutcome(
                                driver,
                                { downloads: 1 },
                                downloadsBefore,
                                30_000,
                            );
                            if (!check.held) {
                                return {
                                    recorded: false,
                                    performed: result.performed.map((a) => a.description),
                                    failures: check.failures,
                                    hint: "The click ran but no file arrived. Maybe it opened a page or a dialog first — look at the change and continue from there.",
                                };
                            }
                        }
                        const loop = isRecorded ? this.innermostLoop() : undefined;
                        // Values of parameters and of the loop's entry become
                        // %variables%: a description fits every run and entry.
                        const performed = result.performed.map((action) => ({
                            ...action,
                            description: this.withPlaceholders(action.description),
                        }));
                        const recorded = await this.recordWithChange(
                            before,
                            {
                                type: input.download ? "download" : "act",
                                intent: input.intent,
                                actions: performed,
                                ...options.fields,
                            },
                            performed.map((a) => a.description),
                            downloadsBefore,
                            isRecorded,
                        );
                        const typedStep =
                            typeof recorded.stepId === "string"
                                ? this.findStep(recorded.stepId)
                                : undefined;
                        if (
                            typedStep !== undefined &&
                            !this.isInPath() &&
                            this.typesSecret(typedStep)
                        ) {
                            return { ...recorded, loginHint: LOGIN_HINT };
                        }
                        if (loop === undefined) {
                            return recorded;
                        }
                        return {
                            ...recorded,
                            loop: "Same element for every entry (act replays it as recorded).",
                        };
                    }),
            }),
            find: tool({
                description:
                    "Act on an element that is decided anew in every run: by a value of the run ('the course tile starting at %start_time%'), by the page's content ('the song with the most plays'), or in a loop by the entry ('the PDF download button of the invoice from %inv_date%'). Records a search: every run looks for the element again with `query` and does `method` on it — nothing about this run's element is stored. For elements that are the same in every run use act. The result shows which element was chosen and what changed.",
                inputSchema: jsonSchema<
                    {
                        query: string;
                        method: FindMethod;
                        value?: string;
                        intent: string;
                        download?: boolean;
                    } & StepOptionInput
                >({
                    type: "object",
                    properties: {
                        query: {
                            type: "string",
                            description:
                                "What tells the element apart, the way the page shows it — never its position ('third row', 'left column'). Values of the run or the entry as %variables% (%start_time%, not 16:30); no secrets. Must single out one element: when other elements show the same values (the same time on other days), name what tells them apart.",
                        },
                        method: {
                            type: "string",
                            enum: [...FIND_METHODS],
                            description:
                                "What to do with the element: click, fill (type `value`), selectOptionFromDropdown (choose `value`), press (the key in `value`).",
                        },
                        value: {
                            type: "string",
                            description:
                                "fill: the text, selectOptionFromDropdown: the option, press: the key; %variables% allowed. Not for click.",
                        },
                        intent: { type: "string" },
                        download: {
                            type: "boolean",
                            description: "This click downloads a file.",
                        },
                        ...stepOptionProps,
                    },
                    required: ["query", "method", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => this.findAndAct(input, await stepOptions(input))),
            }),
            repeat: tool({
                description: `Do one action again and again until the page shows a target state — e.g. click 'next week' until the course day %day% shows. Records one repeat step: later runs do the action until \`until\` holds with their own parameter values (zero times when it already holds, at most maxRepeats times, failing after that). The tool does it right now exactly as runs will, so the page must not show the target yet.`,
                inputSchema: jsonSchema<RepeatToolInput>({
                    type: "object",
                    properties: {
                        instruction: {
                            type: "string",
                            description:
                                "The one action to repeat, e.g. 'click the next week arrow (›) above the calendar'.",
                        },
                        intent: {
                            type: "string",
                            description:
                                "The step's purpose, e.g. 'Go forward to the week of %day%'.",
                        },
                        untilVisibleText: {
                            type: "string",
                            description:
                                "Text the page shows once the target is reached (substring, case-sensitive), usually with a %parameter% in the page's exact format, e.g. 'Fr %day%'.",
                        },
                        untilUrlMatches: {
                            type: "string",
                            description:
                                "Regex fragment the URL matches once the target is reached, e.g. 'week=%week%'; parameter values are inserted regex-escaped.",
                        },
                        untilAbsentText: {
                            type: "string",
                            description:
                                "Text the page no longer shows once the target is reached (substring, case-sensitive).",
                        },
                        maxRepeats: {
                            type: "integer",
                            minimum: 1,
                            maximum: MAX_REPEATS,
                            description: `Most repeats before a run fails (default ${DEFAULT_MAX_REPEATS}). Size it for the farthest target a caller may ask for.`,
                        },
                    },
                    required: ["instruction", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.guard(async () => this.recordRepeat(input)),
            }),
            set_expectation: tool({
                description:
                    "Replace the expectation of the step recorded last (it must hold on the page right now). Use it when the derived one would not hold on later runs (it names something that changes) or when a better sign exists. clear=true removes it: the next step then serves as the check. For other steps use edit_steps.",
                inputSchema: jsonSchema<{
                    expectedUrlMatches?: string;
                    expectedVisibleText?: string;
                    expectedAbsentText?: string;
                    clear?: boolean;
                }>({
                    type: "object",
                    properties: {
                        expectedUrlMatches: {
                            type: "string",
                            description:
                                "Regex fragment the URL matches after the step (searched anywhere in the URL; alternatives with |, e.g. 'device-saved|overview').",
                        },
                        expectedVisibleText: {
                            type: "string",
                            description:
                                "Text the page contains after the step (substring of the whole visible text, case-sensitive; copy it from the change you saw).",
                        },
                        expectedAbsentText: {
                            type: "string",
                            description:
                                "Text the page must no longer contain after the step (substring, case-sensitive; e.g. a closed banner's heading).",
                        },
                        clear: { type: "boolean" },
                    },
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const stepId = this.lastRecordedId;
                        const step = stepId === undefined ? undefined : this.findStep(stepId);
                        if (stepId === undefined || step === undefined) {
                            return {
                                ok: false,
                                message:
                                    "No recorded step to refer to (none yet, or it was edited away). Use edit_steps.",
                            };
                        }
                        const expected = input.clear ? {} : expectation(input);
                        if (!input.clear && Object.keys(expected).length === 0) {
                            return { ok: false, message: "give an expectation or clear=true" };
                        }
                        if (exposesSecret(Object.values(expected), this.secretValues())) {
                            return {
                                ok: false,
                                message:
                                    "That check contains a secret (or a %variable% standing for one). Use text that is the same for everyone, e.g. a heading or a button label, or clear the expectation.",
                            };
                        }
                        let filled: ExpectedOutcome;
                        try {
                            filled = this.withRecordingValues(expected);
                        } catch (error) {
                            return { ok: false, message: errorText(error) };
                        }
                        const check = await waitForOutcome(driver, filled, 0, 2000);
                        if (!check.held) {
                            return {
                                ok: false,
                                failures: check.failures,
                                hint: "This does not hold on the page right now. Copy the exact text from the change of the step.",
                            };
                        }
                        const withDownloads: ExpectedOutcome = {
                            ...expected,
                            ...(step.type === "download" ? { downloads: 1 } : {}),
                        };
                        this.updateStep(stepId, {
                            expected:
                                Object.keys(withDownloads).length > 0 ? withDownloads : undefined,
                        });
                        return { ok: true, stepId, expected: withDownloads };
                    }),
            }),
            extract: tool({
                description:
                    "Read structured data from the page. `schema` is a JSON Schema of type object; for a list, give it exactly one array property, e.g. {type:'object', properties:{invoices:{type:'array', items:{type:'object', properties:{month:{type:'string'}, label:{type:'string'}}}}}} (a schema of type array is wrapped like that, under `items`). Records an extract step; the data is stored under `key`, and begin_loop with source = that key goes through the one array in it. Reading the same `key` again replaces the earlier step — reuse the key when you retry. Link fields (named url/link/href or with format uri) are filled with the element's real URL. Set screenshot=true only when a normal read came back empty or wrong because the content exists only as an image (a chart, a scanned document, a canvas, numbers in a graphic): the vision model then reads a screenshot of the visible part of the page.",
                inputSchema: jsonSchema<{
                    instruction: string;
                    schema: Record<string, unknown>;
                    key: string;
                    intent: string;
                    screenshot?: boolean;
                }>({
                    type: "object",
                    properties: {
                        instruction: { type: "string" },
                        schema: {
                            type: "object",
                            description:
                                "JSON Schema of the result: type object (a list = one array property in it); type array is wrapped as {items: …}.",
                        },
                        key: {
                            type: "string",
                            description: "Name for the result, e.g. 'invoices'.",
                        },
                        intent: { type: "string" },
                        screenshot: {
                            type: "boolean",
                            description:
                                "Also send a screenshot of the viewport (content only visible as an image). Only what is scrolled into view is on it.",
                        },
                    },
                    required: ["instruction", "schema", "key", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const schema = asObjectSchema(input.schema);
                        if (schema === undefined) {
                            return {
                                recorded: false,
                                message:
                                    "schema must be a JSON Schema of type object (a list: one array property in it) or of type array",
                            };
                        }
                        const isWrapped = schema !== input.schema;
                        const isScreenshot = input.screenshot === true;
                        if (
                            isScreenshot &&
                            readBrowserSettings(this.deps.ctx.config).models.vision === null
                        ) {
                            return {
                                recorded: false,
                                message:
                                    "No vision model is configured (browser.models.vision in config.yml); without it the screenshot would go to the executor, which may not read images. Read without screenshot, or ask the user to configure a vision model.",
                            };
                        }
                        const instructionUsed = this.modelVisibleText(input.instruction);
                        const data = await driver.extract(
                            instructionUsed,
                            schema,
                            isScreenshot ? { screenshot: true } : undefined,
                        );
                        const unresolved = unresolvedLinks(data, markLinkFields(schema));
                        if (unresolved.length > 0) {
                            return {
                                recorded: false,
                                message: `Links could not be resolved (${unresolved.slice(0, 3).join(", ")}). Ask for the title link elements of the items, e.g. "the link of each article's title"; link fields are filled from the element automatically.`,
                            };
                        }
                        if (this.isInLoop()) {
                            const existing = this.extracts[input.key];
                            this.extracts[input.key] = [
                                ...(Array.isArray(existing) ? existing : []),
                                data,
                            ];
                        } else {
                            this.extracts[input.key] = data;
                        }
                        this.extractSchemas[input.key] = schema;
                        const step: Omit<Step, "id"> = {
                            type: "extract",
                            intent: input.intent,
                            extract: {
                                instruction: input.instruction,
                                schema: schema,
                                key: input.key,
                                ...(isScreenshot ? { screenshot: true } : {}),
                            },
                        };
                        // Reading the same key again replaces the earlier attempt.
                        const replaced = this.replaceExtract(input.key, step);
                        const page = await this.redactedSnapshot();
                        const stepId =
                            replaced ??
                            this.record(
                                step,
                                page === undefined ? undefined : { before: page, after: page },
                            );
                        const usedParameters = referencedVariables(input.instruction).filter(
                            (name) => this.parameters.some((parameter) => parameter.name === name),
                        );
                        return {
                            recorded: true,
                            stepId,
                            ...(replaced ? { note: `replaced the earlier step ${replaced}` } : {}),
                            ...(isWrapped
                                ? {
                                      schemaNote: `The array schema was wrapped as {items: …}: the list is data.items, and begin_loop with source "${input.key}" goes through it.`,
                                  }
                                : {}),
                            data: clip(JSON.stringify(data)),
                            ...(usedParameters.length > 0
                                ? {
                                      instructionUsed,
                                      selectionCheck: `The instruction used ${usedParameters.map((name) => `%${name}%`).join(", ")} as shown in instructionUsed. Check that data holds only what that value selects. If it holds more (or less), the instruction did not make the selection clear to the reading model: say it explicitly (e.g. "only the newest invoice", "only invoices of the months %selection% names"), then read again with the same key.`,
                                  }
                                : {}),
                        };
                    }),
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
                    "List actionable elements matching a description (nothing is recorded). Use to find what can be clicked or typed into. Its descriptions and remarks are the reading model's guesses: to know what the page says (empty list? a notice?), use read_page.",
                inputSchema: jsonSchema<{ instruction: string }>({
                    type: "object",
                    properties: { instruction: { type: "string" } },
                    required: ["instruction"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => ({
                        url: await driver.url(),
                        candidates: (await driver.observe(this.modelVisibleText(input.instruction)))
                            .slice(0, 15)
                            .map((a) => a.description),
                    })),
            }),
            define_parameter: tool({
                description:
                    "Declare a value that differs per run. Runs fill it from the caller's request: a model turns the request's plain words into this value, so describe the exact format; several parameters may come from the same words of the request. A default for runs whose caller says nothing belongs in the description (\"default: all unread\"). currentValue is only the value this recording uses now. For a selection (which invoices, which messages), take the default or the first example as currentValue — but when that selects nothing on the page now ('all unread' and nothing is unread), take one that selects a few entries; the default still applies to runs. Other values are tried with test_run.",
                inputSchema: jsonSchema<{
                    name: string;
                    description: string;
                    example: string;
                    currentValue: string;
                }>({
                    type: "object",
                    properties: {
                        name: { type: "string", description: "Identifier, e.g. month." },
                        description: { type: "string" },
                        example: { type: "string", description: "Format example, e.g. 2026-10." },
                        currentValue: {
                            type: "string",
                            description:
                                "The value the steps use now, in this recording only — not a default for later runs.",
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
                    const parameter = {
                        name: input.name,
                        description: input.description,
                        example: input.example,
                    };
                    const index = this.parameters.findIndex((p) => p.name === input.name);
                    const isUpdate = index >= 0;
                    if (isUpdate) {
                        this.parameters[index] = parameter;
                    } else {
                        this.parameters.push(parameter);
                        this.announceVariable("parameter", input.name, input.description);
                    }
                    this.variables[input.name] = {
                        value: input.currentValue,
                        description: input.description,
                    };
                    this.emit();
                    return {
                        ok: true,
                        use: `%${input.name}%`,
                        ...(isUpdate
                            ? {
                                  note: `Updated description, example and current value. Recorded steps use %${input.name}% and need no change. Run the extract again only if you want to see the new selection now (the same key replaces the old step).`,
                              }
                            : {}),
                    };
                },
            }),
            request_secret: tool({
                description:
                    "Ask the user for a login secret in a protected input of the UI. It goes to the secret store; you never see it. Then use %variable%. kind totp = the authenticator seed (codes are generated automatically).",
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
                    if (this.secrets.some((s) => s.variable === input.variable)) {
                        return { ok: true, use: `%${input.variable}%`, note: "already stored" };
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
                    return {
                        ok: true,
                        use: `%${input.variable}%`,
                        ...(this.isInPath() ? {} : { loginHint: LOGIN_HINT }),
                    };
                },
            }),
            request_user_code: tool({
                description:
                    "The site sent a one-time code (SMS, mail, app). Ask the user for it; records a step that asks the user during every run.",
                inputSchema: jsonSchema<{ variable: string; label: string; intent: string }>({
                    type: "object",
                    properties: {
                        variable: { type: "string" },
                        label: { type: "string", description: "Where the user finds the code." },
                        intent: { type: "string" },
                    },
                    required: ["variable", "label", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) => {
                    if (!VARIABLE_NAME_PATTERN.test(input.variable)) {
                        return { ok: false, message: "variable must be an identifier" };
                    }
                    const value = await this.askUser({
                        requestId: randomBytes(6).toString("hex"),
                        kind: "code",
                        variable: input.variable,
                        label: input.label,
                    });
                    if (value === null) {
                        return { ok: false, message: "the user cancelled" };
                    }
                    this.variables[input.variable] = { value, description: input.label };
                    const stepId = this.record({
                        type: "userCode",
                        intent: input.intent,
                        codeVariable: input.variable,
                    });
                    return { ok: true, stepId, use: `%${input.variable}%` };
                },
            }),
            begin_loop: tool({
                description:
                    "Start recording steps that run for every entry of an extracted list. It first finds the list on the page from every entry it shows (allEntries, read once now), so the rows are known whatever the loop's list leaves out (only unread, only 2026). A click on an entry is then found in that entry's row on every run. The first entry is bound now: record its steps (naming it by its %item_…% values), end with the way back to the list, then call end_loop.",
                inputSchema: jsonSchema<{
                    source: string;
                    as: string;
                    intent: string;
                    allEntries: string;
                    withoutRows?: boolean;
                }>({
                    type: "object",
                    properties: {
                        source: {
                            type: "string",
                            description:
                                "Key of an earlier extract; the loop goes through the one array property in it.",
                        },
                        as: {
                            type: "string",
                            description:
                                "Item variable name, e.g. invoice (fields become %invoice_field%).",
                        },
                        intent: { type: "string" },
                        allEntries: {
                            type: "string",
                            description:
                                "Extract instruction for every entry the list shows, unfiltered — also the ones the loop does not go through — with the same fields as the source, e.g. 'all messages in the inbox table'. Read once now to find the list's rows; not recorded.",
                        },
                        withoutRows: {
                            type: "boolean",
                            description:
                                "Open the loop although its list was not found on the page. Runs then let a model find each entry's element — slower and less sure. Only after begin_loop reported the list as not found and the user agreed.",
                        },
                    },
                    required: ["source", "as", "intent", "allEntries"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const items = toArray(this.extracts[input.source]);
                        if (items.length === 0) {
                            return { ok: false, message: `no list under "${input.source}"` };
                        }
                        if (!VARIABLE_NAME_PATTERN.test(input.as)) {
                            return { ok: false, message: "as must be an identifier" };
                        }
                        const list = await this.findLoopList(input.source, items, input.allEntries);
                        if ("reason" in list && !input.withoutRows) {
                            return {
                                ok: false,
                                message: `The list was not found on the page: ${list.reason}. Nothing was started.`,
                                hint: "Check that allEntries reads every visible entry of this one list, with the fields as the page shows them. If the list still cannot be found, ask the user whether to go on without rows (withoutRows=true).",
                            };
                        }
                        if ("row" in list && list.outsideEntries.length > 0 && !input.withoutRows) {
                            return {
                                ok: false,
                                message: `Not every entry is a row of one list: the rows found (${list.rowCount}× ${list.row}) hold ${list.placed} entries, but these entries are shown elsewhere on the page: ${list.outsideEntries.map((entry) => `"${entry}"`).join(", ")}. Nothing was started.`,
                                hint: "Entries shown in different places (e.g. the newest one in a box of its own above an archive list) cannot be clicked row by row. Extract a field with each entry's own button or link label (e.g. label: 'Rechnung herunterladen' / 'Rechnung Oktober 2026 PDF'), then call begin_loop with withoutRows=true and click by that label ('click the button %invoice_label%'). If the loop should only cover the entries of the one list, leave the others out of the loop's extract.",
                            };
                        }
                        const row = "row" in list ? list.row : undefined;
                        const before = await this.redactedSnapshot();
                        this.openFrames.push({
                            kind: "loop",
                            source: input.source,
                            as: input.as,
                            intent: input.intent,
                            body: [],
                            items,
                            ...(row === undefined ? {} : { row }),
                            ...(before === undefined ? {} : { before }),
                        });
                        this.loopVariables = itemVariables(input.as, items[0]);
                        this.emit();
                        return {
                            ok: true,
                            items: items.length,
                            list:
                                "row" in list
                                    ? `found: ${list.rowCount} rows (${list.row}); ${list.placed} entries placed in rows of their own${list.warning ? `. Warning: ${list.warning}` : ""}`
                                    : `not found (${list.reason}); runs let a model find each entry's element`,
                            firstItemVariables: Object.fromEntries(
                                Object.entries(this.loopVariables).map(([k, v]) => [
                                    `%${k}%`,
                                    clip(v.value, 200),
                                ]),
                            ),
                        };
                    }),
            }),
            end_loop: tool({
                description:
                    "Close the open loop. It reads the list again — are we back at it? did the done entry disappear (a consuming list, e.g. unread messages that became read)? — and then runs the body for the other entries like a real run, reporting each; heals found on the way are kept. If the body changes something on the site (marks as read, deletes, sends), ask the user first; items limits how many further entries are tried.",
                inputSchema: jsonSchema<{ items?: number; skipListCheck?: boolean }>({
                    type: "object",
                    properties: {
                        items: {
                            type: "number",
                            minimum: 0,
                            description:
                                "Try at most this many further entries (default: all; 0 = none).",
                        },
                        skipListCheck: {
                            type: "boolean",
                            description:
                                "Only when the list changed for a reason unrelated to the loop (a new entry arrived).",
                        },
                    },
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const frame = this.openFrames.at(-1);
                        if (frame?.kind !== "loop") {
                            return {
                                ok: false,
                                message: frame
                                    ? "the innermost open frame is a path: call end_path first"
                                    : "no open loop",
                            };
                        }
                        if (frame.body.length === 0) {
                            return {
                                ok: false,
                                message: "the loop has no steps; record the per-item steps first",
                            };
                        }
                        return this.closeLoop(frame, input);
                    }),
            }),
            begin_path: tool({
                description:
                    "Start a path: the steps recorded from now on run only when the page shows `when` (the state the path starts from). end_path closes it into a branch step; runs take the first path whose `when` holds. To add another way through an existing branch (e.g. the logged-in case next to the login), pass addTo = the branch's step id, with the browser in the state this path starts from; without `when` the added path becomes the branch's last-resort \"otherwise\" path.",
                inputSchema: jsonSchema<{
                    when?: StepCondition;
                    intent: string;
                    addTo?: string;
                }>({
                    type: "object",
                    properties: {
                        when: {
                            type: "object",
                            description:
                                "The page state the path starts from (must hold now): urlMatches (regex searched in the URL), visibleText / absentText (case-sensitive substrings of the visible text). Pick something only this state shows.",
                            properties: {
                                urlMatches: { type: "string" },
                                visibleText: { type: "string" },
                                absentText: { type: "string" },
                            },
                            additionalProperties: false,
                        },
                        intent: {
                            type: "string",
                            description: "What the path is for, e.g. 'Log in'.",
                        },
                        addTo: {
                            type: "string",
                            description: "Id of the branch step this path joins.",
                        },
                    },
                    required: ["intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const when = conditionFields(input.when);
                        const hasWhen = Object.keys(when).length > 0;
                        const branch =
                            input.addTo === undefined ? undefined : this.findStep(input.addTo);
                        if (input.addTo !== undefined) {
                            if (branch?.type !== "branch") {
                                return {
                                    ok: false,
                                    message: `${input.addTo} is not a branch step`,
                                };
                            }
                            if (branch.paths?.some((path) => path.when === undefined)) {
                                return {
                                    ok: false,
                                    message: `${branch.id} already ends with an "otherwise" path, so a new path would never be reached. Give that path a condition with edit_steps first.`,
                                };
                            }
                        } else if (!hasWhen) {
                            return {
                                ok: false,
                                message:
                                    "A new branch's first path needs `when` (the state it starts from).",
                            };
                        }
                        if (hasWhen) {
                            const problem = conditionProblem(when, this.secretValues());
                            if (problem !== undefined) {
                                return { ok: false, message: problem };
                            }
                            const check = await waitForOutcome(driver, when, 0, 2000);
                            if (!check.held) {
                                return {
                                    ok: false,
                                    message: `\`when\` does not hold now (${check.failures.join("; ")}); it describes the page the path starts from.${
                                        branch
                                            ? ` The branch starts at ${this.branchStartUrl(branch)}: get the browser into this path's state there without recording (goto with record=false), look at the page, then call begin_path again.`
                                            : ""
                                    }`,
                                };
                            }
                        }
                        const hints: string[] = [];
                        for (const path of branch?.paths ?? []) {
                            // Runs take the first matching path: an earlier one
                            // that matches here would hide this one.
                            if (
                                path.when !== undefined &&
                                (await waitForOutcome(driver, path.when, 0, 0)).held
                            ) {
                                return {
                                    ok: false,
                                    message: `Path ${path.id} of ${branch?.id} also matches this page (${describeCondition(path.when)}), and runs take the first matching path — this one would never run. Give ${path.id} a condition only its own state shows (edit_steps; checked against the page that path began on), then call begin_path again.`,
                                };
                            }
                            const started =
                                branch === undefined
                                    ? undefined
                                    : this.pageStates.get(pathStateKey(branch.id, path.id))?.before;
                            if (
                                hasWhen &&
                                started !== undefined &&
                                checkOnSnapshot(when, started).failures.length === 0
                            ) {
                                hints.push(
                                    `\`when\` also matches the page path ${path.id} began on; ${path.id} comes first, so this is harmless, but a text only this state shows is clearer.`,
                                );
                            }
                        }
                        const before = await this.redactedSnapshot();
                        this.openFrames.push({
                            kind: "path",
                            intent: input.intent,
                            ...(hasWhen ? { when } : {}),
                            ...(branch ? { addTo: branch.id } : {}),
                            body: [],
                            ...(before === undefined ? {} : { before }),
                        });
                        this.emit();
                        return {
                            ok: true,
                            note: branch
                                ? `Recording a new path of ${branch.id}. Record the way from here to the branch's end state (${branch.expected ? JSON.stringify(branch.expected) : "the page its first path ended on"}), then call end_path; it may stay empty when the page is already there.`
                                : "Recording the path. Record its steps, then call end_path on the page after them: that state becomes the branch's common end state.",
                            ...(hints.length > 0 ? { hints } : {}),
                        };
                    }),
            }),
            end_path: tool({
                description:
                    "Close the open path. A new branch is recorded with this path; the page now is its end state, from which its expectation is derived (or give one). A path added with addTo joins its branch; the branch's expectation must hold now, since all paths end in the same state.",
                inputSchema: jsonSchema<{
                    expectedUrlMatches?: string;
                    expectedVisibleText?: string;
                    expectedAbsentText?: string;
                }>({
                    type: "object",
                    properties: {
                        expectedUrlMatches: {
                            type: "string",
                            description: "Regex fragment the URL matches at the end state.",
                        },
                        expectedVisibleText: {
                            type: "string",
                            description: "Text the end state shows (case-sensitive substring).",
                        },
                        expectedAbsentText: {
                            type: "string",
                            description: "Text the end state no longer shows.",
                        },
                    },
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const frame = this.openFrames.at(-1);
                        if (frame?.kind !== "path") {
                            return {
                                ok: false,
                                message: frame
                                    ? "the innermost open frame is a loop: call end_loop first"
                                    : "no open path",
                            };
                        }
                        const given = expectation(input);
                        if (exposesSecret(Object.values(given), this.secretValues())) {
                            return {
                                ok: false,
                                message:
                                    "That check contains a secret (or a %variable% standing for one). Use text that is the same for everyone.",
                            };
                        }
                        if (frame.addTo !== undefined) {
                            return this.joinBranch(frame, given);
                        }
                        let expected: ExpectedOutcome | undefined;
                        const after = await this.redactedSnapshot();
                        const change =
                            frame.before !== undefined && after !== undefined
                                ? diffSnapshots(frame.before, after)
                                : undefined;
                        if (Object.keys(given).length > 0) {
                            const check = await waitForOutcome(driver, given, 0, 2000);
                            if (!check.held) {
                                return {
                                    ok: false,
                                    failures: check.failures,
                                    message:
                                        "This does not hold on the page right now; the path is still open.",
                                };
                            }
                            expected = given;
                        } else if (
                            change !== undefined &&
                            frame.before !== undefined &&
                            after !== undefined
                        ) {
                            expected = proposeExpectation(change, frame.before, after);
                        }
                        this.openFrames.pop();
                        const stepId = this.record(
                            {
                                type: "branch",
                                intent: frame.intent,
                                paths: [
                                    {
                                        id: "p1",
                                        ...(frame.when ? { when: frame.when } : {}),
                                        intent: frame.intent,
                                        steps: frame.body,
                                    },
                                ],
                                ...(expected ? { expected } : {}),
                            },
                            {
                                ...(frame.before ? { before: frame.before } : {}),
                                ...(after ? { after } : {}),
                            },
                        );
                        if (frame.before !== undefined) {
                            this.pageStates.set(pathStateKey(stepId, "p1"), {
                                before: frame.before,
                            });
                        }
                        return {
                            ok: true,
                            stepId,
                            ...(change ? { change: summarizeChange(change) } : {}),
                            expectation:
                                expected ??
                                "none — nothing stable changed; the next step serves as the check",
                            note: `Branch ${stepId} recorded with path p1. If the other case can look different (e.g. already logged in), look at it now: get there without recording (goto with record=false to ${frame.before?.url ?? "the page the path began on"}), then begin_path with addTo="${stepId}".`,
                        };
                    }),
            }),
            request_user_intervention: tool({
                description:
                    "The user has to do something outside the browser before the page goes on (approve the login in a banking or authenticator app, click a link in a mail, solve a puzzle). Shows `notice` to the user and waits up to 5 minutes until `until` holds; records a step that does the same in every run (runs notify the user and go on by themselves once the page shows it is done). `until` describes the page after the user is done and must not hold now — it may be negative: untilAbsentText = the text asking for the approval. Give one until… field (preferred: untilAbsentText = the text asking for the approval); several fields must all hold.",
                inputSchema: jsonSchema<
                    {
                        notice: string;
                        intent: string;
                        untilVisibleText?: string;
                        untilAbsentText?: string;
                        untilUrlMatches?: string;
                        untilUrlChanges?: boolean;
                    } & Omit<StepOptionInput, "record">
                >({
                    type: "object",
                    properties: {
                        notice: {
                            type: "string",
                            description:
                                "What the user has to do, in the user's language, e.g. 'Please approve the login in your banking app.'",
                        },
                        intent: { type: "string" },
                        untilVisibleText: {
                            type: "string",
                            description: "Go on once the page shows this text.",
                        },
                        untilAbsentText: {
                            type: "string",
                            description: "Go on once this text is gone (e.g. the approval prompt).",
                        },
                        untilUrlMatches: {
                            type: "string",
                            description: "Go on once the URL matches this regex fragment.",
                        },
                        untilUrlChanges: {
                            type: "boolean",
                            description: "Go on once the URL is no longer the current one.",
                        },
                        optional: stepOptionProps.optional,
                        onlyIfUrlMatches: stepOptionProps.onlyIfUrlMatches,
                        onlyIfVisibleText: stepOptionProps.onlyIfVisibleText,
                    },
                    required: ["notice", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        const until: WaitCondition = {
                            ...(input.untilVisibleText
                                ? { visibleText: input.untilVisibleText }
                                : {}),
                            ...(input.untilAbsentText ? { absentText: input.untilAbsentText } : {}),
                            ...(input.untilUrlMatches
                                ? { urlMatches: normalizeUrlPattern(input.untilUrlMatches) }
                                : {}),
                            ...(input.untilUrlChanges ? { urlChanges: true } : {}),
                        };
                        if (Object.keys(until).length === 0) {
                            return {
                                recorded: false,
                                message:
                                    "give `until` (untilVisibleText, untilAbsentText, untilUrlMatches or untilUrlChanges)",
                            };
                        }
                        const problem = conditionProblem(until, this.secretValues());
                        if (problem !== undefined) {
                            return { recorded: false, message: problem };
                        }
                        const options = await stepOptions(input);
                        if (options.problem !== undefined && !options.isNotHolding) {
                            return { recorded: false, message: options.problem };
                        }
                        const referenceUrl = await driver.url();
                        const isDoneAlready = (
                            await waitForOutcome(driver, until, 0, 0, { referenceUrl })
                        ).held;
                        if (options.problem !== undefined || isDoneAlready) {
                            // The user may have been quicker than this call: the
                            // page after the last recorded step still asked.
                            return this.recordLateIntervention(
                                {
                                    type: "intervention",
                                    intent: input.intent,
                                    notice: input.notice,
                                    until,
                                    ...(input.optional ? { optional: true } : {}),
                                },
                                conditionFields({
                                    ...(input.onlyIfUrlMatches
                                        ? { urlMatches: input.onlyIfUrlMatches }
                                        : {}),
                                    ...(input.onlyIfVisibleText
                                        ? { visibleText: input.onlyIfVisibleText }
                                        : {}),
                                }),
                                options.problem ??
                                    "`until` already holds now; it must describe the page after the user is done (e.g. untilAbsentText = the text asking for the approval).",
                            );
                        }
                        const before = await snapshotPage(driver).catch(() =>
                            snapshotFromText("", ""),
                        );
                        const minutes = Math.round(INTERVENTION_TIMEOUT_MS / 60_000);
                        this.say(
                            "assistant",
                            `✋ **Your turn:** ${input.notice}\n\nI go on by myself as soon as the page shows it is done (up to ${minutes} minutes).`,
                        );
                        this.setActivity(`Waiting for you: ${input.notice}`, true);
                        const check = await waitForOutcome(
                            driver,
                            until,
                            0,
                            INTERVENTION_TIMEOUT_MS,
                            { referenceUrl, shouldStop: () => this.isClosing },
                        );
                        if (!check.held) {
                            return {
                                recorded: false,
                                message: `Not done within ${minutes} minutes (${check.failures.join("; ")}). Nothing was recorded; ask the user.`,
                            };
                        }
                        const secrets = this.secretValues();
                        const after = redactSnapshot(await waitForStablePage(driver), secrets);
                        const beforeRedacted = redactSnapshot(before, secrets);
                        const stepId = this.record(
                            {
                                type: "intervention",
                                intent: input.intent,
                                notice: input.notice,
                                until,
                                ...options.fields,
                            },
                            { before: beforeRedacted, after },
                        );
                        return {
                            recorded: true,
                            stepId,
                            change: summarizeChange(diffSnapshots(beforeRedacted, after)),
                        };
                    }),
            }),
            edit_steps: tool({
                description:
                    'Rewrite the recorded plan (its current JSON is in your instructions). `steps` is the new plan in its order; steps you leave out are removed. An entry with the id of a current step only needs the fields you change — they are laid over the step, null removes a field, everything else (actions!) is kept; `{"id":"s3"}` alone keeps a step, so a list of ids reorders — and it may stand anywhere in the new plan, also inside the `steps` of a branch path or of a forEach: that moves the step there. Example: wrapping the recorded login steps s2–s5 into a branch afterwards: [{"id":"s1"},{"id":"b1","type":"branch","intent":"Log in if needed","paths":[{"id":"p1","when":{"visibleText":"Anmelden"},"steps":[{"id":"s2"},{"id":"s3"},{"id":"s4"},{"id":"s5"}]}],"expected":{"visibleText":"Abmelden"}},{"id":"s6"}]. Example: [{"id":"s1"},{"id":"s2","onlyIf":{"visibleText":"Anmeldename"}},{"id":"s4","expected":null},{"id":"s3"}]. An entry with a new id must be a complete step; ids are yours to choose and must be unique. In a forEach entry, `forEach.steps` follows the same rules; in a branch entry, `paths` is the new path list, entries with a current path id are merged the same way and their `steps` follow these rules. Not while a loop or path is open.',
                inputSchema: jsonSchema<{ steps?: unknown[] }>({
                    type: "object",
                    properties: {
                        steps: {
                            type: "array",
                            items: { type: "object" },
                            description:
                                "The new plan: partial entries for current steps (by id), complete steps for new ones.",
                        },
                    },
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        if (input.steps === undefined) {
                            return { steps: this.steps };
                        }
                        if (this.openFrames.length > 0) {
                            return {
                                ok: false,
                                message:
                                    "A loop or path is open: call end_loop / end_path first, then edit the plan.",
                            };
                        }
                        const parsed = z
                            .array(StepSchema)
                            .safeParse(resolveStepEdits(this.steps, input.steps));
                        if (!parsed.success) {
                            return { ok: false, message: z.prettifyError(parsed.error) };
                        }
                        const ids = allSteps(parsed.data).map((step) => step.id);
                        const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
                        if (duplicates.length > 0) {
                            return {
                                ok: false,
                                message: `duplicate step ids: ${[...new Set(duplicates)].join(", ")}`,
                            };
                        }
                        const exposing = allSteps(parsed.data).filter((step) =>
                            exposesSecret(
                                [
                                    ...Object.values(step.expected ?? {}),
                                    ...Object.values(step.onlyIf ?? {}),
                                    ...Object.values(step.until ?? {}),
                                    ...(step.paths ?? []).flatMap((path) =>
                                        Object.values(path.when ?? {}),
                                    ),
                                ],
                                this.secretValues(),
                            ),
                        );
                        if (exposing.length > 0) {
                            return {
                                ok: false,
                                message: `checks or conditions of ${exposing.map((step) => step.id).join(", ")} contain a secret (or a %variable% standing for one)`,
                            };
                        }
                        const turned = findTurnedIntoReplay(this.steps, parsed.data);
                        if (turned.length > 0) {
                            return {
                                ok: false,
                                message: `Nothing was changed: ${turned.join(", ")} would turn a find into a step that replays recorded actions, but a find never recorded any (actions are recorded, never written). Record the element with act instead, then remove the find step.`,
                            };
                        }
                        const verification = verifyStepEdits(
                            this.steps,
                            parsed.data,
                            this.pageStates,
                            withoutSecrets(
                                this.currentVariables(),
                                this.secrets.map((secret) => secret.variable),
                            ),
                        );
                        if (verification.problems.length > 0) {
                            return {
                                ok: false,
                                message:
                                    "Nothing was changed: a new condition (onlyIf) must hold on the page before its step, a new expectation on the page after it.",
                                problems: verification.problems,
                                ...(verification.report.length > 0
                                    ? { checked: verification.report }
                                    : {}),
                            };
                        }
                        this.steps.splice(0, this.steps.length, ...parsed.data);
                        if (
                            this.lastRecordedId !== undefined &&
                            !ids.includes(this.lastRecordedId)
                        ) {
                            this.lastRecordedId = undefined;
                        }
                        this.emit();
                        return {
                            ok: true,
                            stepCount: ids.length,
                            ...(verification.report.length > 0
                                ? { checked: verification.report }
                                : {}),
                        };
                    }),
            }),
            save_thumbnail_screenshot: tool({
                description:
                    "Save what the browser shows right now as the automation's preview image (the tile in the automation list). Records no step. Call it once the start page looks clean, e.g. right after closing a cookie banner.",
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
            wait: tool({
                description: "Wait (e.g. for a slow export). Records a wait step.",
                inputSchema: jsonSchema<{ ms: number; intent: string }>({
                    type: "object",
                    properties: {
                        ms: { type: "number", minimum: 100, maximum: 60000 },
                        intent: { type: "string" },
                    },
                    required: ["ms", "intent"],
                    additionalProperties: false,
                }),
                execute: async (input) => {
                    await new Promise((resolve) => setTimeout(resolve, input.ms));
                    return {
                        recorded: true,
                        stepId: this.record({
                            type: "wait",
                            intent: input.intent,
                            waitMs: Math.round(input.ms),
                        }),
                    };
                },
            }),
            test_run: tool({
                description:
                    "Run the recorded plan as a later run would — from the start page, with the recorded actions, checks, paths, loops and the heal ladder — and get a report of every step (done, skipped, path taken, healed, failed). The run starts in the browser state `start`. untilStep ends it after that step (in a loop: after its first entry); without it the whole plan runs. Heals are kept in the plan; on failure the browser stays where it stopped. Ask the user first when the plan changes something on the site (sends, deletes, books). Needs no open loop or path.",
                inputSchema: jsonSchema<TestRunInput>({
                    type: "object",
                    properties: {
                        start: {
                            type: "string",
                            enum: ["restarted", "as-is", "fresh"],
                            description:
                                "restarted = like the next run: the session cookies are gone, the kept profile's persistent cookies and site data stay (usually logged out, but a remembered device stays remembered). as-is = cookies and site data as they are now (e.g. still logged in); like every start, it then opens the start page. fresh = every cookie and the visited sites' data gone, like the very first run.",
                        },
                        untilStep: {
                            type: "string",
                            description:
                                "Stop after this step id. A step in a path is reached only when the page shows that path's state; otherwise the run fails at the branch.",
                        },
                        parameters: {
                            type: "object",
                            additionalProperties: { type: "string" },
                            description:
                                "Values for parameters, by name (default: the values used in the recording).",
                        },
                        maxItems: {
                            type: "number",
                            minimum: 1,
                            description: `Run every loop for at most this many entries (default ${DEFAULT_TEST_LOOP_ITEMS}).`,
                        },
                    },
                    required: ["start"],
                    additionalProperties: false,
                }),
                execute: async (input) => this.guard(() => this.testRun(input)),
            }),
            finish: tool({
                description:
                    "The goal is reached: show the result to the user for review. Give a description of the automation and, when it changes something (submits, books, sends, deletes), a control check.",
                inputSchema: jsonSchema<{ description: string; check?: string }>({
                    type: "object",
                    properties: {
                        description: {
                            type: "string",
                            description: DESCRIPTION_GUIDE,
                        },
                        check: {
                            type: "string",
                            description:
                                "Only for automations that change something (submit, book, send, delete): what must be visible at the end to prove success. Checked after every run; a run whose check fails counts as failed. Downloading and reading change nothing: no check.",
                        },
                    },
                    required: ["description"],
                    additionalProperties: false,
                }),
                execute: async (input) =>
                    this.guard(async () => {
                        if (this.openFrames.length > 0) {
                            return {
                                ok: false,
                                message: "close the open loop or path (end_loop / end_path) first",
                            };
                        }
                        const unpaired = this.loginStepsWithoutAlternative();
                        if (unpaired.length > 0 && !this.hasRemindedLoggedInCase) {
                            this.hasRemindedLoggedInCase = true;
                            return {
                                ok: false,
                                message: `Check the logged-in case first: ${unpaired.map((step) => step.id).join(", ")} log in but are in no branch with a second path. Later runs keep the profile and often start logged in. Open the page the login starts from without recording (goto with record=false) while still logged in and look at it. Then add the logged-in path to the login's branch (begin_path with addTo, a \`when\` only that state shows, the way to the same end state, end_path). If the login is not in a branch yet, wrap its steps into one with edit_steps first (a new branch step whose path p1 lists the login steps by id, its \`when\` and the expected end state). If the user wants to log in on every run, call finish again.`,
                            };
                        }
                        let check: RecordingResult["check"];
                        this.checkIntent = input.check || undefined;
                        if (input.check) {
                            check = (await driver.extract(
                                checkInstruction(input.check),
                                CHECK_SCHEMA,
                            )) as RecordingResult["check"];
                        }
                        const files = driver.completedDownloads().map(toRecordingFile);
                        const extractCount = Object.keys(this.extracts).length;
                        this.result = {
                            description: input.description,
                            summary: recordingSummary(extractCount, files.length, check),
                            ...(extractCount > 0 ? { data: this.extracts } : {}),
                            ...(files.length > 0 ? { files } : {}),
                            ...(check ? { check } : {}),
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
                        return {
                            ok: true,
                            note: "The user now reviews the result and the domains and saves.",
                        };
                    }),
            }),
        };
    }

    /**
     * The `repeat` tool: check that the target does not show yet, do the
     * action (observed once, then replayed) until it does — with the run
     * semantics of {@link repeatUntil} — and record the step.
     *
     * @param input Tool input.
     * @returns Tool result.
     */
    private async recordRepeat(input: RepeatToolInput): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const until: WaitCondition = {
            ...(input.untilUrlMatches
                ? { urlMatches: normalizeUrlPattern(input.untilUrlMatches) }
                : {}),
            ...(input.untilVisibleText ? { visibleText: input.untilVisibleText } : {}),
            ...(input.untilAbsentText ? { absentText: input.untilAbsentText } : {}),
        };
        if (Object.keys(until).length === 0) {
            return {
                recorded: false,
                message:
                    "Give the target state: untilVisibleText, untilUrlMatches or untilAbsentText. Nothing was done.",
            };
        }
        const secrets = this.secretValues();
        if (exposesSecret(Object.values(until), secrets)) {
            return {
                recorded: false,
                message:
                    "The target contains a secret (or a %variable% standing for one). Use a parameter or a text that is the same for everyone. Nothing was done.",
            };
        }
        const maxRepeats = input.maxRepeats ?? DEFAULT_MAX_REPEATS;
        if (!Number.isInteger(maxRepeats) || maxRepeats < 1 || maxRepeats > MAX_REPEATS) {
            return {
                recorded: false,
                message: `maxRepeats must be a whole number from 1 to ${MAX_REPEATS}. Nothing was done.`,
            };
        }
        let target: StepCondition;
        try {
            target = untilWithValues(
                until,
                withoutSecrets(
                    this.currentVariables(),
                    this.secrets.map((secret) => secret.variable),
                ),
            );
            if (target.urlMatches !== undefined) {
                new RegExp(target.urlMatches);
            }
        } catch (error) {
            return {
                recorded: false,
                message: `${errorText(error)}. Nothing was done.`,
                hint: "A %parameter% in the target needs define_parameter first, with currentValue = the target of this recording.",
            };
        }
        const start = await waitForStablePage(driver, 0);
        if ((await waitForOutcome(driver, target, 0, 0)).held) {
            return {
                recorded: false,
                message: `The page already shows the target (${describeCondition(target)}), so the action cannot be tried out. Nothing was done.`,
                hint: "Let this recording aim a few repeats away: call define_parameter again with the same name and a currentValue the current page does not show (e.g. a day two weeks ahead), then call repeat again. Runs whose target already shows do the action zero times.",
            };
        }
        const variables = this.currentVariables();
        const observed: { actions?: Action[] } = {};
        const outcome = await repeatUntil({
            driver,
            until: target,
            maxRepeats,
            ...(this.turnAbort ? { signal: this.turnAbort.signal } : {}),
            advance: async (before, round) => {
                this.setActivity(`Repeating “${clip(input.instruction, 80)}” (${round})…`, true);
                if (observed.actions === undefined) {
                    const result = await this.performAct(input.instruction);
                    if (!result.success || result.performed.length === 0) {
                        throw new Error(result.message);
                    }
                    observed.actions = result.performed.map((action) => ({
                        ...action,
                        description: this.withPlaceholders(action.description),
                    }));
                } else {
                    for (const action of observed.actions) {
                        await driver.replay(action, variables);
                    }
                }
                const after = await waitForPageChange(driver, before);
                if (after === undefined) {
                    throw new Error("the page did not change");
                }
                return after;
            },
        });
        const before = redactSnapshot(start, secrets);
        const after = redactSnapshot(await snapshotPage(driver).catch(() => start), secrets);
        const change = summarizeChange(diffSnapshots(before, after));
        if (!outcome.held || observed.actions === undefined) {
            return {
                recorded: false,
                repeats: outcome.rounds,
                reason: outcome.reason ?? "the target was not reached",
                change,
                hint:
                    outcome.rounds > 0
                        ? `The browser moved ${outcome.rounds} time(s) and stays where it is now. Compare the target with how the page writes it (see the lines that appeared) and copy that format exactly — e.g. 'Fr 12.12.' is not 'Freitag, 12. Dezember'. If the action went the wrong way or the value is out of reach, say so to the user. Bring the browser back without recording (act or goto with record=false) before calling repeat again.`
                        : "Nothing changed on the page. Check the instruction against the page (observe) and try again.",
            };
        }
        const stepId = this.record(
            {
                type: "repeat",
                intent: input.intent,
                actions: observed.actions,
                repeat: { instruction: input.instruction, maxRepeats },
                until,
            },
            { before, after },
        );
        return {
            recorded: true,
            stepId,
            repeats: outcome.rounds,
            until,
            change,
            note: `Recorded. Runs do "${input.instruction}" until ${describeCondition(until)} — with each run's own parameter values, zero times when it already shows, at most ${maxRepeats} times. Tell the user how many repeats it took; before finish, suggest a test_run with another value of the parameter.`,
        };
    }

    /**
     * Carry out an instruction the way Stagehand recommends for repeatable
     * actions: observe the target first and note its short selector while
     * it is still on the page (a click may navigate away), then perform
     * exactly that action. Falls back to `act` when observe finds nothing
     * usable; its actions get short selectors afterwards where the element
     * is still there.
     *
     * @param instruction The pilot's instruction (`%variables%` allowed).
     * @param refuse Says why the chosen action must not be recorded as act
     *   (checked on the observed action before it runs; after the fallback
     *   `act`, which has run already, it only keeps the step from being recorded).
     * @returns Like `act`: success, performed actions (with `css`), message.
     */
    private async performAct(
        instruction: string,
        refuse?: (action: Action, row: RowAnchor | undefined) => string | undefined,
    ): Promise<{
        success: boolean;
        performed: readonly Action[];
        message: string;
        row?: RowAnchor;
        /** In a loop with rows: why the element is in none of them. */
        rowProblem?: string;
    }> {
        const driver = this.driver as StagehandDriver;
        const variables = this.currentVariables();
        const secrets = this.secretValues();
        // Stagehand shows the model only variable names: spell out the
        // values of parameters and loop items ("click the row %msg_subject%").
        const visible = withVisibleValues(
            instruction,
            variables,
            this.secrets.map((secret) => secret.variable),
        );
        const row = this.innermostLoop()?.row;
        // The element's place in the loop's list, while it is on the page.
        const findRow = async (
            selector: string,
        ): Promise<{ row?: RowAnchor; rowProblem?: string }> => {
            if (row === undefined) {
                return {};
            }
            const found = await locateInRow(driver, row, selector);
            return "reason" in found ? { rowProblem: found.reason } : { row: found };
        };
        const planned = (await driver.observe(visible, variables).catch(() => []))[0];
        const isUsable =
            planned?.method !== undefined &&
            !(planned.arguments ?? []).some((argument) => hasSecret(argument, secrets));
        if (planned !== undefined && isUsable) {
            const css = await shortSelector(driver, planned.selector).catch(() => undefined);
            const place = await findRow(planned.selector);
            const refusal = refuse?.(planned, place.row);
            if (refusal !== undefined) {
                return { success: false, performed: [], message: refusal };
            }
            try {
                await driver.replay(planned, variables);
                // The observed action keeps %variables% in its arguments.
                return {
                    success: true,
                    performed: [css === undefined ? planned : { ...planned, css }],
                    message: "ok",
                    ...place,
                };
            } catch (error) {
                this.deps.ctx.logger.info(
                    `browser recording ${this.recordingId}: the observed action for "${instruction}" failed (${errorText(error)}), acting from the instruction instead`,
                );
            }
        }
        const result = await driver.act(visible, variables);
        if (!result.success || result.performed.length === 0) {
            return result;
        }
        const first = result.performed[0];
        const place = first ? await findRow(first.selector) : {};
        const refusal = first === undefined ? undefined : refuse?.(first, place.row);
        if (refusal !== undefined) {
            return {
                success: false,
                performed: [],
                message: `${refusal} (The action already ran in the browser, so the page may have changed: look at it before going on.)`,
            };
        }
        return {
            ...result,
            performed: await withShortSelectors(driver, result.performed),
            ...place,
        };
    }

    /**
     * Close a loop: check that the body ended back at the list (or that the
     * list shrank by the done entry), record the forEach step, then run it
     * for the other entries with the run semantics.
     *
     * @param frame The innermost open loop.
     * @param options How many entries to try; skip the list check.
     * @returns Tool result.
     */
    private async closeLoop(
        frame: LoopFrame,
        options: { readonly items?: number; readonly skipListCheck?: boolean },
    ): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const source = this.allSteps().find(
            (step) => step.type === "extract" && step.extract?.key === frame.source,
        )?.extract;
        const linkFields = linkFieldNames(source?.schema ?? this.extractSchemas[frame.source]);
        let list = frame.items;
        let listNote = "not checked";
        let isConsuming = false;
        if (source !== undefined && !options.skipListCheck) {
            this.setActivity("Reading the list again to see whether we are back at it…", true);
            const now = toArray(
                await driver.extract(
                    this.modelVisibleText(source.instruction),
                    source.schema,
                    source.screenshot ? { screenshot: true } : undefined,
                ),
            );
            const change = classifyListChange(frame.items, now, linkFields);
            const preview = (items: readonly unknown[]) =>
                clip(
                    items
                        .slice(0, 3)
                        .map((item) => itemTexts(item, linkFields).join(" · "))
                        .join(" | "),
                    300,
                );
            if (change === "changed") {
                return {
                    ok: false,
                    message: `You are not back at the list: reading it now gives ${now.length} entries (${preview(now)}) instead of ${frame.items.length} (${preview(frame.items)}). Record the way back to the list as the last steps of the loop body (the loop is still open), then call end_loop again. If the list itself changed for another reason (a new entry arrived), call end_loop with skipListCheck=true.`,
                };
            }
            isConsuming = change === "consumed";
            list = now;
            listNote = isConsuming
                ? "the done entry is gone from the list now (a consuming list): runs read the list again after every entry and take the next one not done yet"
                : "back at the unchanged list";
        }
        this.openFrames.pop();
        this.loopVariables = {};
        const after = await this.redactedSnapshot();
        const stepId = this.record(
            {
                type: "forEach",
                intent: frame.intent,
                forEach: {
                    source: frame.source,
                    as: frame.as,
                    steps: frame.body,
                    ...(frame.row ? { row: frame.row } : {}),
                    ...(isConsuming ? { refresh: true } : {}),
                },
            },
            {
                ...(frame.before ? { before: frame.before } : {}),
                ...(after ? { after } : {}),
            },
        );
        const step = this.findStep(stepId) as Step;
        const done = frame.items[0] === undefined ? [] : [itemIdentity(frame.items[0], linkFields)];
        const remaining = list.filter((item) => !done.includes(itemIdentity(item, linkFields)));
        const base = {
            ok: true,
            stepId,
            list: listNote,
            ...(frame.row ? { rows: frame.row } : {}),
        };
        if (remaining.length === 0 || options.items === 0) {
            return {
                ...base,
                note: "No further entries were tried. Answer the user now (what the loop does, what they could tell you next).",
            };
        }
        const outcome = await runLoopTrial({
            driver,
            automation: this.draftAutomation(),
            variables: { ...this.variables },
            totp: this.totp,
            hooks: this.runHooks((event) => {
                const text = describeTrialEvent(stepId, event);
                if (text !== undefined) {
                    this.setActivity(text);
                }
            }),
            signal: AbortSignal.any([
                this.lifetime.signal,
                ...(this.turnAbort ? [this.turnAbort.signal] : []),
                AbortSignal.timeout(LOOP_TRIAL_TIMEOUT_MS),
            ]),
            step,
            extracts: { ...this.extracts, [frame.source]: list },
            done,
            ...(options.items === undefined ? {} : { limit: options.items }),
        });
        for (const [healedId, actions] of outcome.healed) {
            this.updateStep(healedId, { actions: [...actions] });
        }
        for (const bodyStep of allSteps(frame.body)) {
            const key = bodyStep.extract?.key;
            if (key !== undefined && outcome.extracts[key] !== undefined) {
                this.extracts[key] = outcome.extracts[key];
            }
        }
        this.extracts[frame.source] = outcome.extracts[frame.source] ?? list;
        return {
            ...base,
            trial: {
                entriesTried: outcome.items,
                of: remaining.length,
                ok: outcome.ok,
                ...(outcome.failure ? { failure: outcome.failure } : {}),
                ...(outcome.healed.size > 0 ? { healedSteps: [...outcome.healed.keys()] } : {}),
            },
            note: outcome.ok
                ? "The loop ran for the other entries too. Answer the user now (what the loop does, what they could tell you next)."
                : "The loop is recorded, but an entry failed (see trial.failure). Look at the page, fix the body with edit_steps (or tell the user), and say what happened.",
        };
    }

    /**
     * The automation as recorded so far, for a loop trial run.
     *
     * @returns Draft automation.
     */
    private draftAutomation(): Automation {
        const now = new Date().toISOString();
        return {
            id: this.start.automationId,
            version: 1,
            description: "",
            startUrl: this.start.startUrl,
            domains: ["*"],
            parameters: this.parameters,
            secrets: this.secrets,
            requiresPrivileged: false,
            result: {},
            steps: [...this.steps, ...this.openFrames.flatMap((frame) => frame.body)],
            createdAt: now,
            updatedAt: now,
            changeReason: "recorded",
        };
    }

    /**
     * Hooks for runs inside the recording (loop trials, test runs): codes
     * and interventions go to the recording's UI.
     *
     * @param onEvent Progress handler.
     * @param approve Decision for steps marked `approval` (none: such steps fail).
     * @returns Hooks.
     */
    private runHooks(onEvent: (event: RunEvent) => void, approve?: RunHooks["approve"]): RunHooks {
        return {
            ...(approve === undefined ? {} : { approve }),
            userCode: async (step) => {
                const value = await this.askUser({
                    requestId: randomBytes(6).toString("hex"),
                    kind: "code",
                    variable: step.codeVariable ?? "code",
                    label: step.intent,
                });
                if (value === null) {
                    throw new Error("the code was not entered");
                }
                return value;
            },
            intervene: (step, signal) => {
                this.say(
                    "assistant",
                    `✋ **Your turn:** ${step.notice ?? step.intent}\n\nI go on by myself as soon as the page shows it is done.`,
                );
                return new Promise((resolve) =>
                    signal.addEventListener("abort", () => resolve({ allowed: true }), {
                        once: true,
                    }),
                );
            },
            onEvent,
        };
    }

    /**
     * Run the recorded plan like a later run, from the start page in the
     * chosen browser state, and report every step to the pilot. Heals are
     * kept in the plan; the browser stays where the run ended.
     *
     * @param input The pilot's test_run input.
     * @returns Report for the pilot.
     */
    private async testRun(input: TestRunInput): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        if (this.openFrames.length > 0) {
            return {
                ok: false,
                message:
                    "A loop or path is still open: close it (end_loop / end_path) before a test run.",
            };
        }
        if (this.steps.length === 0) {
            return { ok: false, message: "Nothing is recorded yet." };
        }
        if (input.untilStep !== undefined && this.findStep(input.untilStep) === undefined) {
            return {
                ok: false,
                message: `There is no step ${input.untilStep}. Step ids: ${this.allStepIds().join(", ")}.`,
            };
        }
        const variables: RunVariables = { ...this.variables };
        for (const [name, value] of Object.entries(input.parameters ?? {})) {
            const parameter = this.parameters.find((candidate) => candidate.name === name);
            if (parameter === undefined) {
                return {
                    ok: false,
                    message: `${name} is not a parameter (parameters: ${this.parameters.map((p) => p.name).join(", ") || "none"}).`,
                };
            }
            variables[name] = { value, description: parameter.description };
        }
        const label = TEST_RUN_STARTS[input.start];
        let resetNote: string | undefined;
        if (input.start !== "as-is") {
            this.setActivity(`Test run: resetting the browser (${label})…`, true);
            await this.refreshHosts();
            const origins = [
                ...new Set([
                    new URL(this.start.startUrl).origin,
                    ...this.hosts.map((host) => `https://${host}`),
                ]),
            ];
            const { cookiesRemoved } = await driver.resetBrowserState(input.start, origins);
            resetNote = `${cookiesRemoved} cookies removed`;
        }
        this.setActivity(`Test run: opening ${this.start.startUrl}…`, true);
        try {
            await driver.goto(this.start.startUrl);
        } catch (error) {
            const reason = clip(errorText(error), 300);
            this.messages.push({
                role: "system",
                text: `Test run could not start: ${reason}`,
                at: new Date().toISOString(),
                testRun: "failed",
            });
            this.emit();
            return {
                ok: false,
                failure: `the start page did not open: ${reason}`,
                note: "Nothing of the plan ran. Look at the page: if the site itself is broken or slow, tell the user and offer to test again later — do not change the plan for it.",
            };
        }
        this.messages.push({
            role: "system",
            text: `Test run started (${label}${input.untilStep ? `, until step ${input.untilStep}` : ""}${input.maxItems !== undefined ? `, ${input.maxItems} per list` : ""}).${describeTestParameters(this.parameters, variables, input.parameters)}`,
            at: new Date().toISOString(),
            testRun: "started",
        });
        this.emit();
        const secrets = this.secretValues();
        const report: string[] = [];
        const allowed: string[] = [];
        const intentOf = (stepId: string) => this.findStep(stepId)?.intent ?? "";
        const downloadsBefore = driver.completedDownloads().length;
        const outcome = await runAutomation({
            driver,
            automation: this.draftAutomation(),
            variables,
            totp: this.totp,
            hooks: this.runHooks(
                (event) => {
                    const line = describeTestRunEvent(event, intentOf);
                    if (line !== undefined) {
                        report.push(clip(redactSecrets(line, secrets), 400));
                    }
                    if (event.type === "step-start") {
                        this.setActivity(`Test run: ${event.intent}…`);
                    } else if (event.type === "loop-item") {
                        this.setActivity(`Test run: entry ${event.index} — ${event.item}…`);
                    }
                },
                async (step) => {
                    allowed.push(step.id);
                    return { allowed: true };
                },
            ),
            signal: AbortSignal.any([
                this.lifetime.signal,
                ...(this.turnAbort ? [this.turnAbort.signal] : []),
                AbortSignal.timeout(TEST_RUN_TIMEOUT_MS),
            ]),
            loopItemLimit: input.maxItems ?? DEFAULT_TEST_LOOP_ITEMS,
            ...(input.untilStep === undefined ? {} : { stopAfter: input.untilStep }),
        });
        for (const [healedId, actions] of outcome.healed) {
            this.updateStep(healedId, { actions: [...actions] });
        }
        // The page no longer follows the last recorded step.
        this.lastRecordedId = undefined;
        const downloads = outcome.downloads
            .slice(downloadsBefore)
            .map((download) => download.suggestedFilename);
        const failure = outcome.failure
            ? { ...outcome.failure, reason: redactSecrets(outcome.failure.reason, secrets) }
            : undefined;
        this.messages.push({
            role: "system",
            text: failure
                ? `Test run failed at step ${failure.stepId}: ${clip(failure.reason, 300)}`
                : `Test run passed${outcome.stoppedAfter ? ` (stopped after step ${outcome.stoppedAfter})` : ""}.`,
            at: new Date().toISOString(),
            testRun: failure ? "failed" : "passed",
        });
        this.emit();
        return {
            ok: outcome.ok,
            start: input.start,
            ...(resetNote ? { reset: resetNote } : {}),
            ...(outcome.stoppedAfter ? { stoppedAfter: outcome.stoppedAfter } : {}),
            report:
                report.length > MAX_REPORT_LINES
                    ? [
                          ...report.slice(0, MAX_REPORT_LINES),
                          `… ${report.length - MAX_REPORT_LINES} more lines`,
                      ]
                    : report,
            ...(failure ? { failure } : {}),
            ...(outcome.healed.size > 0
                ? { healedSteps: [...outcome.healed.keys()], healed: "kept in the plan" }
                : {}),
            ...(allowed.length > 0
                ? {
                      askMeStepsAllowed: allowed,
                      askMe: "steps marked 'ask me' were let through without asking in this test; real runs ask the user",
                  }
                : {}),
            ...(downloads.length > 0 ? { downloads } : {}),
            ...(Object.keys(outcome.extracts).length > 0
                ? {
                      extracts: clip(redactSecrets(JSON.stringify(outcome.extracts), secrets)),
                  }
                : {}),
            url: await driver.url(),
            note: outcome.ok
                ? "Tell the user the result in a few lines. If a test with another start state is still open, suggest it; otherwise suggest finish."
                : "The browser stays where the run stopped. Look at the page (observe) and fix the plan with edit_steps: onlyIf / optional for a step only some runs need, another way through a branch (begin_path with addTo — the browser is in the state it starts from), a better instruction. Steps you record now are appended at the end of the plan (or the open loop / path); move them into place with edit_steps. Then test again (untilStep tests the part up to a step). If the cause is unclear, tell the user what you see and ask.",
        };
    }

    /** The innermost open loop, if any (a path may be open inside it). */
    private innermostLoop(): LoopFrame | undefined {
        return [...this.openFrames]
            .reverse()
            .find((frame): frame is LoopFrame => frame.kind === "loop");
    }

    /**
     * Find the rows of the list a loop goes through, from every entry the
     * page shows, read with `allEntries` (not recorded) — never from the
     * loop's own list: a filtered list would carry its filter's state
     * class (`unread`) into the row selector. Also checks that the current
     * entry is found in one of the rows.
     *
     * @param source Extract key of the loop's list.
     * @param items The loop's list.
     * @param allEntries Extract instruction for every entry of the list.
     * @returns The rows (with a warning when the current entry is in none), or why there are none.
     */
    private async findLoopList(
        source: string,
        items: readonly unknown[],
        allEntries: string,
    ): Promise<
        | (ListRows & { readonly warning?: string; readonly outsideEntries: readonly string[] })
        | { readonly reason: string }
    > {
        const driver = this.driver as StagehandDriver;
        const schema = this.extractSchemas[source];
        const linkFields = linkFieldNames(schema);
        this.setActivity("Reading every entry of the list to find its rows…", true);
        const entries = toArray(
            await driver.extract(this.modelVisibleText(allEntries), schema ?? { type: "object" }),
        );
        if (entries.length === 0) {
            return { reason: `allEntries read no entries ("${allEntries}")` };
        }
        this.setActivity("Finding the list's rows on the page…", true);
        const detection = await detectList(
            driver,
            entries.map((entry) => itemTexts(entry, linkFields)),
        );
        if ("reason" in detection) {
            return detection;
        }
        const outsideEntries = (detection.outside ?? []).map((index) =>
            clip(itemTexts(entries[index], linkFields).join(" · "), 120),
        );
        const current = await resolveInRow(
            driver,
            detection.row,
            ":scope",
            itemTexts(items[0], linkFields),
        );
        return current.selector === undefined
            ? {
                  ...detection,
                  outsideEntries,
                  warning: `the current entry is in none of the rows (${current.reason ?? "not found"})`,
              }
            : { ...detection, outsideEntries };
    }

    /**
     * Record an intervention the user already did while the pilot was still
     * deciding: it counts when the page after the last recorded step showed
     * the request (`onlyIf` held there, `until` did not) and `until` holds
     * now. Otherwise the refusal names the way out (edit_steps).
     *
     * @param step The intervention step without id.
     * @param onlyIf Its condition (may be empty).
     * @param problem Why it cannot be recorded the normal way.
     * @returns Tool result.
     */
    private async recordLateIntervention(
        step: Omit<Step, "id">,
        onlyIf: StepCondition,
        problem: string,
    ): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const lastId = this.lastRecordedId;
        const previous = lastId === undefined ? undefined : this.pageStates.get(lastId)?.after;
        const until = step.until ?? {};
        const { urlChanges: _urlChanges, ...pageUntil } = until;
        const refusal = (reason: string) => ({
            recorded: false,
            message: `${problem} Nothing was recorded (${reason}).`,
            hint: `If the user was simply quicker than you, add the step with edit_steps right after the step that led to the request (${lastId ?? "the last step"}), e.g. {"id":"s90","type":"intervention","intent":${JSON.stringify(step.intent)},"notice":${JSON.stringify(step.notice ?? "")},"until":${JSON.stringify(until)},"optional":true}. Runs skip an intervention whose \`until\` already holds, so it needs no onlyIf.`,
        });
        if (lastId === undefined || previous === undefined) {
            return refusal("no page was recorded after the last step to compare with");
        }
        if (
            Object.keys(onlyIf).length > 0 &&
            checkOnSnapshot(onlyIf, previous).failures.length > 0
        ) {
            return refusal(`the condition did not hold after ${lastId} either`);
        }
        const isDoneBefore =
            Object.keys(pageUntil).length > 0 &&
            checkOnSnapshot(pageUntil, previous).failures.length === 0;
        if (isDoneBefore) {
            return refusal(`\`until\` already held after ${lastId}`);
        }
        const isDoneNow = (
            await waitForOutcome(driver, until, 0, 0, { referenceUrl: previous.url })
        ).held;
        if (!isDoneNow) {
            return refusal("`until` does not hold now either");
        }
        const after = redactSnapshot(await waitForStablePage(driver), this.secretValues());
        const stepId = this.record(
            { ...step, ...(Object.keys(onlyIf).length > 0 ? { onlyIf } : {}) } as Omit<Step, "id">,
            { before: previous, after },
        );
        return {
            recorded: true,
            stepId,
            note: `The user was quicker: the page after ${lastId} still asked, now it is done. Recorded after ${lastId}; runs ask the user the same way and skip it when \`until\` already holds.`,
            change: summarizeChange(diffSnapshots(previous, after)),
        };
    }

    /**
     * The find tool: search the element with the query (the run's values
     * spelled out), note where it sits in the loop's rows, do the method on
     * it and record a find step — the search, never the element.
     *
     * @param input The pilot's input.
     * @param options Shared step options (condition, optional), already checked.
     * @returns Tool result.
     */
    private async findAndAct(
        input: {
            readonly query: string;
            readonly method: FindMethod;
            readonly value?: string;
            readonly intent: string;
            readonly download?: boolean;
            readonly record?: boolean;
        },
        options: StepOptionsResult,
    ): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const isRecorded = input.record !== false;
        if (isRecorded && options.problem !== undefined) {
            return { recorded: false, message: options.problem };
        }
        const secretNames = this.secrets.map((secret) => secret.variable);
        const namedSecrets = referencedVariables(input.query).filter(
            (name) => secretNames.includes(name) || name in this.totp,
        );
        if (namedSecrets.length > 0) {
            return {
                recorded: false,
                message: `Not done: the query names ${namedSecrets.map((n) => `%${n}%`).join(", ")}, a secret — its value would go to the model that searches. Describe the element without it.`,
            };
        }
        const variables = this.currentVariables();
        const unknown = referencedVariables(input.query).filter((name) => !(name in variables));
        if (unknown.length > 0) {
            return {
                recorded: false,
                message: `Not done: the query names ${unknown.map((n) => `%${n}%`).join(", ")}, which has no value here. Define the parameter first (define_parameter), or use the loop entry's fields.`,
            };
        }
        const hasArgument = isFindMethodWithArgument(input.method);
        if (hasArgument && (input.value === undefined || input.value === "")) {
            return { recorded: false, message: `Not done: ${input.method} needs a value.` };
        }
        if (!hasArgument && input.value !== undefined && input.value !== "") {
            return { recorded: false, message: "Not done: click takes no value." };
        }
        const visibleVariables = withoutSecrets(variables, secretNames);
        const query = withVisibleValues(input.query, variables, secretNames);
        const downloadsBefore = driver.completedDownloads().length;
        const before = await snapshotPage(driver).catch(() => snapshotFromText("", ""));
        const candidates = await driver.observe(query);
        const chosen = candidates[0];
        if (chosen === undefined) {
            return {
                recorded: false,
                message: `Nothing on the page matches the search "${query}". Look at the page (read_page) and describe the element the way the page shows it.`,
            };
        }
        const chosenText = await elementText(driver, chosen.selector);
        const queryValues = referencedVariables(input.query);
        const lookAlike = lookAlikeProblem(
            input.query,
            visibleVariables,
            await lookAlikes(
                driver,
                chosen.selector,
                queryValues.flatMap((name) => {
                    const value = visibleVariables[name]?.value;
                    return value === undefined ? [] : [value];
                }),
            ),
        );
        if (lookAlike?.refuse) {
            return {
                recorded: false,
                chose:
                    chosenText === undefined
                        ? chosen.description
                        : `${chosen.description} — text: "${chosenText}"`,
                message: lookAlike.message,
            };
        }
        const loop = isRecorded ? this.innermostLoop() : undefined;
        const place =
            loop?.row === undefined
                ? undefined
                : await locateInRow(driver, loop.row, chosen.selector);
        const action: Action = {
            selector: chosen.selector,
            description: chosen.description,
            method: input.method,
            arguments: hasArgument ? [input.value ?? ""] : [],
        };
        try {
            await driver.replay(action, variables);
        } catch (error) {
            return {
                recorded: false,
                chose: chosen.description,
                message: `The element was found, but ${input.method} failed: ${errorText(error)}`,
            };
        }
        if (input.download && isRecorded) {
            const check = await waitForOutcome(driver, { downloads: 1 }, downloadsBefore, 30_000);
            if (!check.held) {
                return {
                    recorded: false,
                    chose: chosen.description,
                    failures: check.failures,
                    hint: "The click ran but no file arrived. Maybe it opened a page or a dialog first — look at the change and continue from there.",
                };
            }
        }
        const inRow = place !== undefined && !("reason" in place) ? place.inRow : undefined;
        const recorded = await this.recordWithChange(
            before,
            {
                type: "find",
                intent: input.intent,
                find: {
                    query: input.query,
                    method: input.method,
                    ...(hasArgument ? { arguments: [input.value ?? ""] } : {}),
                    ...(inRow === undefined ? {} : { inRow }),
                },
                ...(options.fields ?? {}),
            },
            [chosen.description],
            downloadsBefore,
            isRecorded,
        );
        const expectation = recorded.expectation;
        const namesValue =
            typeof expectation === "object" &&
            expectation !== null &&
            queryValues.some((name) => JSON.stringify(expectation).includes(`%${name}%`));
        const notes = [
            lookAlike?.message,
            literalValueHint(input.query, visibleVariables),
            isRecorded && queryValues.length > 0 && !namesValue && !input.download
                ? `The check does not name ${queryValues.map((n) => `%${n}%`).join(", ")}, so a run that picks a wrong element would pass this step. If the page now shows the chosen value in a place only the opened detail has (a dialog heading, a detail title, the URL), set_expectation with the %variable% in it.`
                : undefined,
            loop !== undefined && inRow !== undefined
                ? `In the entry's row (rows ${loop.row}, element ${inRow}): runs look there first, then search the whole page.${referencedVariables(input.query).some((name) => name === loop.as || name.startsWith(`${loop.as}_`)) ? "" : ` The query does not name the entry (%${loop.as}_…%): when the row lookup fails, the search would take any row — name the entry with edit_steps.`}`
                : undefined,
            loop !== undefined && inRow === undefined
                ? `Not in a row of the list (${place !== undefined && "reason" in place ? place.reason : "the loop has no rows"}): runs search the whole page with the query and the entry's values.`
                : undefined,
        ].filter((note): note is string => note !== undefined);
        return {
            ...recorded,
            chose:
                chosenText === undefined
                    ? chosen.description
                    : `${chosen.description} — text: "${chosenText}"`,
            ...(candidates.length > 1
                ? {
                      candidates: `${candidates.length} elements matched; the first was taken. If it is the wrong one, make the query more specific.`,
                  }
                : {}),
            ...(notes.length > 0 ? { notes } : {}),
        };
    }

    /**
     * A check or condition with the recording's current non-secret values
     * inserted for its `%variables%` (checked now on the page).
     *
     * @param check Expectation or condition.
     * @returns The check to evaluate.
     * @throws {Error} When it names a variable without a value.
     */
    private withRecordingValues<T extends ExpectedOutcome>(check: T): T {
        return (
            conditionWithValues(
                check,
                withoutSecrets(
                    this.currentVariables(),
                    this.secrets.map((secret) => secret.variable),
                ),
            ) ?? check
        );
    }

    /**
     * Put `%variables%` in place of the values of parameters, secrets and
     * the loop's current entry, so a text recorded now (an action's
     * description) fits every run and entry.
     *
     * @param text Text with concrete values.
     * @returns The text with placeholders.
     */
    private withPlaceholders(text: string): string {
        const values = Object.entries({ ...this.variables, ...this.loopVariables })
            .map(([name, variable]) => [name, variable.value.trim()] as const)
            .filter(([, value]) => value.length >= 3 && !/^(true|false|null)$/i.test(value))
            .sort(([, a], [, b]) => b.length - a.length);
        let result = text;
        for (const [name, value] of values) {
            result = result.split(value).join(`%${name}%`);
        }
        return result;
    }

    /**
     * Close a path that joins an existing branch: the branch's expectation
     * (all paths end in the same state) must hold now; the path is appended.
     *
     * @param frame The open path (innermost).
     * @param given Expectation the pilot gave (used when the branch has none).
     * @returns Tool result.
     */
    private async joinBranch(
        frame: PathFrame,
        given: ExpectedOutcome,
    ): Promise<Record<string, unknown>> {
        const driver = this.driver as StagehandDriver;
        const branch = frame.addTo === undefined ? undefined : this.findStep(frame.addTo);
        if (branch?.type !== "branch" || branch.paths === undefined) {
            this.openFrames.pop();
            this.emit();
            return {
                ok: false,
                message: `The branch ${frame.addTo} is gone (edited away); the path's steps were dropped.`,
            };
        }
        const hasGiven = Object.keys(given).length > 0;
        const target = branch.expected ?? (hasGiven ? given : undefined);
        if (target !== undefined) {
            const check = await waitForOutcome(driver, target, 0, 3000);
            if (!check.held) {
                return {
                    ok: false,
                    failures: check.failures,
                    message: `All paths of a branch end in the same state; ${branch.id} expects ${JSON.stringify(target)}. Record the missing steps of this path first, then call end_path again (the path is still open).`,
                };
            }
        }
        this.openFrames.pop();
        let number = branch.paths.length + 1;
        while (branch.paths.some((path) => path.id === `p${number}`)) {
            number++;
        }
        const pathId = `p${number}`;
        this.updateStep(branch.id, {
            paths: [
                ...branch.paths,
                {
                    id: pathId,
                    ...(frame.when ? { when: frame.when } : {}),
                    intent: frame.intent,
                    steps: frame.body,
                },
            ],
            ...(branch.expected === undefined && hasGiven ? { expected: given } : {}),
        });
        if (frame.before !== undefined) {
            this.pageStates.set(pathStateKey(branch.id, pathId), { before: frame.before });
        }
        this.lastRecordedId = branch.id;
        return {
            ok: true,
            stepId: branch.id,
            pathId,
            paths: branch.paths.length + 1,
            ...(branch.expected !== undefined && hasGiven
                ? {
                      note: `The branch keeps its expectation ${JSON.stringify(branch.expected)}; change it with edit_steps if needed.`,
                  }
                : {}),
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
 * Whether expectation or condition values would store a secret: its value
 * or a `%variable%` placeholder (checks are compared literally).
 *
 * @param values Field values.
 * @param secrets Secret values.
 * @returns True when one of them does.
 */
function exposesSecret(values: readonly unknown[], secrets: readonly SecretValue[]): boolean {
    return values.some(
        (value) =>
            typeof value === "string" &&
            (hasSecret(value, secrets) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value)),
    );
}

/**
 * A condition with only its set, non-empty fields (a URL pattern
 * normalized, see {@link normalizeUrlPattern}).
 *
 * @param condition The pilot's condition.
 * @returns Clean condition.
 */
function conditionFields(condition: StepCondition | undefined): StepCondition {
    return {
        ...(condition?.urlMatches ? { urlMatches: normalizeUrlPattern(condition.urlMatches) } : {}),
        ...(condition?.visibleText ? { visibleText: condition.visibleText } : {}),
        ...(condition?.absentText ? { absentText: condition.absentText } : {}),
    };
}

/**
 * Why a condition cannot be used: it would store a secret, or its regex
 * is invalid.
 *
 * @param condition Condition.
 * @param secrets Secret values.
 * @returns The problem, or undefined when it is usable.
 */
function conditionProblem(
    condition: WaitCondition,
    secrets: readonly SecretValue[],
): string | undefined {
    if (exposesSecret(Object.values(condition), secrets)) {
        return "The condition contains a secret (or a %variable% standing for one). Use the URL or a text that is the same for everyone.";
    }
    if (condition.urlMatches !== undefined) {
        try {
            new RegExp(condition.urlMatches);
        } catch (error) {
            return `invalid regex: ${String(error)}`;
        }
    }
    return undefined;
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
 * Step fields from the shared options, or why they cannot be used
 * (`isNotHolding`: the condition does not hold on the page right now).
 */
type StepOptionsResult =
    | {
          readonly fields: Pick<Step, "onlyIf" | "optional">;
          readonly problem?: undefined;
          readonly isNotHolding?: undefined;
      }
    | { readonly problem: string; readonly isNotHolding?: boolean; readonly fields?: undefined };

/** Options act and goto share. */
interface StepOptionInput {
    readonly record?: boolean;
    readonly optional?: boolean;
    readonly onlyIfUrlMatches?: string;
    readonly onlyIfVisibleText?: string;
}

/** Tools a pilot uses to look around; a call of one that leaves the plan unchanged counts as exploring. */
const EXPLORING_TOOLS = new Set([
    "observe",
    "read_page",
    "extract",
    "act",
    "goto",
    "wait",
    "edit_steps",
]);

/** Told when a login is recorded outside a branch path. */
const LOGIN_HINT =
    "This looks like a login, and no path is open. A login belongs in a branch path (later runs may start logged in): if you have not recorded its steps yet, call begin_path first (when = a text only the logged-out page shows). Steps already recorded go into the path with edit_steps (a bare {id} inside the path's steps moves the step there).";

/** How long a click that changed nothing visible gets for a download to begin. */
const DOWNLOAD_BEGIN_GRACE_MS = 2000;

/** Lines read_page returns at most. */
const READ_PAGE_LINE_LIMIT = 1500;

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

/** Tools whose action may open a tab. */
const OPENS_TABS = new Set(["act", "goto"]);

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
    return `[Recorder note] You made ${calls} tool calls in a row without recording anything, changing the plan or changing the page. Stop exploring: tell the user in a few lines what you tried and found, and ask how to go on. You cannot call tools in this answer — write plain text only, no tool call syntax.`;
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

/** Input of the pilot's test_run tool. */
interface TestRunInput {
    readonly start: "restarted" | "as-is" | "fresh";
    readonly untilStep?: string;
    readonly parameters?: Readonly<Record<string, string>>;
    readonly maxItems?: number;
}

/**
 * The parameter values a test run uses, for its chat note (never secrets:
 * only defined parameters are listed).
 *
 * @param parameters The recording's parameters.
 * @param variables Values of the run.
 * @param given Values the pilot passed for this run.
 * @returns Text starting with a line break, or "" without parameters.
 */
function describeTestParameters(
    parameters: readonly { readonly name: string }[],
    variables: RunVariables,
    given: Readonly<Record<string, string>> | undefined,
): string {
    if (parameters.length === 0) {
        return "";
    }
    const lines = parameters.map((parameter) => {
        const value = variables[parameter.name]?.value;
        const source = given?.[parameter.name] !== undefined ? "" : " (as recorded)";
        return `%${parameter.name}% = ${value === undefined ? "(no value)" : JSON.stringify(value)}${source}`;
    });
    return `\nWith ${lines.join(", ")}`;
}

/** Start states of a test run, in words. */
const TEST_RUN_STARTS: Record<TestRunInput["start"], string> = {
    restarted: "browser restarted, like the next run",
    "as-is": "browser as it is now",
    fresh: "fresh browser, like the first run",
};

/** Entries per loop in a test run, unless the pilot says otherwise. */
const DEFAULT_TEST_LOOP_ITEMS = 2;

/** Longest a test run may take (logins with app approvals included). */
const TEST_RUN_TIMEOUT_MS = 20 * 60_000;

/** Report lines a test run gives the pilot at most. */
const MAX_REPORT_LINES = 80;

/**
 * A test run's progress event as a report line for the pilot.
 *
 * @param event Runner event.
 * @param intentOf A step's intent by id.
 * @returns Line, or undefined for events not worth reporting.
 */
function describeTestRunEvent(
    event: RunEvent,
    intentOf: (stepId: string) => string,
): string | undefined {
    const name = (stepId: string) => `${stepId} "${intentOf(stepId)}"`;
    switch (event.type) {
        case "step-done":
            return `${name(event.stepId)}: done${event.healed ? " (healed)" : ""}`;
        case "step-skipped":
            return `${name(event.stepId)}: skipped — ${event.reason}`;
        case "step-failed":
            return `${name(event.stepId)}: FAILED — ${event.reason}`;
        case "heal":
            return `${event.stepId}: repair (${event.stage}) ${event.ok ? "worked" : "failed"} — ${event.detail}`;
        case "branch":
            return `${event.stepId}: took path ${event.pathId} (${event.condition})`;
        case "intervention":
            return `${event.stepId}: user intervention ${event.status === "not-needed" ? "not needed (already done)" : event.status}`;
        case "extract-retry":
            return `${event.stepId}: the list was empty, read again after a second — ${event.isEmpty ? "still empty" : "now with entries"}`;
        case "repeat":
            return `${event.stepId}: ${event.reached ? "target reached" : "target NOT reached"} after ${event.rounds} repeat(s)`;
        case "dialog":
            return event.isExpected
                ? `${event.stepId}: answered the ${event.dialogType} "${event.message}" with ${event.accepted ? "OK" : "Cancel"}`
                : `${event.stepId}: CANCELLED an unexpected ${event.dialogType} "${event.message}" before the step (no step answers it)`;
        case "loop-item":
            return `${event.stepId}: entry ${event.index} — ${event.item}`;
        case "loop-refresh":
            return `${event.stepId}: list read again, ${event.remaining} entries left`;
        case "find":
            return `${event.stepId}: find${event.attempt > 1 ? " (2nd search)" : ""} chose ${event.via === "row" ? "in the entry's row" : `by search (${event.candidates ?? 0} candidate(s))`}: ${event.chose}${event.rowProblem ? ` — row not used: ${event.rowProblem}` : ""}`;
        case "consent":
            return `${event.stepId}: cookie banner ${event.dismissed ? "dismissed" : "not dismissed"} — ${event.detail}`;
        default:
            return undefined;
    }
}

/** Longest a loop trial (end_loop) may run. */
const LOOP_TRIAL_TIMEOUT_MS = 15 * 60_000;

/**
 * Live status for a loop trial's progress.
 *
 * @param loopId The loop's step id.
 * @param event Runner event.
 * @returns Status text, or undefined for events not worth showing.
 */
function describeTrialEvent(loopId: string, event: RunEvent): string | undefined {
    switch (event.type) {
        case "loop-item":
            return event.stepId === loopId
                ? `Trying the loop for entry ${event.index + 1}: ${event.item}…`
                : undefined;
        case "loop-refresh":
            return `Read the list again: ${event.remaining} entries left…`;
        case "step-start":
            return `Loop trial: ${event.intent}…`;
        case "heal":
            return `Loop trial: repairing ${event.stepId} (${event.stage})…`;
        case "step-failed":
            return `Loop trial: ${event.stepId} failed — ${clip(event.reason, 160)}`;
        default:
            return undefined;
    }
}

/** Input of the pilot's `repeat` tool. */
interface RepeatToolInput {
    readonly instruction: string;
    readonly intent: string;
    readonly untilVisibleText?: string;
    readonly untilUrlMatches?: string;
    readonly untilAbsentText?: string;
    readonly maxRepeats?: number;
}

/** maxRepeats of a repeat step when the pilot gives none. */
const DEFAULT_MAX_REPEATS = 10;

/** Output tokens (reasoning included) per pilot model call. */
const PILOT_MAX_OUTPUT_TOKENS = 8000;

/** JSON Schema of a plan (a step list), shown to the pilot. */
const PLAN_JSON_SCHEMA = (() => {
    const { $schema: _schema, ...schema } = z.toJSONSchema(z.array(StepSchema), { io: "input" });
    return JSON.stringify(schema);
})();

/** What the pilot is told while a native dialog blocks the page. */
const DIALOG_NOTE =
    "The page waits on this dialog and does nothing else until it is answered: call answer_dialog (accept=true = OK, false = Cancel). The answer is recorded as its own step; later runs answer the same way.";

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

/** Plain-language names of the pilot's tools for the live status. */
const TOOL_LABELS: Record<string, string> = {
    goto: "opening a page",
    answer_dialog: "answering a dialog",
    act: "an action on the page",
    repeat: "repeating an action",
    extract: "reading data from the page",
    observe: "looking at the page",
    define_parameter: "a placeholder",
    request_secret: "asking you for a login value",
    request_user_code: "asking you for a code",
    begin_loop: "a loop",
    end_loop: "closing the loop",
    begin_path: "a path for one case",
    end_path: "closing the path",
    request_user_intervention: "waiting for you",
    edit_steps: "editing the step list",
    set_expectation: "adjusting a step's check",
    wait: "waiting for the page",
    test_run: "a test run",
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
        case "goto":
            return `Opening ${field("url")}…`;
        case "answer_dialog":
            return (input as { accept?: unknown } | null)?.accept === true
                ? "Answering the page's dialog with OK…"
                : "Answering the page's dialog with Cancel…";
        case "act":
            return `On the page: ${field("instruction") || field("intent")}…`;
        case "repeat":
            return `Repeating “${field("instruction")}” until the target shows…`;
        case "extract":
            return `Reading from the page: ${field("instruction") || field("key")}…`;
        case "observe":
            return `Looking at the page: ${field("instruction")}…`;
        case "define_parameter":
            return `Turning “${field("currentValue")}” into the placeholder %${field("name")}%…`;
        case "request_secret":
        case "request_user_code":
            return `Asking you: ${field("label")}…`;
        case "begin_loop":
            return `Starting a loop over ${field("source")}…`;
        case "end_loop":
            return "Closing the loop…";
        case "begin_path":
            return `Starting a path: ${field("intent")}…`;
        case "end_path":
            return "Closing the path…";
        case "request_user_intervention":
            return `Waiting for you: ${field("notice")}…`;
        case "edit_steps":
            return input && typeof input === "object" && "steps" in input
                ? "Rewriting the step list…"
                : "Looking at the recorded steps…";
        case "set_expectation":
            return "Choosing a check that will still hold on later runs…";
        case "wait":
            return "Waiting for the page to show what we need…";
        case "test_run":
            return `Starting a test run (${TEST_RUN_STARTS[field("start") as TestRunInput["start"]] ?? field("start")})…`;
        case "finish":
            return "Checking the result and wrapping up…";
        default:
            return `Working: ${name}…`;
    }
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

/**
 * One-line summary of a finished recording for the review panel.
 *
 * @param extractCount Number of extracted results.
 * @param fileCount Number of downloaded files.
 * @param check Control check outcome, when the pilot gave one.
 * @returns E.g. "2 result(s) extracted, 1 file(s) downloaded, control check confirmed — …".
 */
function recordingSummary(
    extractCount: number,
    fileCount: number,
    check: RecordingResult["check"],
): string {
    const parts = [
        ...(extractCount > 0 ? [`${extractCount} result(s) extracted`] : []),
        ...(fileCount > 0 ? [`${fileCount} file(s) downloaded`] : []),
        ...(check
            ? [
                  `control check ${check.achieved ? "confirmed" : "not confirmed"} — ${check.evidence}`,
              ]
            : []),
    ];
    return parts.length > 0 ? parts.join(", ") : "Done";
}
