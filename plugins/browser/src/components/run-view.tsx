import { ChevronRight, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge, Panel, StatusBadge } from "@/components/bits";
import { PageHeader } from "@/components/page-header";
import { RunResultBody } from "@/components/run-result";
import { Screencast } from "@/components/screencast";
import {
    RUN_SOCKET_PATH,
    type RunDto,
    type RunLogEntry,
    type RunViewServerMessage,
} from "@/host/web/Protocol";
import { formatTime } from "@/lib/api";

/** The log follows new entries while it is scrolled to within this many pixels of its end. */
const FOLLOW_THRESHOLD_PX = 80;

/**
 * One run, live or finished: the browser's screencast (while it runs),
 * what it is doing and what it produced, and below the full log — every
 * runner event and every model call with prompt and answer. Reached from
 * a test run or by clicking a run that is still going.
 *
 * @param props.api API base.
 * @param props.basePath Plugin base path (socket URL, breadcrumb links).
 * @param props.runId Run.
 */
export function RunView({
    api,
    basePath,
    runId,
}: {
    readonly api: string;
    readonly basePath: string;
    readonly runId: string;
}) {
    const [run, setRun] = useState<RunDto | null>(null);
    const [entries, setEntries] = useState<RunLogEntry[]>([]);
    const [frame, setFrame] = useState<string | null>(null);
    const [connection, setConnection] = useState<"connecting" | "open" | "closed">("connecting");
    const [isZoomed, setIsZoomed] = useState(false);
    const logRef = useRef<HTMLDivElement | null>(null);
    const isFollowingRef = useRef(true);

    useEffect(() => {
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(
            `${protocol}//${window.location.host}${basePath}${RUN_SOCKET_PATH}`,
        );
        socket.binaryType = "blob";
        let currentUrl: string | null = null;
        let isCurrent = true;
        socket.onopen = () => {
            setConnection("open");
            socket.send(JSON.stringify({ type: "attach", runId }));
        };
        socket.onmessage = (event) => {
            if (typeof event.data === "string") {
                const message = JSON.parse(event.data) as RunViewServerMessage;
                if (message.type === "run") {
                    setRun(message.run);
                } else if (message.type === "log") {
                    setEntries((old) => [...old, ...message.entries]);
                }
                return;
            }
            const url = URL.createObjectURL(event.data as Blob);
            if (currentUrl) {
                URL.revokeObjectURL(currentUrl);
            }
            currentUrl = url;
            setFrame(url);
        };
        socket.onclose = () => {
            // StrictMode closes the first socket after the second one exists.
            if (isCurrent) {
                setConnection("closed");
            }
        };
        return () => {
            isCurrent = false;
            socket.close();
            if (currentUrl) {
                URL.revokeObjectURL(currentUrl);
            }
            setEntries([]);
        };
    }, [basePath, runId]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: follow the log whenever an entry arrives
    useEffect(() => {
        const log = logRef.current;
        if (log && isFollowingRef.current) {
            log.scrollTop = log.scrollHeight;
        }
    }, [entries.length]);

    const isActive = run !== null && (run.status === "queued" || run.status === "running");
    const crumbs = [
        ...(run
            ? [
                  {
                      label: run.automationId,
                      href: `${basePath}/a/${encodeURIComponent(run.automationId)}`,
                  },
              ]
            : []),
        { label: run ? `Run of ${formatTime(run.createdAt)}` : "Run" },
    ];
    const current = currentStep(entries);

    return (
        <>
            <PageHeader crumbs={crumbs}>
                {run && (
                    <>
                        <StatusBadge status={run.status} />
                        {isActive && <Loader2 className="size-4 animate-spin" />}
                        <Badge>
                            {run.origin === "agent"
                                ? "assistant"
                                : run.origin === "renewal"
                                  ? "access renewal"
                                  : "test run"}
                        </Badge>
                        {run.versionUsed && <Badge>v{run.versionUsed}</Badge>}
                        {run.healed && <Badge tone="warn">healed</Badge>}
                    </>
                )}
            </PageHeader>
            {connection === "closed" && run === null && (
                <p className="text-sm text-destructive">This run does not exist (any more).</p>
            )}
            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(300px,2fr)]">
                <Screencast
                    frame={frame}
                    finished={run !== null && !isActive}
                    isZoomed={isZoomed}
                    onZoom={setIsZoomed}
                    waitingText={
                        run?.status === "queued"
                            ? "Waiting for a free browser…"
                            : "Waiting for the browser…"
                    }
                />
                <Panel title={isActive ? "In progress" : "Result"}>
                    <div className="flex flex-col gap-3 text-sm">
                        {run === null && <Loader2 className="size-4 animate-spin" />}
                        {run && isActive && (
                            <>
                                {run.prompt && (
                                    <p className="text-muted-foreground">“{run.prompt}”</p>
                                )}
                                <p>
                                    {current
                                        ? `Step ${current.stepId}: ${current.intent}`
                                        : run.status === "queued"
                                          ? "Queued — waiting for the browser."
                                          : "Preparing…"}
                                </p>
                            </>
                        )}
                        {run && !isActive && <RunResultBody api={api} run={run} />}
                    </div>
                </Panel>
            </div>
            <Panel title={`Log (${entries.length})`}>
                <div
                    ref={logRef}
                    className="flex max-h-[75vh] flex-col overflow-y-auto font-mono text-xs"
                    onScroll={(event) => {
                        const box = event.currentTarget;
                        isFollowingRef.current =
                            box.scrollHeight - box.scrollTop - box.clientHeight <
                            FOLLOW_THRESHOLD_PX;
                    }}
                >
                    {entries.length === 0 && (
                        <p className="text-muted-foreground">No log entries yet.</p>
                    )}
                    {entries.map((entry, index) => (
                        <LogLine
                            // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                            key={index}
                            entry={entry}
                            startedAt={entries[0]?.ts ?? entry.ts}
                        />
                    ))}
                </div>
            </Panel>
        </>
    );
}

