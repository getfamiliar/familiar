import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import type { HostContext, WebPluginSocket, WebSocketPeer, WebUiEnv } from "@getfamiliar/shared";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import type { RecordingService } from "../record/RecordingService.js";
import { RecordingRequestError } from "../record/RecordingService.js";
import { accessGateLine, attentionOf } from "../run/Attention.js";
import type { BrowserPool } from "../run/BrowserPool.js";
import type { BrowserRunService } from "../run/BrowserRunService.js";
import type { RunRow, RunStore } from "../run/RunStore.js";
import {
    AUTOMATION_ID_PATTERN,
    type Automation,
    isValidDomainPattern,
} from "../store/Automation.js";
import { ImportInvalidError, parseExport, toExport } from "../store/AutomationExport.js";
import {
    AutomationExistsError,
    AutomationInvalidError,
    AutomationNotFoundError,
    type AutomationStore,
} from "../store/AutomationStore.js";
import {
    type AutomationEditDto,
    type AutomationImportDto,
    type AutomationListItem,
    RECORDING_CLOSE_CODES,
    RECORDING_SOCKET_PATH,
    type RecordingSaveDto,
    type RecordingStartDto,
    RUN_SOCKET_PATH,
    type RunDto,
    type RunViewClientMessage,
    type RunViewServerMessage,
} from "./Protocol.js";
import { parseRecordingClientMessage } from "./RecordingClientMessages.js";

/** Live state the controller needs (resolved per request: survives restarts). */
export interface BrowserWebDeps {
    readonly ctx: HostContext;
    readonly store: AutomationStore;
    readonly runs: RunStore;
    readonly service: BrowserRunService;
    readonly recordings: RecordingService;
    /** Which automations have a browser open (their profile is in use). */
    readonly pool: BrowserPool;
}

/** Serves the built page module. */
export interface PageAssetHandler {
    handle(c: Context): Promise<Response>;
}

/** Interval of SSE keep-alive comments. */
const KEEP_ALIVE_MS = 25_000;

/** Max size of a secret value posted from the page. */
const MAX_SECRET_BYTES = 16 * 1024;

/** Max size of an exported automation posted for import. */
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

/**
 * Map a run row for the UI.
 *
 * @param run Row.
 * @param hasScreenshot Whether a failure screenshot exists.
 * @returns DTO.
 */
function toRunDto(run: RunRow, hasScreenshot = false): RunDto {
    const result = run.result;
    return {
        id: run.id,
        automationId: run.automationId,
        origin: run.origin,
        status: run.status,
        prompt: run.prompt,
        error: run.error,
        healed: run.healed,
        versionUsed: run.versionUsed,
        createdAt: run.createdAt.toISOString(),
        finishedAt: run.finishedAt?.toISOString() ?? null,
        ...(result?.summary ? { summary: result.summary } : {}),
        ...(result?.files
            ? { files: result.files.map((f) => ({ name: f.name, bytes: f.bytes })) }
            : {}),
        ...(result?.healed ? { healedElements: result.healed } : {}),
        ...(result?.failure ? { failure: result.failure } : {}),
        hasFailureScreenshot: hasScreenshot,
    };
}

/**
 * The browser plugin's controller at `/plugins/browser` (behind the core
 * auth). Concrete routes only, so the page's own routes fall through to
 * the web UI.
 *
 * @param deps Current plugin state (throws while not running).
 * @param assets Page assets.
 * @returns Hono app.
 */
