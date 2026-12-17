import {
    CircleCheck,
    CircleX,
    Columns2,
    Download,
    FlaskConical,
    Globe,
    Hand,
    KeyRound,
    Loader2,
    MessageSquare,
    MousePointerClick,
    Rows2,
    Save,
    SendHorizontal,
    Square,
    Trash2,
    Variable,
    X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Badge, Dialog, Field, HoverHint, Panel } from "@/components/bits";
import { DirectControl } from "@/components/direct-control";
import { Markdown } from "@/components/markdown";
import { PageHeader } from "@/components/page-header";
import { Screencast } from "@/components/screencast";
import { ScriptView } from "@/components/script-view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
    type CookieKey,
    RECORDING_SOCKET_PATH,
    type RecordingClientMessage,
    type RecordingFile,
    type RecordingMessage,
    type RecordingResult,
    type RecordingSaveDto,
    type RecordingState,
    type RenewalState,
} from "@/host/web/Protocol";
import { apiFetch } from "@/lib/api";
import type { Route } from "@/lib/route";
import { cn } from "@/lib/utils";

/** Header badge per status; progress itself is shown in the chat. */
const STATUS_LABELS: Record<RecordingState["status"], string | null> = {
    starting: null,
    ready: null,
    working: null,
    "waiting-input": "Waiting for you",
    review: "Review the result",
    saved: "Saved",
    closed: "Closed",
    failed: "Failed",
};

/**
 * Live recording: the screencast with the chat (result previews arrive as
 * chat messages), either side by side or stacked — the user switches; script,
 * placeholders and secrets, and the visited domains in their own tabs.
 * Saving opens a dialog from the header, enabled once the assistant
 * reported the goal reached.
 *
 * @param props.api API base.
 * @param props.basePath Plugin base path (socket URL).
 * @param props.recordingId Recording.
 * @param props.go Navigate.
 */