/**
 * The step the run works on: the last started step that has not ended.
 *
 * @param entries Log entries.
 * @returns Step id and intent, or undefined.
 */
function currentStep(
    entries: readonly RunLogEntry[],
): { stepId: string; intent: string } | undefined {
    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if (entry?.type !== "event") {
            continue;
        }
        if (entry.event === "step-start") {
            return { stepId: String(entry.stepId), intent: String(entry.intent) };
        }
        if (entry.event === "step-done" || entry.event === "step-failed") {
            return undefined;
        }
    }
    return undefined;
}

/**
 * Time since the run's first entry, as m:ss.
 *
 * @param ts Entry time.
 * @param startedAt First entry's time.
 * @returns E.g. "+1:05".
 */
function elapsed(ts: string, startedAt: string): string {
    const seconds = Math.max(0, Math.round((Date.parse(ts) - Date.parse(startedAt)) / 1000));
    return `+${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * One log entry, readable: runner events as one line, model calls with
 * collapsible prompt and answer, anything unknown as JSON.
 *
 * @param props.entry Entry.
 * @param props.startedAt Time of the first entry.
 */
function LogLine({
    entry,
    startedAt,
}: {
    readonly entry: RunLogEntry;
    readonly startedAt: string;
}) {
    const { text, tone, details } = describeEntry(entry);
    const toneClass =
        tone === "bad"
            ? "text-destructive"
            : tone === "good"
              ? "text-emerald-700 dark:text-emerald-400"
              : tone === "muted"
                ? "text-muted-foreground"
                : "";
    return (
        <div className="border-b border-border/50 py-1 last:border-b-0">
            <div className="flex gap-3">
                <span className="w-12 shrink-0 text-right text-muted-foreground tabular-nums">
                    {elapsed(entry.ts, startedAt)}
                </span>
                <span className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${toneClass}`}>
                    {text}
                </span>
            </div>
            {details.map((detail) => (
                <details key={detail.label} className="group ml-15" open={detail.isOpen}>
                    <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground">
                        <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
                        {detail.label}
                    </summary>
                    <pre className="mt-1 max-h-96 overflow-auto rounded-md bg-muted p-2 whitespace-pre-wrap break-words">
                        {detail.text}
                    </pre>
                </details>
            ))}
        </div>
    );
}

