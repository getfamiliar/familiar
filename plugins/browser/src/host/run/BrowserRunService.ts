import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
    AgentRunRow,
    EventRow,
    HostContext,
    HostLanguageModel,
    Logger,
} from "@getfamiliar/shared";
import { type BrowserSettings, readBrowserSettings } from "../BrowserConfig.js";
import { currentTimeNote, userTimezone } from "../CurrentTime.js";
import {
    bindParameters,
    CHECK_SCHEMA,
    checkInstruction,
    MissingParametersError,
    summarizeRun,
} from "../pilot/Pilot.js";
import { Screencaster } from "../record/Screencaster.js";
import { BrowserSession } from "../runtime/BrowserSession.js";
import { createModelBridge } from "../runtime/ModelBridge.js";
import {
    type Action,
    type Automation,
    allSteps,
    mapChildSteps,
    type Step,
} from "../store/Automation.js";
import { AutomationNotFoundError, type AutomationStore } from "../store/AutomationStore.js";
import type { RunLogEntry } from "../web/Protocol.js";
import type { BrowserPool } from "./BrowserPool.js";
import { type CompletedDownload, StagehandDriver } from "./Driver.js";
import { RunLog } from "./RunLog.js";
import { type RunEvent, type RunHooks, runAutomation } from "./Runner.js";
import type { RunResult, RunRow, RunStore } from "./RunStore.js";
import { parseTotpSecret, type RunVariables, type TotpParameters } from "./Variables.js";

/** Paths of the plugin's image, seccomp profile and egress script. */
export interface BrowserResources {
    readonly seccompProfile: string;
    readonly egressScript: string;
}

/** Platform hooks for a run (approval gate, user input), built per run. */
export type RunHookFactory = (
    run: RunRow,
    automation: Automation,
    signal: AbortSignal,
) => Omit<RunHooks, "onEvent">;

/** Topic of the record-only event a web UI test run is filed under. */
export const BROWSER_RUN_TOPIC = "browser:run";

/** Dependencies of {@link BrowserRunService}. */
export interface BrowserRunServiceDeps {
    readonly ctx: HostContext;
    readonly store: AutomationStore;
    readonly runs: RunStore;
    readonly pool: BrowserPool;
    readonly resources: BrowserResources;
    /** Resolves the local browser image tag (built/pulled once). */
    readonly image: () => Promise<string>;
    readonly hooks: RunHookFactory;
    readonly log: Logger;
}

/** A run event with the run it belongs to (live UI). */
export interface RunUpdate {
    readonly runId: string;
    readonly automationId: string;
    readonly event:
        | RunEvent
        | {
              readonly type: "run-status";
              readonly status: RunRow["status"];
              readonly error?: string;
          };
}

/** A run in progress, as far as viewers need it. */
interface LiveRun {
    readonly log: RunLog;
    /** Starts the screencast; set while the run's browser is open. */
    startFrames?: () => Promise<Screencaster>;
    /** The started screencast (shared by all viewers). */
    frames?: Promise<Screencaster | undefined>;
}

/** How long a finished run stays live, for viewers that attach right then. */
const LIVE_LINGER_MS = 10_000;

/** The agent may not start this automation from an unprivileged run. */
export class PrivilegedAutomationError extends Error {
    constructor(readonly automationId: string) {
        super(
            `Browser automation "${automationId}" may only be started from a privileged run (it is marked requiresPrivileged, e.g. because it changes something). Ask the user to start it from the chat.`,
        );
        this.name = "PrivilegedAutomationError";
    }
}

/**
 * Runs browser automations: queue (pool), one browser session per run,
 * parameter binding, the runner with its heal ladder, result assembly
 * (scratch files for the agent, markdown summary, control check),
 * persisting heals after a fully successful run, and settling the
 * suspended agent tool call.
 */
export class BrowserRunService {
    private readonly controllers = new Map<string, AbortController>();
    private readonly live = new Map<string, LiveRun>();
    private readonly listeners = new Set<(update: RunUpdate) => void>();
    private stopped = false;

    constructor(private readonly deps: BrowserRunServiceDeps) {}

    /**
     * Prepare: schema, and fail runs a previous daemon left unfinished
     * (their suspended tool calls get an error instead of waiting forever).
     */
    async start(): Promise<void> {
        await this.deps.runs.ensureSchema();
        for (const waitId of await this.deps.runs.failInterrupted()) {
            await this.deps.ctx.toolWaits.settle(waitId).catch(() => undefined);
        }
    }

    /** Abort running runs (plugin stop). */
    async stop(): Promise<void> {
        this.stopped = true;
        for (const controller of this.controllers.values()) {
            controller.abort("plugin stopped");
        }
    }