export function RecordingView({
    api,
    basePath,
    recordingId,
    go,
}: {
    readonly api: string;
    readonly basePath: string;
    readonly recordingId: string;
    readonly go: (route: Route) => void;
}) {
    const [state, setState] = useState<RecordingState | null>(null);
    const [frame, setFrame] = useState<string | null>(null);
    const [connection, setConnection] = useState<"connecting" | "open" | "closed">("connecting");
    const [text, setText] = useState("");
    const [isSaving, setIsSaving] = useState(false);
    const [isZoomed, setIsZoomed] = useState(false);
    const [tab, setTab] = useState("browser");
    const [layout, setLayout] = useLayoutMode();
    const socketRef = useRef<WebSocket | null>(null);
    const chatEndRef = useRef<HTMLDivElement | null>(null);
    const filesUrl = `${api}/recordings/${encodeURIComponent(recordingId)}/files`;

    useEffect(() => {
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(
            `${protocol}//${window.location.host}${basePath}${RECORDING_SOCKET_PATH}`,
        );
        socket.binaryType = "blob";
        socketRef.current = socket;
        let currentUrl: string | null = null;
        socket.onopen = () => {
            setConnection("open");
            const attach: RecordingClientMessage = { type: "attach", recordingId };
            socket.send(JSON.stringify(attach));
        };
        socket.onmessage = (event) => {
            if (typeof event.data === "string") {
                const message = JSON.parse(event.data) as { type: string; state?: RecordingState };
                if (message.type === "state" && message.state) {
                    setState(message.state);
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
            if (socketRef.current === socket) {
                setConnection("closed");
            }
        };
        return () => {
            if (socketRef.current === socket) {
                socketRef.current = null;
            }
            socket.close();
            if (currentUrl) {
                URL.revokeObjectURL(currentUrl);
            }
        };
    }, [basePath, recordingId]);

    const messageCount = state?.messages.length ?? 0;
    const hasActivity = state?.activity !== undefined;
    // biome-ignore lint/correctness/useExhaustiveDependencies: scroll down whenever a chat line or the live status appears
    useEffect(() => {
        chatEndRef.current?.scrollIntoView({ block: "nearest" });
    }, [messageCount, hasActivity]);

    /**
     * Send a message on the socket (dropped while it is not open).
     *
     * @param message The message.
     * @returns Whether it was sent.
     */
    const sendMessage = useCallback((message: RecordingClientMessage): boolean => {
        const socket = socketRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            return false;
        }
        socket.send(JSON.stringify(message));
        return true;
    }, []);

    const send = () => {
        const trimmed = text.trim();
        if (trimmed && sendMessage({ type: "chat", text: trimmed })) {
            setText("");
        }
    };

    const stop = () => {
        sendMessage({ type: "stop" });
    };

    if (!state) {
        return (
            <>
                <PageHeader crumbs={[{ label: "Recording" }]} />
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    {connection === "closed" ? (
                        "This recording is no longer open."
                    ) : (
                        <>
                            <Loader2 className="size-4 animate-spin" /> Connecting…
                        </>
                    )}
                </p>
            </>
        );
    }

    const finished =
        state.status === "saved" || state.status === "closed" || state.status === "failed";
    const busy = state.status === "working" || state.status === "starting";
    const control = state.directControl;
    const isControlOngoing = control.active || control.pendingCookies !== undefined;
    const isRenewing = state.purpose === "renew";
    const isImporting = state.purpose === "import";
    const saveBlocker = saveBlockedReason(state);
    // One chat for both layouts: the side layout bounds its height, the stacked one lets it grow.
    const chat = (
        <>
            <div className="flex min-h-32 flex-1 flex-col gap-2 overflow-y-auto pr-1 text-sm">
                {state.messages.map((m, i) =>
                    isChatNote(m) ? (
                        <ChatNote
                            // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                            key={i}
                            message={m}
                            onOpen={setTab}
                        />
                    ) : m.testRun ? (
                        // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                        <TestRunNote key={i} message={m} />
                    ) : m.intervention ? (
                        // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                        <InterventionBubble key={i} message={m} />
                    ) : m.interim ? (
                        <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                            key={i}
                            className="mr-8 self-start border-l-2 border-muted-foreground/30 pl-3 text-muted-foreground"
                        >
                            <Markdown text={m.text} />
                        </div>
                    ) : m.role === "system" && m.files && m.files.length > 0 && !m.result ? (
                        <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                            key={i}
                            className="flex items-start gap-2 self-start rounded-lg bg-orange-500/15 px-3 py-1.5 text-xs text-orange-900 dark:text-orange-300"
                        >
                            <Download className="mt-0.5 size-3.5 shrink-0" />
                            <div className="flex flex-col gap-0.5">
                                <span>Downloaded:</span>
                                <FileList files={m.files} baseUrl={filesUrl} />
                            </div>
                        </div>
                    ) : (
                        <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: append-only log
                            key={i}
                            className={
                                m.role === "user"
                                    ? "ml-8 self-end rounded-lg bg-primary px-3 py-2 text-primary-foreground"
                                    : m.role === "assistant"
                                      ? "mr-8 flex flex-col gap-3 rounded-lg bg-muted px-3 py-2"
                                      : "text-xs text-muted-foreground"
                            }
                        >
                            {m.role === "assistant" ? (
                                <Markdown text={m.text} />
                            ) : (
                                <span className="whitespace-pre-wrap">{m.text}</span>
                            )}
                            {m.files && m.files.length > 0 && (
                                <FileList files={m.files} baseUrl={filesUrl} />
                            )}
                            {m.result && <ResultPreview result={m.result} filesUrl={filesUrl} />}
                        </div>
                    ),
                )}
                {state.activity && (
                    <div
                        aria-live="polite"
                        className="mr-8 flex items-start gap-2 self-start rounded-lg bg-muted px-3 py-2 text-muted-foreground"
                    >
                        <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin" />
                        <span className="whitespace-pre-wrap italic">{state.activity}</span>
                    </div>
                )}
                {state.status === "saved" && !isRenewing && (
                    <div className="mr-8 rounded-lg bg-muted px-3 py-2">
                        Saved. The assistant can run it now.
                    </div>
                )}
                {isRenewing &&
                    (state.renewal?.status === "ok" || state.renewal?.status === "failed") && (
                        <RenewalCard
                            api={api}
                            recordingId={recordingId}
                            automationId={state.automationId}
                            renewal={state.renewal}
                            go={go}
                        />
                    )}
                <div ref={chatEndRef} />
            </div>
            {control.available && !finished && (
                <DirectControlCard
                    purpose={state.purpose}
                    onStart={() => {
                        setIsZoomed(false);
                        sendMessage({ type: "control-start" });
                    }}
                />
            )}
            {state.pendingInput && (
                <InputCard
                    key={state.pendingInput.requestId}
                    api={api}
                    recordingId={recordingId}
                    state={state}
                />
            )}
            {!finished && !isRenewing && (
                <form
                    className="mt-3 flex items-end gap-2"
                    onSubmit={(e) => {
                        e.preventDefault();
                        send();
                    }}
                >
                    <Textarea
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        onKeyDown={(e) => {
                            // Enter sends, Shift+Enter is a line break.
                            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                e.currentTarget.form?.requestSubmit();
                            }
                        }}
                        rows={1}
                        className="max-h-40 min-h-9 resize-none"
                        placeholder={busy ? "Working…" : 'e.g. "log in", "open the invoices"'}
                        disabled={
                            state.status === "starting" ||
                            state.status === "waiting-input" ||
                            isControlOngoing
                        }
                    />
                    <Button
                        type="submit"
                        size="icon"
                        disabled={
                            !text.trim() || state.status === "waiting-input" || isControlOngoing
                        }
                    >
                        <SendHorizontal />
                    </Button>
                    {(state.status === "working" || state.status === "waiting-input") && (
                        <Button
                            type="button"
                            size="icon"
                            variant="outline"
                            title="Stop the assistant (thinking, test runs, waiting for input)"
                            aria-label="Stop"
                            onClick={stop}
                        >
                            <Square className="fill-current" />
                        </Button>
                    )}
                </form>
            )}
        </>
    );

    return (
        <>
            {control.active && !finished && (
                <DirectControl
                    frame={frame}
                    url={control.url}
                    onInput={(event) => sendMessage({ type: "control-input", event })}
                    onStop={() => sendMessage({ type: "control-stop" })}
                />
            )}
            {control.pendingCookies && !finished && (
                <SessionCookieDialog
                    cookies={control.pendingCookies}
                    onDecide={(persistCookies) =>
                        sendMessage({ type: "control-finish", persistCookies })
                    }
                />
            )}
            <PageHeader crumbs={[{ label: state.automationId }]}>
                <Badge tone="info">
                    {isRenewing
                        ? "renewing access"
                        : isImporting
                          ? "importing"
                          : state.editing
                            ? `editing v${state.editing.version}`
                            : "recording"}
                </Badge>
                {STATUS_LABELS[state.status] && (
                    <Badge
                        tone={
                            state.status === "failed"
                                ? "bad"
                                : state.status === "review"
                                  ? "good"
                                  : "muted"
                        }
                    >
                        {STATUS_LABELS[state.status]}
                    </Badge>
                )}
                <div className="ml-auto flex items-center gap-2">
                    {!finished && isRenewing && (
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                                void apiFetch(
                                    `${api}/recordings/${encodeURIComponent(recordingId)}/discard`,
                                    { method: "POST" },
                                ).then(() => go({ view: "detail", id: state.automationId }))
                            }
                        >
                            <X /> Cancel
                        </Button>
                    )}
                    {!finished && !isRenewing && (
                        <>
                            <DiscardButton
                                api={api}
                                recordingId={recordingId}
                                go={go}
                                editedAutomationId={
                                    state.editing && !isImporting ? state.automationId : undefined
                                }
                            />
                            <HoverHint hint={saveBlocker}>
                                <Button
                                    size="sm"
                                    disabled={saveBlocker !== null}
                                    onClick={() => setIsSaving(true)}
                                >
                                    <Save />{" "}
                                    {state.editing && !isImporting ? "Save as new version" : "Save"}
                                </Button>
                            </HoverHint>
                        </>
                    )}
                </div>
            </PageHeader>
            {state.error && <p className="text-sm text-destructive">{state.error}</p>}
            <Tabs value={tab} onValueChange={setTab}>
                <div className="flex items-center justify-between gap-2">
                    <TabsList variant="line">
                        <TabsTrigger value="browser">Browser</TabsTrigger>
                        <TabsTrigger value="script">
                            Script (
                            {state.script.trim() === "" ? 0 : state.script.split("\n").length}{" "}
                            lines)
                        </TabsTrigger>
                        <TabsTrigger value="variables">
                            Placeholders & secrets ({state.parameters.length + state.secrets.length}
                            )
                        </TabsTrigger>
                        <TabsTrigger value="domains">
                            Domains ({state.visitedHosts.length})
                        </TabsTrigger>
                    </TabsList>
                    {tab === "browser" && <LayoutToggle value={layout} onChange={setLayout} />}
                </div>
                {/* Kept mounted: the chat's scroll position and the live view survive a tab switch. */}
                <TabsContent
                    value="browser"
                    forceMount
                    className="pt-2 data-[state=inactive]:hidden"
                >
                    {layout === "side" ? (
                        <div className="grid items-start gap-4 lg:grid-cols-2">
                            <Screencast
                                frame={frame}
                                finished={finished}
                                isZoomed={isZoomed}
                                onZoom={setIsZoomed}
                            />
                            <ViewportBoundPanel>{chat}</ViewportBoundPanel>
                        </div>
                    ) : (
                        <div className="flex flex-col gap-4">
                            <StickyScreencast
                                frame={frame}
                                finished={finished}
                                isZoomed={isZoomed}
                                onZoom={setIsZoomed}
                            />
                            <Panel className="flex flex-col">{chat}</Panel>
                        </div>
                    )}
                </TabsContent>
                <TabsContent value="script" className="pt-2">
                    <Panel title="Script">
                        <p className="mb-2 text-xs text-muted-foreground">
                            Every run opens {state.startUrl}, then runs this script. The assistant
                            writes it; ask in the chat for changes.
                        </p>
                        <ScriptView script={state.script} />
                    </Panel>
                </TabsContent>
                <TabsContent value="variables" className="pt-2">
                    <div className="grid items-start gap-4 md:grid-cols-2">
                        <Panel title="Placeholders">
                            <p className="mb-3 text-xs text-muted-foreground">
                                Placeholders are values that change per run — the assistant fills
                                them in when it uses the automation. Ask for one in the chat, e.g.
                                "make the month a placeholder".
                            </p>
                            {state.parameters.length === 0 ? (
                                <p className="text-xs text-muted-foreground italic">None yet.</p>
                            ) : (
                                <ul className="flex flex-col gap-1.5 text-xs">
                                    {state.parameters.map((p) => (
                                        <li key={p.name} className="flex items-center gap-2">
                                            <Badge tone="info">
                                                <Variable className="size-3" /> %{p.name}%
                                            </Badge>
                                            <span className="text-muted-foreground">
                                                {p.description}
                                                {p.type === "choice"
                                                    ? ` (one of: ${(p.options ?? []).join(", ")})`
                                                    : p.type === "number"
                                                      ? " (a number)"
                                                      : ""}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </Panel>
                        <Panel title="Secrets">
                            <p className="mb-3 text-xs text-muted-foreground">
                                Logins and codes are asked for in a protected input and stored in
                                the secret store. Neither the assistant nor the model ever sees
                                their values, only the placeholder.
                            </p>
                            {state.secrets.length === 0 ? (
                                <p className="text-xs text-muted-foreground italic">None yet.</p>
                            ) : (
                                <ul className="flex flex-col gap-1.5 text-xs">
                                    {state.secrets.map((s) => (
                                        <li key={s.variable} className="flex items-center gap-2">
                                            <Badge tone="warn">
                                                <KeyRound className="size-3" /> %{s.variable}%
                                            </Badge>
                                            <span className="text-muted-foreground">
                                                {s.description} ({s.kind})
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </Panel>
                    </div>
                </TabsContent>
                <TabsContent value="domains" className="pt-2">
                    <Panel title="Visited domains">
                        <p className="mb-3 text-xs text-muted-foreground">
                            Collected while you record: every domain the browser reached. You can
                            remove domains from the allowed list when finalizing the automation.
                        </p>
                        {state.visitedHosts.length === 0 ? (
                            <p className="text-xs text-muted-foreground italic">None yet.</p>
                        ) : (
                            <ul className="flex flex-wrap gap-1.5">
                                {state.visitedHosts.map((h) => (
                                    <li key={h}>
                                        <Badge>{h}</Badge>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </Panel>
                </TabsContent>
            </Tabs>
            {isSaving && (
                <SaveDialog
                    api={api}
                    recordingId={recordingId}
                    state={state}
                    onClose={() => setIsSaving(false)}
                    onSaved={() => go({ view: "detail", id: state.automationId })}
                />
            )}
        </>
    );
}

/**
 * Why saving is not possible yet, as a hint for the disabled button.
 *
 * @param state Recording state.
 * @returns The reason, or null when saving is possible.
 */
function saveBlockedReason(state: RecordingState): string | null {
    if (state.status === "working" || state.status === "starting") {
        return "Wait until the assistant has finished the current instruction.";
    }
    if (state.status === "waiting-input") {
        return "Answer the open input first.";
    }
    if (state.editing) {
        if (state.script.trim().length === 0) {
            return "The script is empty.";
        }
        if (!state.editing.hasChanges) {
            return `Nothing changed yet — v${state.editing.version} stays as it is.`;
        }
    } else if (!state.result || state.script.trim().length === 0) {
        return "Keep going with the automation until the goal is reached — then you can save it.";
    }
    return null;
}

/**
 * Downloaded files as download links.
 *
 * @param props.files The files.
 * @param props.baseUrl URL of the recording's file route (without the id).
 */
function FileList({
    files,
    baseUrl,
}: {
    readonly files: readonly RecordingFile[];
    readonly baseUrl: string;
}) {
    return (
        <ul className="flex flex-col gap-1">
            {files.map((f) => (
                <li key={f.fileId}>
                    <a
                        href={`${baseUrl}/${encodeURIComponent(f.fileId)}`}
                        download={f.name}
                        className="inline-flex items-center gap-1.5 text-sm text-foreground underline underline-offset-2 hover:text-primary"
                    >
                        <Download className="size-3.5 shrink-0" />
                        {f.name}
                        <span className="text-xs text-muted-foreground no-underline">
                            ({formatBytes(f.bytes)})
                        </span>
                    </a>
                </li>
            ))}
        </ul>
    );
}

/**
 * Human file size.
 *
 * @param bytes Size in bytes.
 * @returns E.g. "312 KB".
 */
function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Result of a finished recording as shown in the chat.
 *
 * @param props.result The result.
 */
function ResultPreview({
    result,
    filesUrl,
}: {
    readonly result: RecordingResult;
    readonly filesUrl: string;
}) {
    return (
        <div className="flex flex-col gap-2 rounded-md border bg-card p-3 text-card-foreground">
            <p className="font-medium">{result.summary}</p>
            {result.files && result.files.length > 0 && (
                <FileList files={result.files} baseUrl={filesUrl} />
            )}
        </div>
    );
}

/**
 * The offer to steer the browser by hand (log in, solve a captcha): at the
 * start of a recording or an import, or as the whole point of renewing the
 * access.
 *
 * @param props.onStart Take control.
 * @param props.purpose What the session is for.
 */
function DirectControlCard({
    onStart,
    purpose,
}: {
    readonly onStart: () => void;
    readonly purpose: RecordingState["purpose"];
}) {
    const isRenewing = purpose === "renew";
    return (
        <div className="mt-3 flex flex-col gap-2 rounded-lg border border-sky-500/50 bg-sky-500/10 p-3">
            <span className="flex items-center gap-2 text-sm font-medium">
                <MousePointerClick className="size-4" />{" "}
                {isRenewing
                    ? "Solve the captcha or log in again"
                    : "Log in or solve a captcha yourself first?"}
            </span>
            <span className="text-xs text-muted-foreground">
                {isRenewing
                    ? "Take control of the browser: your clicks and keys go straight to it. Get to the page the automation needs, then stop direct control — a check starting like the next run tells right away whether it works again."
                    : purpose === "import"
                      ? "Take control of the browser: your clicks and keys go straight to it. The login stays in this automation's browser profile for every run; nothing of it is written into the script."
                      : "Take control of the browser: your clicks and keys go straight to it. The recording starts on the page where you stop, and the login stays in this automation's browser profile for every run. Only possible now, before the first instruction."}
            </span>
            <Button type="button" variant="outline" className="self-start" onClick={onStart}>
                <MousePointerClick /> Take control of the browser
            </Button>
        </div>
    );
}

/** Same cookie (domain, name and path). */
function cookieId(cookie: CookieKey): string {
    return `${cookie.domain}\n${cookie.name}\n${cookie.path}`;
}

/**
 * After direct control: which session cookies to keep. A session cookie
 * is gone when the browser restarts — every run starts it anew — so a
 * login that lives in one would not survive; kept ones get an expiry.
 *
 * @param props.cookies The browser's session cookies.
 * @param props.onDecide The cookies to keep (empty: keep none).
 */
function SessionCookieDialog({
    cookies,
    onDecide,
}: {
    readonly cookies: readonly CookieKey[];
    readonly onDecide: (persist: readonly CookieKey[]) => void;
}) {
    const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(cookies.map(cookieId)));
    const keepNone = useCallback(() => onDecide([]), [onDecide]);
    const toggle = (id: string) =>
        setChosen((current) => {
            const next = new Set(current);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });
    return (
        <Dialog title="Keep the session cookies?" onClose={keepNone}>
            <p className="text-sm text-muted-foreground">
                These cookies live only until the browser closes, and every run starts a new
                browser. A login stored in them would be gone. Keep the ones you tick: they get an
                expiry date as far ahead as the browser allows (400 days). Whether the site still
                accepts them later is up to the site.
            </p>
            <div className="max-h-80 overflow-y-auto rounded-md border">
                <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                        <tr>
                            <th className="w-8 px-2 py-1.5" />
                            <th className="px-2 py-1.5 font-medium">Domain</th>
                            <th className="px-2 py-1.5 font-medium">Name</th>
                            <th className="px-2 py-1.5 font-medium">Path</th>
                        </tr>
                    </thead>
                    <tbody>
                        {cookies.map((cookie) => {
                            const id = cookieId(cookie);
                            return (
                                <tr key={id} className="border-t">
                                    <td className="px-2 py-1">
                                        <input
                                            type="checkbox"
                                            aria-label={`Keep ${cookie.name} of ${cookie.domain}`}
                                            checked={chosen.has(id)}
                                            onChange={() => toggle(id)}
                                        />
                                    </td>
                                    <td className="px-2 py-1 font-mono text-xs">{cookie.domain}</td>
                                    <td className="px-2 py-1 font-mono text-xs break-all">
                                        {cookie.name}
                                    </td>
                                    <td className="px-2 py-1 font-mono text-xs">{cookie.path}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={keepNone}>
                    Leave them as they are
                </Button>
                <Button
                    type="button"
                    disabled={chosen.size === 0}
                    onClick={() =>
                        onDecide(cookies.filter((cookie) => chosen.has(cookieId(cookie))))
                    }
                >
                    Keep {chosen.size} permanently
                </Button>
            </div>
        </Dialog>
    );
}

/**
 * Protected input for a secret or a one-time code. The value goes to the
 * host by POST and never into the chat or to the model.
 */
function InputCard({
    api,
    recordingId,
    state,
}: {
    readonly api: string;
    readonly recordingId: string;
    readonly state: RecordingState;
}) {
    const pending = state.pendingInput;
    const [value, setValue] = useState("");
    const [error, setError] = useState<string | null>(null);
    if (!pending) {
        return null;
    }
    const url = `${api}/recordings/${encodeURIComponent(recordingId)}/input/${pending.requestId}`;
    const submit = async (cancel: boolean) => {
        setError(null);
        try {
            await apiFetch(url, { method: "POST", body: cancel ? { cancel: true } : { value } });
            setValue("");
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const isSecret = pending.kind === "secret";
    return (
        <form
            className="mt-3 flex flex-col gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3"
            onSubmit={(e) => {
                e.preventDefault();
                void submit(false);
            }}
        >
            <span className="flex items-center gap-2 text-sm font-medium">
                <KeyRound className="size-4" /> {pending.label}
            </span>
            <span className="text-xs text-muted-foreground">
                {isSecret
                    ? pending.secretKind === "totp"
                        ? "Paste the authenticator seed (base32 or otpauth:// link). Codes are generated from it."
                        : "Stored encrypted in the secret store. The assistant never sees it."
                    : "Only used for this login, not stored."}
            </span>
            <div className="flex gap-2">
                <Input
                    type={pending.secretKind === "username" ? "text" : "password"}
                    autoComplete="off"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    autoFocus
                />
                <Button type="submit" disabled={!value}>
                    Save
                </Button>
                <Button type="button" variant="ghost" onClick={() => void submit(true)}>
                    Cancel
                </Button>
            </div>
            {error && <span className="text-xs text-destructive">{error}</span>}
        </form>
    );
}

/**
 * Save dialog: description, allowed domains, privilege.
 *
 * @param props.api API base.
 * @param props.recordingId Recording.
 * @param props.state Recording state (latest result, suggested domains).
 * @param props.onClose Close without saving.
 * @param props.onSaved Called after a successful save (opens the automation).
 */
function SaveDialog({
    api,
    recordingId,
    state,
    onClose,
    onSaved,
}: {
    readonly api: string;
    readonly recordingId: string;
    readonly state: RecordingState;
    readonly onClose: () => void;
    readonly onSaved: () => void;
}) {
    // An import is saved as a new automation, prefilled from the file.
    const isImporting = state.purpose === "import";
    const editing = state.editing;
    const isNewVersion = editing !== undefined && !isImporting;
    const [description, setDescription] = useState(
        // The assistant's checked description from finish wins over the saved one.
        state.result?.description ?? editing?.description ?? "",
    );
    const [domains, setDomains] = useState(
        [...new Set([...(editing?.domains ?? []), ...state.suggestedDomains])].join("\n"),
    );
    const [requiresPrivileged, setRequiresPrivileged] = useState(
        editing?.requiresPrivileged ?? false,
    );
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const save = async () => {
        setBusy(true);
        setError(null);
        try {
            const body: RecordingSaveDto = {
                description,
                domains: domains
                    .split(/[\s,]+/)
                    .map((d) => d.trim())
                    .filter(Boolean),
                requiresPrivileged,
            };
            await apiFetch(`${api}/recordings/${encodeURIComponent(recordingId)}/save`, {
                method: "POST",
                body,
            });
            onSaved();
        } catch (e) {
            setError((e as Error).message);
            setBusy(false);
        }
    };
    return (
        <Dialog
            title={
                isNewVersion
                    ? `Save as version ${editing.version + 1}`
                    : isImporting
                      ? "Save imported automation"
                      : "Save automation"
            }
            onClose={onClose}
        >
            <form
                className="flex flex-col gap-4"
                onSubmit={(e) => {
                    e.preventDefault();
                    void save();
                }}
            >
                <Field
                    label="Description"
                    hint="The assistant reads this to decide when to use the automation."
                >
                    <Textarea
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        rows={3}
                    />
                </Field>
                <Field
                    label="Allowed domains"
                    hint="One per line. example.com = exactly this host, *.example.com = its subdomains. Everything else is blocked during runs."
                >
                    <Textarea
                        value={domains}
                        onChange={(e) => setDomains(e.target.value)}
                        rows={4}
                        className="font-mono text-xs"
                    />
                </Field>
                <label className="flex items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        checked={requiresPrivileged}
                        onChange={(e) => setRequiresPrivileged(e.target.checked)}
                    />
                    Allow only in privileged runs (your own chats — not runs triggered by mails or
                    other outside input)
                </label>
                {error && <p className="text-sm text-destructive">{error}</p>}
                <div className="flex items-center justify-between gap-2">
                    <Button type="button" variant="ghost" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={busy || !description.trim()}>
                        <Save /> {isNewVersion ? "Save new version" : "Save automation"}
                    </Button>
                </div>
            </form>
        </Dialog>
    );
}

/**
 * Outcome of a renewal check: on success the way back to the automation;
 * on failure the hint to try again by hand, or to edit the automation by
 * chat when the site changed.
 *
 * @param props.api API base.
 * @param props.recordingId The renewal session.
 * @param props.automationId Automation.
 * @param props.renewal The check's state.
 * @param props.go Navigate.
 */
function RenewalCard({
    api,
    recordingId,
    automationId,
    renewal,
    go,
}: {
    readonly api: string;
    readonly recordingId: string;
    readonly automationId: string;
    readonly renewal: RenewalState;
    readonly go: (route: Route) => void;
}) {
    const [error, setError] = useState<string | null>(null);
    const editInstead = async () => {
        setError(null);
        try {
            await apiFetch(`${api}/recordings/${encodeURIComponent(recordingId)}/discard`, {
                method: "POST",
            });
            const { recordingId: editId } = await apiFetch<{ recordingId: string }>(
                `${api}/automations/${encodeURIComponent(automationId)}/edit`,
                { method: "POST" },
            );
            go({ view: "record", recordingId: editId });
        } catch (e) {
            setError((e as Error).message);
        }
    };
    if (renewal.status === "ok") {
        return (
            <div className="mr-8 flex flex-col gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2">
                <span className="flex items-center gap-2 font-medium">
                    <KeyRound className="size-4" /> Access renewed — runs work again.
                </span>
                <Button
                    size="sm"
                    variant="outline"
                    className="self-start"
                    onClick={() => go({ view: "detail", id: automationId })}
                >
                    Back to the automation
                </Button>
            </div>
        );
    }
    return (
        <div className="mr-8 flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2">
            <span>
                Not renewed yet. Take control again and get to the page the automation needs — or,
                if the site changed, edit the automation by chat.
            </span>
            <Button
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => void editInstead()}
            >
                <MessageSquare /> Edit in chat instead
            </Button>
            {error && <span className="text-xs text-destructive">{error}</span>}
        </div>
    );
}

/**
 * Discard the recording (and the secrets it stored); an edit leaves the
 * saved automation as it is and goes back to it.
 *
 * @param props.api API base.
 * @param props.recordingId Recording.
 * @param props.go Navigate.
 * @param props.editedAutomationId Set when the recording edits a saved automation.
 */
function DiscardButton({
    api,
    recordingId,
    go,
    editedAutomationId,
}: {
    readonly api: string;
    readonly recordingId: string;
    readonly go: (route: Route) => void;
    readonly editedAutomationId?: string | undefined;
}) {
    const [isConfirming, setIsConfirming] = useState(false);
    const isEditing = editedAutomationId !== undefined;
    return (
        <>
            <Button variant="ghost" size="sm" onClick={() => setIsConfirming(true)}>
                <Trash2 /> Discard
            </Button>
            {isConfirming && (
                <Dialog
                    title={isEditing ? "Discard the changes?" : "Discard the recording?"}
                    onClose={() => setIsConfirming(false)}
                >
                    <p className="text-sm text-muted-foreground">
                        {isEditing
                            ? "Throws away everything changed in this recording. The saved version of the automation stays as it is."
                            : "Throws away everything recorded so far, including the secrets entered for it."}
                    </p>
                    <div className="flex justify-end gap-2">
                        <Button variant="ghost" onClick={() => setIsConfirming(false)}>
                            Cancel
                        </Button>
                        <Button
                            variant="destructive"
                            onClick={() =>
                                void apiFetch(
                                    `${api}/recordings/${encodeURIComponent(recordingId)}/discard`,
                                    { method: "POST" },
                                ).then(() =>
                                    go(
                                        isEditing
                                            ? { view: "detail", id: editedAutomationId }
                                            : { view: "list" },
                                    ),
                                )
                            }
                        >
                            <Trash2 /> Discard
                        </Button>
                    </div>
                </Dialog>
            )}
        </>
    );
}

/**
 * A request to do something outside the browser ("Your turn"), in its own
 * color; it shows whether it is still open.
 *
 * @param props.message The request.
 */
function InterventionBubble({ message }: { readonly message: RecordingMessage }) {
    const status = message.intervention?.status ?? "waiting";
    return (
        <div
            className={cn(
                "mr-8 flex items-start gap-2 self-start rounded-lg border px-3 py-2",
                status === "waiting"
                    ? "border-amber-500/60 bg-amber-500/15 text-amber-950 dark:text-amber-100"
                    : "border-amber-500/30 bg-amber-500/5 text-muted-foreground",
            )}
        >
            {status === "waiting" ? (
                <Hand className="mt-0.5 size-4 shrink-0 animate-pulse" />
            ) : (
                <Hand className="mt-0.5 size-4 shrink-0" />
            )}
            <div className="flex flex-col gap-1">
                <span className="text-xs font-medium uppercase tracking-wide">
                    {status === "waiting"
                        ? "Your turn"
                        : status === "done"
                          ? "Your turn — done"
                          : "Your turn — no longer waiting"}
                </span>
                <Markdown text={message.text} />
            </div>
        </div>
    );
}

/** How the live view and the chat share the browser tab. */
type LayoutMode = "side" | "stacked";

/** localStorage key of the chosen {@link LayoutMode}. */
const LAYOUT_STORAGE_KEY = "familiar.browser.recordingLayout";

/**
 * The recording layout, remembered in localStorage.
 *
 * @returns Current mode and setter.
 */
function useLayoutMode(): [LayoutMode, (mode: LayoutMode) => void] {
    const [mode, setMode] = useState<LayoutMode>(() => {
        try {
            return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === "stacked"
                ? "stacked"
                : "side";
        } catch {
            return "side";
        }
    });
    const update = useCallback((next: LayoutMode) => {
        setMode(next);
        try {
            window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
        } catch {
            // storage unavailable (private mode): the choice lasts for this page only
        }
    }, []);
    return [mode, update];
}

/**
 * Switch between side-by-side and stacked layout.
 *
 * @param props.value Current mode.
 * @param props.onChange Pick a mode.
 */
function LayoutToggle({
    value,
    onChange,
}: {
    readonly value: LayoutMode;
    readonly onChange: (mode: LayoutMode) => void;
}) {
    const options = [
        { mode: "side", icon: Columns2, label: "Browser and chat side by side" },
        { mode: "stacked", icon: Rows2, label: "Browser above the chat" },
    ] as const;
    return (
        <div className="flex items-center gap-0.5 rounded-lg border p-0.5">
            {options.map((option) => (
                <button
                    key={option.mode}
                    type="button"
                    title={option.label}
                    aria-label={option.label}
                    aria-pressed={value === option.mode}
                    className={`rounded-md p-1.5 transition-colors ${value === option.mode ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                    onClick={() => onChange(option.mode)}
                >
                    <option.icon className="size-4" />
                </button>
            ))}
        </div>
    );
}

/**
 * The nearest scrolling ancestor (the page's scroll area).
 *
 * @param element Start element.
 * @returns The scroll container, or the document's scrolling element.
 */
function findScrollParent(element: HTMLElement): HTMLElement {
    for (let node = element.parentElement; node; node = node.parentElement) {
        const { overflowY } = window.getComputedStyle(node);
        if (overflowY === "auto" || overflowY === "scroll") {
            return node;
        }
    }
    return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** Space kept below the side-by-side chat (the page's bottom padding). */
const VIEWPORT_BOTTOM_GAP_PX = 24;

/**
 * A chat panel at most as high as the page's scroll area leaves below its
 * position; its message list scrolls inside.
 *
 * @param props.children The chat.
 */
function ViewportBoundPanel({ children }: { readonly children: ReactNode }) {
    const ref = useRef<HTMLDivElement | null>(null);
    const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) {
            return;
        }
        const scroller = findScrollParent(element);
        const measure = () => {
            // Offset inside the scrolled content, so scrolling does not change it.
            const offset =
                element.getBoundingClientRect().top -
                scroller.getBoundingClientRect().top +
                scroller.scrollTop;
            setMaxHeight(Math.max(240, scroller.clientHeight - offset - VIEWPORT_BOTTOM_GAP_PX));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(scroller);
        window.addEventListener("resize", measure);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", measure);
        };
    }, []);
    return (
        <div ref={ref} className="flex min-w-0 flex-col" style={{ maxHeight }}>
            <Panel className="flex min-h-0 flex-1 flex-col">{children}</Panel>
        </div>
    );
}

/** Aspect ratio (width / height) of the live view box. */
const SCREENCAST_ASPECT = 16 / 10;

/** Share of the scroll area's height the stuck live view keeps at least. */
const STUCK_MIN_HEIGHT_SHARE = 0.25;

/** Share of the scroll area's height the live view takes at most (the chat stays in sight). */
const STACKED_MAX_HEIGHT_SHARE = 0.7;

/**
 * The live view above the chat: once the page scrolls past it, it sticks to
 * the top of the scroll area and shrinks with the scrolling, down to a
 * quarter of the area's height. It is never higher than 70 % of the area,
 * so the chat below stays in sight. The space it leaves in the flow stays
 * the same (margin below), so the chat does not jump while it shrinks.
 * Stuck, a fade below it lets the chat disappear softly instead of
 * running into its border.
 *
 * @param props Like {@link Screencast}.
 */
function StickyScreencast(props: Omit<Parameters<typeof Screencast>[0], "height">) {
    const sentinelRef = useRef<HTMLDivElement | null>(null);
    const [size, setSize] = useState<{
        natural: number;
        shown: number;
        isStuck: boolean;
    } | null>(null);
    useLayoutEffect(() => {
        const sentinel = sentinelRef.current;
        if (!sentinel) {
            return;
        }
        const scroller = findScrollParent(sentinel);
        let frame = 0;
        const measure = () => {
            frame = 0;
            const natural = Math.min(
                sentinel.getBoundingClientRect().width / SCREENCAST_ASPECT,
                scroller.clientHeight * STACKED_MAX_HEIGHT_SHARE,
            );
            const passed = Math.max(
                0,
                scroller.getBoundingClientRect().top - sentinel.getBoundingClientRect().top,
            );
            const minimum = Math.min(natural, scroller.clientHeight * STUCK_MIN_HEIGHT_SHARE);
            const shown = Math.max(minimum, natural - passed);
            const isStuck = passed > 0;
            setSize((old) =>
                old && old.natural === natural && old.shown === shown && old.isStuck === isStuck
                    ? old
                    : { natural, shown, isStuck },
            );
        };
        const schedule = () => {
            if (frame === 0) {
                frame = requestAnimationFrame(measure);
            }
        };
        measure();
        scroller.addEventListener("scroll", schedule, { passive: true });
        const observer = new ResizeObserver(schedule);
        observer.observe(sentinel);
        observer.observe(scroller);
        return () => {
            cancelAnimationFrame(frame);
            scroller.removeEventListener("scroll", schedule);
            observer.disconnect();
        };
    }, []);
    return (
        <>
            {/* Zero-height marker of where the live view would be without sticking. */}
            <div ref={sentinelRef} className="-mb-4 h-0 w-full" aria-hidden />
            <div
                className="sticky top-0 z-10 bg-background"
                style={
                    size
                        ? { height: size.shown, marginBottom: size.natural - size.shown }
                        : undefined
                }
            >
                <Screencast {...props} height={size?.shown} />
                {size?.isStuck && (
                    <div
                        aria-hidden
                        className="pointer-events-none absolute inset-x-0 top-full h-8 bg-gradient-to-b from-background to-transparent"
                    />
                )}
            </div>
        </>
    );
}

/**
 * A test run the assistant started, passed or failed, as a colored note.
 *
 * @param props.message The note.
 */
function TestRunNote({ message }: { readonly message: RecordingMessage }) {
    const look =
        message.testRun === "passed"
            ? {
                  icon: CircleCheck,
                  tone: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300",
              }
            : message.testRun === "failed"
              ? { icon: CircleX, tone: "bg-destructive/15 text-destructive" }
              : {
                    icon: FlaskConical,
                    tone: "bg-violet-500/15 text-violet-800 dark:text-violet-300",
                };
    return (
        <div
            className={`flex items-start gap-2 self-start rounded-lg px-3 py-1.5 text-xs ${look.tone}`}
        >
            <look.icon className="mt-0.5 size-3.5 shrink-0" />
            <span className="whitespace-pre-wrap">{message.text}</span>
        </div>
    );
}

/**
 * Whether a chat line is a note about something the recording collected
 * (a script change, a placeholder or secret, new domains) rather than a message.
 *
 * @param message Chat line.
 * @returns true for notes.
 */
function isChatNote(message: RecordingMessage): boolean {
    return (
        message.scriptChanged === true ||
        message.addedVariable !== undefined ||
        message.addedDomains !== undefined
    );
}

/**
 * A note in the chat about what the recording collected; a click opens the
 * tab that lists it.
 *
 * @param props.message The note.
 * @param props.onOpen Open a tab.
 */
function ChatNote({
    message,
    onOpen,
}: {
    readonly message: RecordingMessage;
    readonly onOpen: (tab: string) => void;
}) {
    const note = message.scriptChanged
        ? {
              tab: "script",
              title: "Show the script",
              icon: CircleCheck,
              tone: "bg-emerald-500/15 text-emerald-800 hover:bg-emerald-500/25 dark:text-emerald-300",
              label: "Script:",
              detail: message.text,
          }
        : message.addedVariable?.kind === "parameter"
          ? {
                tab: "variables",
                title: "Show the placeholders and secrets",
                icon: Variable,
                tone: "bg-sky-500/15 text-sky-800 hover:bg-sky-500/25 dark:text-sky-300",
                label: "Placeholder added:",
                detail: `%${message.addedVariable.name}% — ${message.addedVariable.description}`,
            }
          : message.addedVariable
            ? {
                  tab: "variables",
                  title: "Show the placeholders and secrets",
                  icon: KeyRound,
                  tone: "bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-300",
                  label: "Secret stored:",
                  detail: `%${message.addedVariable.name}% — ${message.addedVariable.description}`,
              }
            : {
                  tab: "domains",
                  title: "Show the visited domains",
                  icon: Globe,
                  tone: "bg-slate-500/15 text-slate-700 hover:bg-slate-500/25 dark:text-slate-300",
                  label: "Domain visited:",
                  detail: (message.addedDomains ?? []).join(", "),
              };
    return (
        <button
            type="button"
            title={note.title}
            className={`flex items-center gap-2 self-start rounded-lg px-3 py-1.5 text-left text-xs ${note.tone}`}
            onClick={() => onOpen(note.tab)}
        >
            <note.icon className="size-3.5 shrink-0" />
            <span>
                {note.label} <strong>{note.detail}</strong>
            </span>
        </button>
    );
}