/** Rendering of one log entry. */
interface EntryView {
    readonly text: string;
    readonly tone?: "good" | "bad" | "muted";
    readonly details: readonly {
        readonly label: string;
        readonly text: string;
        readonly isOpen: boolean;
    }[];
}

/**
 * Describe a log entry for {@link LogLine}.
 *
 * @param entry Entry.
 * @returns Line text, tone and collapsible details.
 */
function describeEntry(entry: RunLogEntry): EntryView {
    const field = (name: string): string => String(entry[name] ?? "");
    switch (entry.type) {
        case "queued":
            return {
                text: `Queued${entry.prompt ? ` — request: “${field("prompt")}”` : ""}`,
                tone: "muted",
                details: [],
            };
        case "run-start":
            return { text: `Run started on version ${field("version")}`, details: [] };
        case "parameters":
            return {
                text: `Parameters filled in by ${field("model")}`,
                details: [
                    {
                        label: "values",
                        text: JSON.stringify(entry.values, null, 2),
                        isOpen: true,
                    },
                ],
            };
        case "browser-ready":
            return {
                text: `Browser ready after ${field("startupMs")} ms`,
                tone: "muted",
                details: [],
            };
        case "llm":
            return describeModelCall(entry);
        case "event":
            return describeRunnerEvent(entry);
        case "download":
            return {
                text: `⬇ Downloaded ${field("name")} (${field("bytes")} bytes)`,
                tone: "good",
                details: [],
            };
        case "healed-version":
            return {
                text: `Saved the healed steps as version ${field("version")}`,
                tone: "good",
                details: [],
            };
        case "heal-not-saved":
            return {
                text: `Healed steps not saved: ${field("reason")}`,
                tone: "bad",
                details: [],
            };
        case "error":
            return { text: field("message"), tone: "bad", details: [] };
        case "run-end":
            return {
                text: `Run ${field("status")}${entry.error ? `: ${field("error")}` : ""}`,
                tone: entry.status === "succeeded" ? "good" : "bad",
                details: entry.summary
                    ? [{ label: "summary", text: field("summary"), isOpen: false }]
                    : [],
            };
        default:
            return { text: JSON.stringify(entry), tone: "muted", details: [] };
    }
}

/**
 * A Stagehand model call: model, kind, duration, tokens; prompt and answer
 * as details.
 *
 * @param entry `llm` entry.
 * @returns View.
 */
function describeModelCall(entry: RunLogEntry): EntryView {
    const tokens =
        entry.inputTokens !== undefined
            ? `, ${String(entry.inputTokens)} in / ${String(entry.outputTokens ?? "?")} out tokens`
            : "";
    const details: EntryView["details"][number][] = [];
    if (typeof entry.prompt === "string") {
        details.push({ label: "prompt", text: entry.prompt, isOpen: false });
    }
    if (typeof entry.response === "string") {
        details.push({ label: "answer", text: entry.response, isOpen: false });
    }
    return {
        text: `Model call (${String(entry.callKind ?? entry.kind)}) on ${String(entry.model)}: ${String(entry.ms)} ms${tokens}${entry.hadImage ? ", with screenshot" : ""}${entry.ok === false ? ` — failed: ${String(entry.error)}` : ""}`,
        ...(entry.ok === false ? { tone: "bad" as const } : { tone: "muted" as const }),
        details,
    };
}