    /**
     * Subscribe to live run updates.
     *
     * @param listener Callback.
     * @returns Unsubscribe.
     */
    subscribe(listener: (update: RunUpdate) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * Log of a run that is queued or running (or just finished).
     *
     * @param runId Run.
     * @returns The live log, or undefined for other runs.
     */
    liveLog(runId: string): RunLog | undefined {
        return this.live.get(runId)?.log;
    }

    /**
     * The log of any run: the live one, else the run's JSONL file.
     *
     * @param run Run.
     * @returns Entries in order.
     */
    async readLog(run: RunRow): Promise<RunLogEntry[]> {
        const live = this.live.get(run.id);
        if (live) {
            return [...live.log.entries];
        }
        return RunLog.read(this.logFile(run));
    }

    /**
     * The screencast of a running run's browser, started on first demand.
     *
     * @param runId Run.
     * @returns The screencast, or undefined while (or once) there is no browser.
     */
    async frames(runId: string): Promise<Screencaster | undefined> {
        const live = this.live.get(runId);
        if (!live?.startFrames) {
            return undefined;
        }
        live.frames ??= live.startFrames().catch((error: unknown) => {
            this.deps.log.warn(
                `browser: live view of run ${runId} could not start: ${error instanceof Error ? error.message : String(error)}`,
            );
            live.frames = undefined;
            return undefined;
        });
        return live.frames;
    }

    /**
     * JSONL log file of a run.
     *
     * @param run Run.
     * @returns Path.
     */
    private logFile(run: RunRow): string {
        return path.join(this.deps.store.runsDir(run.automationId), `${run.id}.jsonl`);
    }

    /**
     * Start a run for a suspended agent tool call.
     *
     * @returns The queued run.
     * @throws {AutomationNotFoundError} / {PrivilegedAutomationError}.
     */
    async requestFromAgent(request: {
        automationId: string;
        prompt: string;
        waitId: string;
        event: EventRow;
        agentrun: AgentRunRow;
    }): Promise<RunRow> {
        const automation = await this.deps.store.get(request.automationId);
        if (automation.requiresPrivileged && !request.agentrun.privileged) {
            throw new PrivilegedAutomationError(automation.id);
        }
        const run = await this.deps.runs.insert({
            id: newRunId(),
            automationId: automation.id,
            origin: "agent",
            waitId: request.waitId,
            eventId: request.event.id,
            agentrunId: request.agentrun.id,
            prompt: request.prompt,
        });
        for (const waitId of await this.deps.runs.supersede(
            request.agentrun.id,
            automation.id,
            run.id,
        )) {
            await this.deps.ctx.toolWaits.settle(waitId).catch(() => undefined);
        }
        this.schedule(run);
        return run;
    }

    /**
     * Start a test run from the web UI.
     *
     * @param automationId Automation.
     * @param prompt Optional request text.
     * @returns The queued run.
     */
    async requestFromUi(automationId: string, prompt: string): Promise<RunRow> {
        await this.deps.store.get(automationId);
        // A test run has no agent event; approvals and code prompts need an
        // origin, so the run is filed under a record-only event.
        const origin = await this.deps.ctx.events.emit({
            topic: BROWSER_RUN_TOPIC,
            isExactTopic: true,
            state: "done",
            prompt: `Test run of browser automation "${automationId}"${prompt ? `: ${prompt}` : ""}`,
        });
        const run = await this.deps.runs.insert({
            id: newRunId(),
            automationId,
            origin: "ui",
            eventId: origin.id,
            prompt,
        });
        this.schedule(run);
        return run;
    }

    /**
     * Run in the background; never throws.
     *
     * @param run Queued run.
     */
    private schedule(run: RunRow): void {
        void this.execute(run).catch((error: unknown) => {
            this.deps.log.error(
                `browser: run ${run.id} of "${run.automationId}" crashed: ${error instanceof Error ? error.message : String(error)}`,
            );
        });
    }

    /**
     * Emit a live update.
     *
     * @param update Update.
     */
    private emit(update: RunUpdate): void {
        for (const listener of this.listeners) {
            try {
                listener(update);
            } catch {
                // a broken listener must not break the run
            }
        }
    }

    /**
     * Execute one run end to end and settle its tool wait.
     *
     * @param run Queued run.
     */
    private async execute(run: RunRow): Promise<void> {
        const controller = new AbortController();
        this.controllers.set(run.id, controller);
        const runDir = path.join(this.deps.store.runsDir(run.automationId), run.id);
        await fs.mkdir(runDir, { recursive: true });
        const log = new RunLog(this.logFile(run), (error) =>
            this.deps.log.warn(
                `browser: writing the log of run ${run.id} failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
        );
        const live: LiveRun = { log };
        this.live.set(run.id, live);
        const appendLog = (entry: { type: string; [field: string]: unknown }): void =>
            log.append(entry);
        appendLog({ type: "queued", prompt: run.prompt, origin: run.origin });
        let release: (() => void) | undefined;
        let session: BrowserSession | undefined;
        try {
            if (this.stopped) {
                throw new Error("the browser plugin is stopping");
            }
            release = await this.deps.pool.acquire(run.automationId, controller.signal);
            const settings = readBrowserSettings(this.deps.ctx.config);
            const timer = setTimeout(
                () => controller.abort("run timeout"),
                settings.runTimeoutSeconds * 1000,
            );
            try {
                const automation = await this.deps.store.get(run.automationId);
                await this.deps.runs.markRunning(run.id, automation.version);
                this.emit({
                    runId: run.id,
                    automationId: run.automationId,
                    event: { type: "run-status", status: "running" },
                });
                appendLog({ type: "run-start", version: automation.version, prompt: run.prompt });
                const models = await this.resolveModels(settings);
                if (
                    models.vision === null &&
                    allSteps(automation.steps).some((step) => step.extract?.screenshot === true)
                ) {
                    this.deps.log.warn(
                        `browser: run ${run.id} of automation "${automation.id}" has screenshot extracts but no vision model (browser.models.vision); the executor gets the screenshots`,
                    );
                    appendLog({
                        type: "error",
                        message:
                            "screenshot extract without vision model (browser.models.vision): the executor gets the screenshots",
                    });
                }
                const { variables, totp } = await this.secretVariables(automation);
                log.setSecrets(
                    Object.entries(variables).map(([variable, entry]) => ({
                        variable,
                        value: entry.value,
                    })),
                );
                const parameters = await bindParameters(
                    models.pilot,
                    automation,
                    run.prompt,
                    currentTimeNote(userTimezone(this.deps.ctx.config)),
                );
                if (automation.parameters.length > 0) {
                    appendLog({
                        type: "parameters",
                        model: models.pilot.label,
                        values: parameters,
                    });
                }
                for (const [name, value] of Object.entries(parameters)) {
                    variables[name] = {
                        value,
                        description:
                            automation.parameters.find((p) => p.name === name)?.description ?? name,
                    };
                }
                session = await BrowserSession.start({
                    sessionId: run.id,
                    image: await this.deps.image(),
                    seccompProfile: this.deps.resources.seccompProfile,
                    egressScript: this.deps.resources.egressScript,
                    profileDir: this.deps.store.profileDir(automation.id),
                    downloadsDir: path.join(runDir, "downloads"),
                    allowedHosts: automation.domains,
                    enforceDomainPolicy: true,
                    memoryLimitMb: settings.memoryLimitMb,
                    width: settings.width,
                    height: settings.height,
                    locale: settings.locale,
                    domSettleTimeoutMs: settings.domSettleTimeoutMs,
                    stagehandLogLevel: settings.stagehandLogLevel,
                    log: this.deps.log,
                });
                const activeSession = session;
                appendLog({ type: "browser-ready", startupMs: session.startupMs });
                const llm = createModelBridge({
                    executor: models.executor,
                    currentTime: () => currentTimeNote(userTimezone(this.deps.ctx.config)),
                    ...(models.vision ? { vision: models.vision } : {}),
                    onCall: (call) => appendLog({ ...call, type: "llm", callKind: call.kind }),
                });
                const driver = new StagehandDriver(
                    (selfHeal) => activeSession.useStagehand(llm, selfHeal),
                    session.cdp,
                    automation.startUrl,
                );
                driver.onDiagnostic = (message) =>
                    this.deps.ctx.logger.warn(`browser run of ${automation.id}: ${message}`);
                driver.onDownloadCompleted = (download) =>
                    appendLog({
                        type: "download",
                        name: download.suggestedFilename,
                        bytes: download.bytes,
                    });
                live.startFrames = async () => {
                    const screencaster = new Screencaster(activeSession.cdp, {
                        width: settings.width,
                        height: settings.height,
                    });
                    await screencaster.start(await driver.pageTargetId());
                    return screencaster;
                };
                const outcome = await runAutomation({
                    driver,
                    automation,
                    variables,
                    totp,
                    hooks: {
                        ...this.deps.hooks(run, automation, controller.signal),
                        onEvent: (event) => {
                            appendLog({ ...event, type: "event", event: event.type });
                            this.emit({ runId: run.id, automationId: run.automationId, event });
                        },
                    },
                    signal: controller.signal,
                    outcomeTimeoutMs: settings.outcomeTimeoutSeconds * 1000,
                });
                if (!outcome.ok) {
                    const shot = await driver.screenshot().catch(() => undefined);
                    if (shot) {
                        await fs.writeFile(path.join(runDir, "failure.png"), shot);
                    }
                    const reason = `Step "${outcome.failure?.intent}" failed: ${outcome.failure?.reason}`;
                    await this.finish(
                        run,
                        "failed",
                        {
                            summary: reason,
                            ...(outcome.failure ? { failedStep: outcome.failure } : {}),
                            skippedSteps: outcome.skipped,
                        },
                        reason,
                        false,
                    );
                    return;
                }
                let check: RunResult["check"];
                if (automation.result.check) {
                    check = (await driver.extract(
                        checkInstruction(automation.result.check),
                        CHECK_SCHEMA,
                    )) as RunResult["check"];
                }
                const files = await this.collectFiles(
                    run,
                    runDir,
                    session.options.downloadsDir,
                    outcome.downloads,
                );
                const summary = await summarizeRun(models.pilot, {
                    automation,
                    prompt: run.prompt,
                    extracts: outcome.extracts,
                    downloads: outcome.downloads,
                    ...(check ? { check } : {}),
                    currentTime: currentTimeNote(userTimezone(this.deps.ctx.config)),
                }).catch(
                    (error: unknown) =>
                        `(summary failed: ${error instanceof Error ? error.message : String(error)})`,
                );
                const healedSteps = [...outcome.healed.keys()];
                if (healedSteps.length > 0) {
                    await this.persistHeals(automation, outcome.healed, appendLog);
                }
                const failedCheck = check !== undefined && !check.achieved;
                await this.finish(
                    run,
                    failedCheck ? "failed" : "succeeded",
                    {
                        summary,
                        ...(Object.keys(outcome.extracts).length > 0
                            ? { data: outcome.extracts }
                            : {}),
                        ...(files.length > 0 ? { files } : {}),
                        ...(check ? { check } : {}),
                        ...(healedSteps.length > 0 ? { healedSteps } : {}),
                        ...(outcome.skipped.length > 0 ? { skippedSteps: outcome.skipped } : {}),
                    },
                    failedCheck
                        ? `The control check did not confirm success: ${check?.evidence ?? ""}`
                        : null,
                    healedSteps.length > 0,
                );
            } finally {
                clearTimeout(timer);
            }
        } catch (error) {
            const message =
                error instanceof MissingParametersError || error instanceof AutomationNotFoundError
                    ? error.message
                    : `Browser automation run failed: ${error instanceof Error ? error.message : String(error)}`;
            appendLog({ type: "error", message });
            await this.finish(run, "failed", null, message, false);
        } finally {
            live.startFrames = undefined;
            const frames = await live.frames;
            live.frames = undefined;
            await frames?.stop().catch(() => undefined);
            await session?.close().catch(() => undefined);
            release?.();
            this.controllers.delete(run.id);
            void log
                .flushed()
                .then(() => setTimeout(() => this.live.delete(run.id), LIVE_LINGER_MS).unref());
        }
    }

    /**
     * Store the end, emit, settle the tool wait.
     */
    private async finish(
        run: RunRow,
        status: "succeeded" | "failed",
        result: RunResult | null,
        error: string | null,
        healed: boolean,
    ): Promise<void> {
        await this.deps.runs.finish(run.id, status, result, error, healed);
        this.live.get(run.id)?.log.append({
            type: "run-end",
            status,
            ...(error ? { error } : {}),
            ...(result?.summary ? { summary: result.summary } : {}),
        });
        this.emit({
            runId: run.id,
            automationId: run.automationId,
            event: { type: "run-status", status, ...(error ? { error } : {}) },
        });
        if (run.waitId) {
            await this.deps.ctx.toolWaits.settle(run.waitId).catch((settleError: unknown) => {
                this.deps.log.warn(
                    `browser: settling tool wait ${run.waitId} of run ${run.id} failed: ${settleError instanceof Error ? settleError.message : String(settleError)}`,
                );
            });
        }
    }

    /**
     * The run's models from `browser.models.*`: the pilot binds parameters
     * and summarizes, the executor serves Stagehand, the vision model reads
     * screenshot extracts.
     *
     * @param settings Browser settings.
     * @returns The models (vision null when not configured).
     */
    private async resolveModels(settings: BrowserSettings): Promise<{
        pilot: HostLanguageModel;
        executor: HostLanguageModel;
        vision: HostLanguageModel | null;
    }> {
        const inference = this.deps.ctx.inference;
        const { pilot, executor, vision } = settings.models;
        return {
            pilot: await inference.languageModel(pilot),
            executor: await inference.languageModel(executor),
            vision: vision ? await inference.languageModel(vision) : null,
        };
    }

    /**
     * Secrets of an automation as Stagehand variables (TOTP as generators).
     *
     * @throws If a secret is missing.
     */
    private async secretVariables(
        automation: Automation,
    ): Promise<{ variables: RunVariables; totp: Record<string, TotpParameters> }> {
        const variables: RunVariables = {};
        const totp: Record<string, TotpParameters> = {};
        for (const secret of automation.secrets) {
            let value: string;
            try {
                value = (await this.deps.ctx.secrets.get(secret.secret)).reveal();
            } catch (error) {
                throw new Error(
                    `The secret "${secret.secret}" (${secret.variable}) is not set — set it in the Browser page of the web UI. (${error instanceof Error ? error.message : String(error)})`,
                );
            }
            if (secret.kind === "totp") {
                totp[secret.variable] = parseTotpSecret(value);
            } else {
                variables[secret.variable] = {
                    value,
                    description: secret.description ?? secret.kind,
                };
            }
        }
        return { variables, totp };
    }

    /**
     * Hand downloads to the caller: into the event's scratch folder for
     * agent runs, into the run folder for UI runs.
     */
    private async collectFiles(
        run: RunRow,
        runDir: string,
        downloadsDir: string,
        downloads: readonly CompletedDownload[],
    ): Promise<{ name: string; bytes: number; path?: string }[]> {
        const names = uniqueNames(downloads.map((d) => d.suggestedFilename));
        const files: { name: string; bytes: number; path?: string }[] = [];
        if (run.origin === "agent" && run.eventId) {
            const paths = await this.deps.ctx.scratch.addFiles(
                run.eventId,
                downloads.map((download, index) => ({
                    name: names[index] ?? download.guid,
                    sourcePath: path.join(downloadsDir, download.guid),
                })),
            );
            downloads.forEach((download, index) => {
                files.push({
                    name: names[index] ?? download.guid,
                    bytes: download.bytes,
                    ...(paths[index] ? { path: paths[index] } : {}),
                });
            });
            return files;
        }
        await fs.mkdir(path.join(runDir, "files"), { recursive: true });
        for (const [index, download] of downloads.entries()) {
            const name = names[index] ?? download.guid;
            await fs.rename(
                path.join(downloadsDir, download.guid),
                path.join(runDir, "files", name),
            );
            files.push({ name, bytes: download.bytes });
        }
        return files;
    }

    /**
     * Write healed actions as a new version — only after a fully
     * successful run, and only if nobody changed the automation meanwhile.
     */
    private async persistHeals(
        used: Automation,
        healed: ReadonlyMap<string, readonly Action[]>,
        appendLog: (entry: { type: string; [field: string]: unknown }) => void,
    ): Promise<void> {
        const now = new Date().toISOString();
        const patch = (steps: readonly Step[]): Step[] =>
            steps.map((step) => {
                const actions = healed.get(step.id);
                return mapChildSteps(
                    actions ? { ...step, actions: [...actions], healedAt: now } : step,
                    patch,
                );
            });
        try {
            const { version: _v, createdAt: _c, updatedAt: _u, changeReason: _r, ...draft } = used;
            const saved = await this.deps.store.update(
                { ...draft, steps: patch(used.steps) },
                "healed",
                used.version,
            );
            appendLog({
                type: "healed-version",
                version: saved.version,
                steps: [...healed.keys()],
            });
        } catch (error) {
            appendLog({
                type: "heal-not-saved",
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }
}

/** New run id (also the container suffix). */
function newRunId(): string {
    return `r${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

/**
 * Safe, distinct file names from download suggestions.
 *
 * @param suggested Suggested names.
 * @returns Basenames without path or control characters, made unique.
 */
export function uniqueNames(suggested: readonly string[]): string[] {
    const seen = new Map<string, number>();
    return suggested.map((raw) => {
        const printable = [...path.basename(raw.replace(/\\/g, "/"))]
            .map((char) => {
                const code = char.charCodeAt(0);
                return code < 32 || code === 127 || char === "/" ? "_" : char;
            })
            .join("");
        const base = printable.replace(/^\.+/, "").slice(0, 120) || "download";
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        if (count === 0) {
            return base;
        }
        const ext = path.extname(base);
        return `${base.slice(0, base.length - ext.length)}-${count + 1}${ext}`;
    });
}