export function buildBrowserController(
    deps: () => BrowserWebDeps,
    assets: PageAssetHandler,
): Hono<WebUiEnv> {
    const app = new Hono<WebUiEnv>();
    app.get("/page/*", (c) => assets.handle(c));

    app.get("/api/automations", async (c) => {
        const { store, runs } = deps();
        const { automations, invalid } = await store.list();
        const recent = await runs.recent(undefined, 200);
        const finished = await runs.latestFinished();
        const items: AutomationListItem[] = automations.map((a) => {
            const last = recent.find((r) => r.automationId === a.id);
            const attention = attentionOf(finished.find((r) => r.automationId === a.id));
            return {
                id: a.id,
                description: a.description,
                ...(a.thumbnail ? { thumbnail: a.thumbnail } : {}),
                version: a.version,
                updatedAt: a.updatedAt,
                changeReason: a.changeReason,
                lineCount: a.script.split("\n").length,
                ...(last ? { lastRun: toRunDto(last) } : {}),
                ...(attention ? { attention } : {}),
                hasAccessGate: accessGateLine(a) !== undefined,
            };
        });
        const recordings = deps()
            .recordings.active()
            .map((r) => ({
                recordingId: r.recordingId,
                automationId: r.start.automationId,
                purpose: r.purpose,
            }));
        return c.json({ automations: items, invalid, recordings });
    });

    app.get("/api/automations/:id", async (c) => {
        const { store, runs } = deps();
        try {
            const automation = await store.get(c.req.param("id"));
            const history = await store.history(automation.id);
            const recent = await runs.recent(automation.id, 30);
            const runDtos = await Promise.all(
                recent.map(async (run) => toRunDto(run, await exists(failureShot(store, run)))),
            );
            const secretsSet = await Promise.all(
                automation.secrets.map(async (s) => ({
                    variable: s.variable,
                    isSet: await isSecretSet(deps().ctx, s.secret),
                })),
            );
            const openRecording = deps().recordings.findOpen(automation.id);
            const attention = attentionOf(
                recent.find((run) => run.status === "succeeded" || run.status === "failed"),
            );
            return c.json({
                automation,
                history,
                runs: runDtos,
                secrets: secretsSet,
                ...(openRecording
                    ? {
                          openRecordingId: openRecording.recordingId,
                          openRecordingPurpose: openRecording.purpose,
                      }
                    : {}),
                ...(attention ? { attention } : {}),
                hasAccessGate: accessGateLine(automation) !== undefined,
            });
        } catch (error) {
            return notFoundOr(c, error);
        }
    });

    app.get("/api/automations/:id/export", async (c) => {
        try {
            const automation = await deps().store.get(c.req.param("id"));
            return c.body(`${JSON.stringify(toExport(automation), null, 2)}\n`, 200, {
                "content-type": "application/json; charset=utf-8",
                "content-disposition": `attachment; filename="${automation.id}.automation.json"`,
                "x-content-type-options": "nosniff",
            });
        } catch (error) {
            return notFoundOr(c, error);
        }
    });

    app.post(
        "/api/imports",
        bodyLimit({
            maxSize: MAX_IMPORT_BYTES,
            onError: (c) => c.json({ error: "The file is too large." }, 413),
        }),
        async (c) => {
            const body = (await c.req.json().catch(() => null)) as AutomationImportDto | null;
            if (!body || typeof body.automationId !== "string") {
                return c.json({ error: "invalid body" }, 400);
            }
            try {
                const exported = parseExport(body.automation);
                const recording = await deps().recordings.importAutomation(
                    body.automationId.trim(),
                    exported,
                );
                return c.json({ recordingId: recording.recordingId });
            } catch (error) {
                if (error instanceof RecordingRequestError || error instanceof ImportInvalidError) {
                    return c.json({ error: error.message }, 400);
                }
                throw error;
            }
        },
    );

    app.get("/api/automations/:id/versions/:version", async (c) => {
        try {
            return c.json(
                await deps().store.getVersion(c.req.param("id"), Number(c.req.param("version"))),
            );
        } catch (error) {
            return notFoundOr(c, error);
        }
    });

    app.put("/api/automations/:id", async (c) => {
        const { store } = deps();
        const body = (await c.req.json().catch(() => null)) as AutomationEditDto | null;
        if (!body || typeof body.description !== "string" || !Array.isArray(body.domains)) {
            return c.json({ error: "invalid body" }, 400);
        }
        const badDomain = body.domains.find((d) => !isValidDomainPattern(d));
        if (badDomain !== undefined) {
            return c.json(
                {
                    error: `"${badDomain}" is not a domain pattern (example.com, *.example.com or *).`,
                },
                400,
            );
        }
        try {
            const current = await store.get(c.req.param("id"));
            const {
                version: _v,
                createdAt: _c,
                updatedAt: _u,
                changeReason: _r,
                ...draft
            } = current;
            const saved = await store.update(
                {
                    ...draft,
                    description: body.description,
                    domains: [...body.domains],
                    requiresPrivileged: body.requiresPrivileged === true,
                },
                "edited",
                body.expectedVersion,
            );
            return c.json(saved);
        } catch (error) {
            if (error instanceof Error && /changed meanwhile/.test(error.message)) {
                return c.json({ error: error.message }, 409);
            }
            return notFoundOr(c, error);
        }
    });

    app.post("/api/automations/:id/restore/:version", async (c) => {
        const { store } = deps();
        try {
            const old = await store.getVersion(c.req.param("id"), Number(c.req.param("version")));
            const current = await store.get(old.id);
            const { version: _v, createdAt: _c, updatedAt: _u, changeReason: _r, ...draft } = old;
            return c.json(await store.update(draft, "edited", current.version));
        } catch (error) {
            return notFoundOr(c, error);
        }
    });

    app.post("/api/automations/:id/copy", async (c) => {
        const { store, ctx, pool } = deps();
        const body = (await c.req.json().catch(() => null)) as { id?: unknown } | null;
        const newId = typeof body?.id === "string" ? body.id.trim() : "";
        if (!AUTOMATION_ID_PATTERN.test(newId)) {
            return c.json({ error: "The new id may only contain a-z, 0-9, - and _." }, 400);
        }
        try {
            const source = await store.get(c.req.param("id"));
            if (pool.isBusy(source.id)) {
                return c.json(
                    {
                        error: `A browser of "${source.id}" is open (a run or a recording); copy it once that has ended, so the copy gets a consistent browser profile.`,
                    },
                    409,
                );
            }
            const copy = await store.copy(source.id, newId);
            const copied: string[] = [];
            try {
                for (const [index, secret] of source.secrets.entries()) {
                    const target = copy.secrets[index];
                    const value = await ctx.secrets.get(secret.secret).catch(() => undefined);
                    if (target === undefined || value === undefined) {
                        continue; // never entered for the source: the copy lacks it too
                    }
                    await ctx.secrets.set(target.secret, value.reveal(), {
                        label: `${copy.id}: ${target.description ?? target.variable}`,
                    });
                    copied.push(target.secret);
                }
            } catch (error) {
                for (const name of copied) {
                    await ctx.secrets.delete(name).catch(() => undefined);
                }
                await store.delete(copy.id);
                throw error;
            }
            ctx.logger.info(
                `browser: copied automation ${source.id} to ${copy.id} (browser profile and ${copied.length} secrets)`,
            );
            return c.json({ id: copy.id, secrets: copied.length });
        } catch (error) {
            if (error instanceof AutomationExistsError) {
                return c.json({ error: `An automation "${newId}" exists already.` }, 409);
            }
            return notFoundOr(c, error);
        }
    });

    app.delete("/api/automations/:id", async (c) => {
        const { store, runs, ctx } = deps();
        try {
            const automation = await store.get(c.req.param("id"));
            for (const secret of automation.secrets) {
                await ctx.secrets.delete(secret.secret).catch(() => undefined);
            }
            await runs.deleteFor(automation.id);
            await store.delete(automation.id);
            return c.json({ deleted: automation.id });
        } catch (error) {
            return notFoundOr(c, error);
        }
    });

    app.post(
        "/api/automations/:id/secrets/:variable",
        bodyLimit({
            maxSize: MAX_SECRET_BYTES,
            onError: (c) => c.json({ error: "value too large" }, 413),
        }),
        async (c) => {
            const { store, ctx } = deps();
            try {
                const automation = await store.get(c.req.param("id"));
                const secret = automation.secrets.find(
                    (s) => s.variable === c.req.param("variable"),
                );
                if (!secret) {
                    return c.json({ error: "no such secret in this automation" }, 404);
                }
                const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
                if (!body || typeof body.value !== "string" || body.value.length === 0) {
                    return c.json({ error: "value missing" }, 400);
                }
                await ctx.secrets.set(secret.secret, body.value, {
                    label: `${automation.id}: ${secret.description ?? secret.variable}`,
                });
                return c.json({ stored: secret.variable });
            } catch (error) {
                return notFoundOr(c, error);
            }
        },
    );

    app.post("/api/automations/:id/runs", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as { prompt?: unknown };
        try {
            const run = await deps().service.requestFromUi(
                c.req.param("id"),
                typeof body.prompt === "string" ? body.prompt : "",
            );
            return c.json(toRunDto(run));
        } catch (error) {
            return notFoundOr(c, error);
        }
    });

    app.get("/api/runs/:runId", async (c) => {
        const { runs, store } = deps();
        const run = await runs.byId(c.req.param("runId"));
        if (!run) {
            return c.json({ error: "no such run" }, 404);
        }
        return c.json(toRunDto(run, await exists(failureShot(store, run))));
    });

    app.get("/api/runs/:runId/failure.png", async (c) => {
        const { runs, store } = deps();
        const run = await runs.byId(c.req.param("runId"));
        if (!run) {
            return c.json({ error: "no such run" }, 404);
        }
        return sendFile(failureShot(store, run), "failure.png", true);
    });

    app.get("/api/runs/:runId/files/:name", async (c) => {
        const { runs, store, ctx } = deps();
        const run = await runs.byId(c.req.param("runId"));
        const name = c.req.param("name");
        const listed = run?.result?.files?.some((f) => f.name === name);
        if (!run || !listed) {
            return c.json({ error: "no such file" }, 404);
        }
        const file =
            run.origin === "agent" && run.eventId
                ? ctx.scratch.resolveFile(run.eventId, name)
                : path.join(store.runsDir(run.automationId), run.id, "files", name);
        return sendFile(file, name, false);
    });

    app.get("/api/events", (c) =>
        streamSSE(c, async (stream) => {
            let queue = Promise.resolve();
            const unsubscribe = deps().service.subscribe((update) => {
                queue = queue
                    .then(() => stream.writeSSE({ event: "run", data: JSON.stringify(update) }))
                    .catch(() => undefined);
            });
            const keepAlive = setInterval(() => {
                queue = queue
                    .then(() => stream.write(": keep-alive\n\n"))
                    .then(() => undefined)
                    .catch(() => undefined);
            }, KEEP_ALIVE_MS);
            await new Promise<void>((resolve) => stream.onAbort(resolve));
            clearInterval(keepAlive);
            unsubscribe();
        }),
    );

    app.post("/api/recordings", async (c) => {
        const body = (await c.req.json().catch(() => null)) as RecordingStartDto | null;
        if (!body || typeof body.automationId !== "string" || typeof body.startUrl !== "string") {
            return c.json({ error: "invalid body" }, 400);
        }
        try {
            const recording = await deps().recordings.begin({
                automationId: body.automationId.trim(),
                startUrl: body.startUrl.trim(),
            });
            return c.json({ recordingId: recording.recordingId });
        } catch (error) {
            if (error instanceof RecordingRequestError) {
                return c.json({ error: error.message }, 400);
            }
            throw error;
        }
    });

    for (const purpose of ["edit", "renew"] as const) {
        app.post(`/api/automations/:id/${purpose}`, async (c) => {
            try {
                const { recordings } = deps();
                const recording = await (purpose === "edit"
                    ? recordings.edit(c.req.param("id"))
                    : recordings.renew(c.req.param("id")));
                return c.json({ recordingId: recording.recordingId });
            } catch (error) {
                if (
                    error instanceof RecordingRequestError ||
                    error instanceof AutomationInvalidError
                ) {
                    return c.json({ error: error.message }, 400);
                }
                return notFoundOr(c, error);
            }
        });
    }

    app.get("/api/recordings/:recordingId", (c) => {
        const recording = deps().recordings.get(c.req.param("recordingId"));
        return recording ? c.json(recording.state()) : c.json({ error: "no such recording" }, 404);
    });

    app.post(
        "/api/recordings/:recordingId/input/:requestId",
        bodyLimit({
            maxSize: MAX_SECRET_BYTES,
            onError: (c) => c.json({ error: "value too large" }, 413),
        }),
        async (c) => {
            const recording = deps().recordings.get(c.req.param("recordingId"));
            if (!recording) {
                return c.json({ error: "no such recording" }, 404);
            }
            const body = (await c.req.json().catch(() => null)) as {
                value?: unknown;
                cancel?: unknown;
            } | null;
            const value =
                body?.cancel === true
                    ? null
                    : typeof body?.value === "string" && body.value.length > 0
                      ? body.value
                      : undefined;
            if (value === undefined) {
                return c.json({ error: "value missing" }, 400);
            }
            try {
                const accepted = await recording.submitInput(c.req.param("requestId"), value);
                return accepted
                    ? c.json({ accepted: true })
                    : c.json({ error: "no such request" }, 409);
            } catch (error) {
                return c.json(
                    { error: error instanceof Error ? error.message : String(error) },
                    422,
                );
            }
        },
    );

    app.get("/api/recordings/:recordingId/files/:fileId", async (c) => {
        const recording = deps().recordings.get(c.req.param("recordingId"));
        const download = recording?.downloadedFile(c.req.param("fileId"));
        if (!download) {
            return c.json({ error: "no such file" }, 404);
        }
        return sendFile(download.file, download.name, false);
    });

    app.post("/api/recordings/:recordingId/save", async (c) => {
        const recording = deps().recordings.get(c.req.param("recordingId"));
        if (!recording) {
            return c.json({ error: "no such recording" }, 404);
        }
        const body = (await c.req.json().catch(() => null)) as RecordingSaveDto | null;
        if (
            !body ||
            typeof body.description !== "string" ||
            !Array.isArray(body.domains) ||
            body.domains.length === 0
        ) {
            return c.json({ error: "description and at least one domain are required" }, 400);
        }
        const badDomain = body.domains.find((d) => !isValidDomainPattern(d));
        if (badDomain !== undefined) {
            return c.json(
                {
                    error: `"${badDomain}" is not a domain pattern (example.com, *.example.com or *).`,
                },
                400,
            );
        }
        try {
            const automation: Automation = await recording.save({
                description: body.description.trim(),
                domains: body.domains,
                requiresPrivileged: body.requiresPrivileged === true,
            });
            return c.json(automation);
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
    });

    app.post("/api/recordings/:recordingId/discard", async (c) => {
        const recording = deps().recordings.get(c.req.param("recordingId"));
        if (!recording) {
            return c.json({ error: "no such recording" }, 404);
        }
        await recording.discard();
        return c.json({ discarded: true });
    });

    return app;
}