/**
 * A runner event (step started / done / skipped / failed, heal, consent,
 * branch path taken, intervention).
 *
 * @param entry `event` entry.
 * @returns View.
 */
function describeRunnerEvent(entry: RunLogEntry): EntryView {
    const step = String(entry.stepId ?? "");
    switch (entry.event) {
        case "step-start":
            return { text: `▶ ${step} ${String(entry.intent)}`, details: [] };
        case "step-done":
            return {
                text: `✓ ${step} done in ${String(entry.ms)} ms${entry.healed ? " (healed)" : ""}`,
                tone: "good",
                details: [],
            };
        case "step-skipped":
            return {
                text: `↷ ${step} skipped: ${String(entry.reason)}`,
                tone: "muted",
                details: [],
            };
        case "step-failed":
            return { text: `✗ ${step} failed: ${String(entry.reason)}`, tone: "bad", details: [] };
        case "heal":
            return {
                text: `Heal ${step} (${String(entry.stage)}): ${entry.ok ? "worked" : "did not work"} — ${String(entry.detail)}`,
                tone: entry.ok ? "good" : "bad",
                details: [],
            };
        case "loop-item":
            return {
                text: `↻ ${step} entry ${String(entry.index)}: ${String(entry.item)}`,
                details: [],
            };
        case "loop-refresh":
            return {
                text: `↻ ${step} read the list again: ${String(entry.remaining)} entries left`,
                tone: "muted",
                details: [],
            };
        case "find":
            return {
                text: `${step} ${Number(entry.attempt) > 1 ? "searched again and " : ""}chose ${entry.via === "row" ? "in the entry's row" : `by search (${String(entry.candidates ?? 0)} candidate(s))`}: ${String(entry.chose)}${entry.rowProblem ? ` — row not used: ${String(entry.rowProblem)}` : ""}`,
                ...(entry.chose === "nothing"
                    ? { tone: "bad" as const }
                    : { tone: "muted" as const }),
                details: [],
            };
        case "selector-fallback":
            return {
                text: `${step} short selector ${String(entry.css)} not unique — used the recorded XPath`,
                tone: "muted",
                details: [],
            };
        case "branch":
            return {
                text: `⑂ ${step}: path ${String(entry.pathId)} (${String(entry.condition)})`,
                details: [],
            };
        case "intervention":
            return {
                text:
                    entry.status === "asked"
                        ? `✋ ${step} waiting for you: ${String(entry.notice)}`
                        : entry.status === "done"
                          ? `✋ ${step} done by you`
                          : `✋ ${step} not needed this time`,
                ...(entry.status === "asked" ? {} : { tone: "muted" as const }),
                details: [],
            };
        case "extract-retry":
            return {
                text: `${step} read an empty list, read it again after a second: ${entry.isEmpty ? "still empty" : "found entries"}`,
                tone: "muted",
                details: [],
            };
        case "repeat":
            return {
                text: `↻ ${step} ${entry.reached ? "reached its target" : "did not reach its target"} after ${String(entry.rounds)} repeat(s)`,
                ...(entry.reached ? { tone: "muted" as const } : { tone: "bad" as const }),
                details: [],
            };
        case "dialog":
            return {
                text: entry.isExpected
                    ? `💬 ${step} answered the dialog “${String(entry.message)}” with ${entry.accepted ? "OK" : "Cancel"}`
                    : `💬 ${step} cancelled an unexpected dialog “${String(entry.message)}”`,
                ...(entry.isExpected ? { tone: "muted" as const } : { tone: "bad" as const }),
                details: [],
            };
        case "consent":
            return {
                text: `Consent ${step}: ${entry.dismissed ? "dismissed" : "not dismissed"} — ${String(entry.detail)}`,
                tone: "muted",
                details: [],
            };
        default:
            return { text: JSON.stringify(entry), tone: "muted", details: [] };
    }
}