/**
 * The recording socket: screencast frames (binary) and state (JSON);
 * accepts chat instructions.
 *
 * @param deps Current plugin state.
 * @returns Socket definition.
 */
export function buildRecordingSocket(deps: () => BrowserWebDeps): WebPluginSocket {
    return {
        path: RECORDING_SOCKET_PATH,
        onConnection: (peer: WebSocketPeer) => {
            let detach: (() => void)[] = [];
            let attachedId: string | undefined;
            peer.onMessage((data) => {
                if (typeof data !== "string") {
                    peer.close(RECORDING_CLOSE_CODES.protocolError, "binary not accepted");
                    return;
                }
                let json: unknown;
                try {
                    json = JSON.parse(data);
                } catch {
                    peer.close(RECORDING_CLOSE_CODES.protocolError, "invalid json");
                    return;
                }
                const message = parseRecordingClientMessage(json);
                if (message === undefined) {
                    peer.close(RECORDING_CLOSE_CODES.protocolError, "invalid message");
                    return;
                }
                let recordings: RecordingService;
                try {
                    recordings = deps().recordings;
                } catch {
                    peer.close(RECORDING_CLOSE_CODES.unknownRecording, "plugin not running");
                    return;
                }
                if (message.type === "attach") {
                    const recording = recordings.get(message.recordingId);
                    if (!recording) {
                        peer.close(RECORDING_CLOSE_CODES.unknownRecording, "no such recording");
                        return;
                    }
                    for (const off of detach) {
                        off();
                    }
                    attachedId = message.recordingId;
                    peer.send(JSON.stringify({ type: "state", state: recording.state() }));
                    const offState = recording.subscribe((state) => {
                        if (peer.isOpen) {
                            peer.send(JSON.stringify({ type: "state", state }));
                        }
                    });
                    detach = [offState];
                    const attachedTo = message.recordingId;
                    const attachFrames = (): void => {
                        if (!peer.isOpen || attachedId !== attachedTo) {
                            return;
                        }
                        const frames = recording.frames;
                        if (frames) {
                            detach.push(frames.addSink(peer));
                        } else {
                            setTimeout(attachFrames, 500);
                        }
                    };
                    attachFrames();
                    return;
                }
                const recording = attachedId === undefined ? undefined : recordings.get(attachedId);
                if (recording === undefined) {
                    return;
                }
                switch (message.type) {
                    case "chat":
                        recording.chat(message.text.slice(0, 4000));
                        return;
                    case "stop":
                        recording.stop();
                        return;
                    case "control-start":
                        void recording.startDirectControl().catch((error: unknown) => {
                            logSocketError(deps, "taking direct control", error);
                        });
                        return;
                    case "control-input":
                        recording.controlInput(message.event);
                        return;
                    case "control-stop":
                        void recording.stopDirectControl().catch((error: unknown) => {
                            logSocketError(deps, "stopping direct control", error);
                        });
                        return;
                    case "control-finish":
                        void recording
                            .finishDirectControl(message.persistCookies)
                            .catch((error: unknown) => {
                                logSocketError(deps, "finishing direct control", error);
                            });
                        return;
                }
            });
            peer.onClose(() => {
                for (const off of detach) {
                    off();
                }
            });
        },
    };
}

/**
 * Log a failure of a socket command (the socket has no answer channel).
 *
 * @param deps Current plugin state.
 * @param what What failed.
 * @param error Cause.
 */
function logSocketError(deps: () => BrowserWebDeps, what: string, error: unknown): void {
    const message = `browser recording socket: ${what} failed: ${error instanceof Error ? error.message : String(error)}`;
    try {
        deps().ctx.logger.warn(message);
    } catch {
        // The plugin stopped meanwhile: no logger left, nothing else to tell.
        console.warn(message);
    }
}

/** Runs in these states will not change any more. */
const FINISHED_RUN_STATUSES: ReadonlySet<RunRow["status"]> = new Set([
    "succeeded",
    "failed",
    "superseded",
]);

/** How often a viewer of a queued run checks whether its browser is up. */
const FRAMES_POLL_MS = 1000;

/**
 * The live view of a run: its state, its full log (backlog, then every
 * new entry) and, while the browser is open, screencast frames.
 *
 * @param deps Current plugin state.
 * @returns Socket definition.
 */
export function buildRunSocket(deps: () => BrowserWebDeps): WebPluginSocket {
    return {
        path: RUN_SOCKET_PATH,
        onConnection: (peer: WebSocketPeer) => {
            const detach: (() => void)[] = [];
            let isAttached = false;
            const sendJson = (message: RunViewServerMessage): void => {
                if (peer.isOpen) {
                    peer.send(JSON.stringify(message));
                }
            };
            peer.onMessage((data) => {
                if (typeof data !== "string" || isAttached) {
                    peer.close(RECORDING_CLOSE_CODES.protocolError, "unexpected message");
                    return;
                }
                let message: RunViewClientMessage;
                try {
                    message = JSON.parse(data) as RunViewClientMessage;
                } catch {
                    peer.close(RECORDING_CLOSE_CODES.protocolError, "invalid json");
                    return;
                }
                if (message.type !== "attach" || typeof message.runId !== "string") {
                    peer.close(RECORDING_CLOSE_CODES.protocolError, "attach first");
                    return;
                }
                isAttached = true;
                void attachRun(deps, message.runId, peer, sendJson, detach).catch(
                    (error: unknown) => {
                        peer.close(
                            RECORDING_CLOSE_CODES.unknownRecording,
                            error instanceof Error ? error.message.slice(0, 100) : "failed",
                        );
                    },
                );
            });
            peer.onClose(() => {
                for (const off of detach) {
                    off();
                }
            });
        },
    };
}

/**
 * Send a run's state and log to a viewer and keep it updated.
 *
 * @param deps Plugin state.
 * @param runId Run.
 * @param peer Viewer socket.
 * @param sendJson Sends a text message.
 * @param detach Collects cleanup functions.
 * @throws Error for an unknown run.
 */
async function attachRun(
    deps: () => BrowserWebDeps,
    runId: string,
    peer: WebSocketPeer,
    sendJson: (message: RunViewServerMessage) => void,
    detach: (() => void)[],
): Promise<void> {
    const { runs, store, service } = deps();
    const run = await runs.byId(runId);
    if (!run) {
        throw new Error("no such run");
    }
    const sendRun = async (): Promise<RunRow["status"] | undefined> => {
        const current = await runs.byId(runId);
        if (current) {
            sendJson({
                type: "run",
                run: toRunDto(current, await exists(failureShot(store, current))),
            });
        }
        return current?.status;
    };
    let isFinished = FINISHED_RUN_STATUSES.has(run.status);
    detach.push(
        service.subscribe((update) => {
            if (update.runId === runId && update.event.type === "run-status") {
                void sendRun().then((status) => {
                    isFinished = status !== undefined && FINISHED_RUN_STATUSES.has(status);
                });
            }
        }),
    );
    await sendRun();
    const live = service.liveLog(runId);
    if (live) {
        // Backlog and subscription in one synchronous step: no entry is lost.
        sendJson({ type: "log", entries: [...live.entries] });
        detach.push(live.subscribe((entry) => sendJson({ type: "log", entries: [entry] })));
    } else {
        sendJson({ type: "log", entries: await service.readLog(run) });
    }
    let timer: NodeJS.Timeout | undefined;
    detach.push(() => clearTimeout(timer));
    const attachFrames = async (): Promise<void> => {
        if (!peer.isOpen || isFinished) {
            return;
        }
        const frames = await service.frames(runId);
        if (frames) {
            detach.push(frames.addSink(peer));
            return;
        }
        timer = setTimeout(() => void attachFrames(), FRAMES_POLL_MS);
    };
    await attachFrames();
}

/** Failure screenshot path of a run. */
function failureShot(store: AutomationStore, run: RunRow): string {
    return path.join(store.runsDir(run.automationId), run.id, "failure.png");
}

/** Whether a file exists. */
async function exists(file: string): Promise<boolean> {
    return stat(file)
        .then(() => true)
        .catch(() => false);
}

/** Whether a secret is set (without revealing it). */
async function isSecretSet(ctx: HostContext, name: string): Promise<boolean> {
    const listed = await ctx.secrets.list(name).catch(() => []);
    return listed.some((info) => info.name === name);
}

/**
 * 404 for unknown automations, rethrow otherwise.
 */
function notFoundOr(c: Context, error: unknown): Response {
    if (error instanceof AutomationNotFoundError) {
        return c.json({ error: error.message }, 404);
    }
    throw error;
}

/**
 * Stream a file as a download (`nosniff`, sandbox CSP; PNG inline).
 *
 * @param file Path.
 * @param name Download name.
 * @param inlineImage Serve as an inline PNG.
 * @returns Response.
 */
async function sendFile(file: string, name: string, inlineImage: boolean): Promise<Response> {
    let size: number;
    try {
        size = (await stat(file)).size;
    } catch {
        return new Response(JSON.stringify({ error: "no such file" }), {
            status: 404,
            headers: { "content-type": "application/json" },
        });
    }
    const asciiName = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, {
        status: 200,
        headers: {
            "content-type": inlineImage ? "image/png" : "application/octet-stream",
            "content-length": String(size),
            "content-disposition": `${inlineImage ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "cache-control": "private, max-age=300",
        },
    });
}
