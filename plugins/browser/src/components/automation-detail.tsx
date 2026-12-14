import {
    Download,
    KeyRound,
    Loader2,
    MessageSquare,
    Play,
    RotateCcw,
    Save,
    ScrollText,
    Trash2,
    TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Dialog, Field, HoverHint, Panel, StatusBadge } from "@/components/bits";
import { PageHeader } from "@/components/page-header";
import { RunResultBody } from "@/components/run-result";
import { type StepFlags, StepList } from "@/components/step-list";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { Automation, Step } from "@/host/store/Automation";
import type { Attention, AutomationEditDto, RunDto } from "@/host/web/Protocol";
import { apiFetch, formatTime } from "@/lib/api";
import type { Route } from "@/lib/route";

interface DetailResponse {
    readonly automation: Automation;
    readonly history: { version: number; changeReason: string; updatedAt: string }[];
    readonly runs: RunDto[];
    readonly secrets: { variable: string; isSet: boolean }[];
    /** Session that records, edits or renews this automation right now. */
    readonly openRecordingId?: string;
    readonly openRecordingPurpose?: "record" | "edit" | "renew" | "import";
    /** Set when the newest finished run failed. */
    readonly attention?: Attention;
    /** Whether a step depends on access unlocked by hand (it can be renewed). */
    readonly hasAccessGate: boolean;
}

/** Button label for an open session, by its purpose. */
const OPEN_SESSION_BUTTON = {
    record: "Open the recording",
    edit: "Open the edit",
    renew: "Open the renewal",
    import: "Open the import",
} as const;

/** Characters of a run's result shown in the table. */
const RESULT_PREVIEW_LENGTH = 256;

/** Flags of all steps (nested included). */
function collectFlags(steps: readonly Step[], into: StepFlags = {}): StepFlags {
    for (const step of steps) {
        into[step.id] = { approval: step.approval === true, optional: step.optional === true };
        // Not the host's childStepLists: that module would pull zod into the page bundle.
        for (const nested of [
            step.forEach?.steps ?? [],
            ...(step.paths ?? []).map((p) => p.steps),
        ]) {
            collectFlags(nested, into);
        }
    }
    return into;
}

/**
 * Whether a run has not finished yet.
 *
 * @param run Run.
 * @returns True while queued or running.
 */
function isRunActive(run: RunDto): boolean {
    return run.status === "queued" || run.status === "running";
}

/**
 * One automation, below the web UI's breadcrumb ("… > Browser > <id>"):
 * header actions (test run, save, delete) and three tabs — the runs, the
 * steps with the user's checkboxes, and the settings with secrets and
 * versions.
 *
 * @param props.api API base.
 * @param props.id Automation id.
 * @param props.go Navigate.
 */
export function AutomationDetail({
    api,
    id,
    go,
}: {
    readonly api: string;
    readonly id: string;
    readonly go: (route: Route) => void;
}) {
    const [data, setData] = useState<DetailResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [description, setDescription] = useState("");
    const [domains, setDomains] = useState("");
    const [requiresPrivileged, setRequiresPrivileged] = useState(false);
    const [flags, setFlags] = useState<StepFlags>({});
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    const [tab, setTab] = useState("runs");
    const [isTesting, setIsTesting] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const [shownRunId, setShownRunId] = useState<string | null>(null);
    const [isOpeningEditor, setIsOpeningEditor] = useState(false);
    const base = `${api}/automations/${encodeURIComponent(id)}`;

    const load = useCallback(async () => {
        try {
            const detail = await apiFetch<DetailResponse>(base);
            setData(detail);
            setDescription(detail.automation.description);
            setDomains(detail.automation.domains.join("\n"));
            setRequiresPrivileged(detail.automation.requiresPrivileged);
            setFlags(collectFlags(detail.automation.steps));
            setError(null);
        } catch (e) {
            setError((e as Error).message);
        }
    }, [base]);

    useEffect(() => {
        void load();
    }, [load]);

    // Live run updates: refresh the runs when a run of this automation changes status.
    useEffect(() => {
        const source = new EventSource(`${api}/events`);
        source.addEventListener("run", (event) => {
            const update = JSON.parse((event as MessageEvent<string>).data) as {
                automationId: string;
                event: { type: string };
            };
            if (update.automationId === id && update.event.type === "run-status") {
                void apiFetch<DetailResponse>(base).then((detail) =>
                    setData((old) =>
                        old ? { ...old, runs: detail.runs, history: detail.history } : detail,
                    ),
                );
            }
        });
        return () => source.close();
    }, [api, base, id]);

    const dirty = useMemo(() => {
        if (!data) {
            return false;
        }
        const a = data.automation;
        return (
            description !== a.description ||
            domains.trim() !== a.domains.join("\n") ||
            requiresPrivileged !== a.requiresPrivileged ||
            JSON.stringify(flags) !== JSON.stringify(collectFlags(a.steps))
        );
    }, [data, description, domains, requiresPrivileged, flags]);

    if (error) {
        return (
            <>
                <PageHeader crumbs={[{ label: id }]} />
                <p className="text-sm text-destructive">{error}</p>
            </>
        );
    }
    if (!data) {
        return (
            <>
                <PageHeader crumbs={[{ label: id }]} />
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </>
        );
    }
    const automation = data.automation;
    const stepCount = Object.keys(collectFlags(automation.steps)).length;
    const shownRun = data.runs.find((run) => run.id === shownRunId) ?? null;

    const save = async () => {
        setSaving(true);
        setMessage(null);
        try {
            const body: AutomationEditDto = {
                expectedVersion: automation.version,
                description,
                domains: domains
                    .split(/[\s,]+/)
                    .map((d) => d.trim())
                    .filter(Boolean),
                requiresPrivileged,
                stepFlags: flags,
            };
            await apiFetch(base, { method: "PUT", body });
            await load();
            setMessage("Saved as a new version.");
        } catch (e) {
            setMessage((e as Error).message);
        } finally {
            setSaving(false);
        }
    };

    /**
     * Open the automation in the browser: to edit it by chat or to renew
     * its access by hand. An open session is shown instead of a new one.
     *
     * @param purpose What for.
     */
    const openSession = async (purpose: "edit" | "renew") => {
        if (data.openRecordingId !== undefined) {
            go({ view: "record", recordingId: data.openRecordingId });
            return;
        }
        setIsOpeningEditor(true);
        setMessage(null);
        try {
            const { recordingId } = await apiFetch<{ recordingId: string }>(`${base}/${purpose}`, {
                method: "POST",
            });
            go({ view: "record", recordingId });
        } catch (e) {
            setMessage((e as Error).message);
            setIsOpeningEditor(false);
        }
    };
    const hasOpenSession = data.openRecordingId !== undefined;
    const editBlocker =
        dirty && !hasOpenSession
            ? "Save or reset your changes first — the chat edits the saved version."
            : null;

    return (
        <>
            <PageHeader crumbs={[{ label: automation.id }]}>
                <Badge>v{automation.version}</Badge>
                {automation.changeReason === "healed" && <Badge tone="warn">self-healed</Badge>}
                <div className="ml-auto flex items-center gap-2">
                    {message && (
                        <span className="hidden text-xs text-muted-foreground lg:inline">
                            {message}
                        </span>
                    )}
                    <Button size="sm" onClick={() => setIsTesting(true)}>
                        <Play /> Test run
                    </Button>
                    {hasOpenSession ? (
                        <Button
                            size="sm"
                            variant="outline"
                            onClick={() => void openSession("edit")}
                        >
                            <MessageSquare />{" "}
                            {OPEN_SESSION_BUTTON[data.openRecordingPurpose ?? "edit"]}
                        </Button>
                    ) : (
                        <>
                            {data.hasAccessGate && (
                                <HoverHint hint="Solve the captcha or log in by hand again; the steps stay as they are.">
                                    <Button
                                        size="sm"
                                        variant={
                                            data.attention?.kind === "access-expired"
                                                ? "default"
                                                : "outline"
                                        }
                                        onClick={() => void openSession("renew")}
                                        disabled={isOpeningEditor}
                                    >
                                        <KeyRound /> Renew access
                                    </Button>
                                </HoverHint>
                            )}
                            <HoverHint hint={editBlocker}>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => void openSession("edit")}
                                    disabled={isOpeningEditor || editBlocker !== null}
                                >
                                    <MessageSquare /> Edit in chat
                                </Button>
                            </HoverHint>
                        </>
                    )}
                    <HoverHint hint={dirty ? null : "No unsaved changes in steps or settings."}>
                        <Button
                            size="sm"
                            variant={dirty ? "default" : "outline"}
                            onClick={() => void save()}
                            disabled={!dirty || saving}
                        >
                            <Save /> Save
                        </Button>
                    </HoverHint>
                    <HoverHint hint="Download as a file to import elsewhere. It holds the steps, URLs and check texts as recorded — no secrets, no logins, no example values, no preview image. Look through it before passing it on.">
                        <Button size="sm" variant="outline" asChild>
                            <a
                                href={`${base}/export`}
                                download={`${automation.id}.automation.json`}
                            >
                                <Download /> Export
                            </a>
                        </Button>
                    </HoverHint>
                    <Button size="sm" variant="outline" onClick={() => setIsDeleting(true)}>
                        <Trash2 /> Delete
                    </Button>
                </div>
            </PageHeader>
            {data.attention && (
                <AttentionNotice
                    attention={data.attention}
                    canRenew={data.hasAccessGate && !hasOpenSession}
                    canEdit={!hasOpenSession && editBlocker === null}
                    isBusy={isOpeningEditor}
                    onRenew={() => void openSession("renew")}
                    onEdit={() => void openSession("edit")}
                    onShowRun={() => {
                        setTab("runs");
                        setShownRunId(data.attention?.runId ?? null);
                    }}
                />
            )}
            <button
                type="button"
                className="group flex flex-col gap-1 self-start text-left"
                title="Edit in Settings"
                onClick={() => setTab("settings")}
            >
                <h1 className="font-mono text-xl font-semibold group-hover:underline">
                    {automation.id}
                </h1>
                <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                    {description.trim() || "No description yet."}
                </p>
            </button>
            <Tabs value={tab} onValueChange={setTab}>
                <TabsList variant="line">
                    <TabsTrigger value="runs">Runs ({data.runs.length})</TabsTrigger>
                    <TabsTrigger value="steps">Steps ({stepCount})</TabsTrigger>
                    <TabsTrigger value="secrets">Secrets ({automation.secrets.length})</TabsTrigger>
                    <TabsTrigger value="versions">Versions ({data.history.length})</TabsTrigger>
                    <TabsTrigger value="settings">Settings</TabsTrigger>
                </TabsList>
                <TabsContent value="runs" className="pt-2">
                    <RunsTable
                        runs={data.runs}
                        onOpen={(run) =>
                            isRunActive(run)
                                ? go({ view: "run", runId: run.id })
                                : setShownRunId(run.id)
                        }
                    />
                </TabsContent>
                <TabsContent value="steps" className="pt-2">
                    <Panel>
                        <StepList
                            steps={automation.steps}
                            startUrl={automation.startUrl}
                            flags={flags}
                            onFlags={setFlags}
                        />
                    </Panel>
                </TabsContent>
                <TabsContent value="secrets" className="pt-2">
                    <SecretsPanel base={base} automation={automation} status={data.secrets} />
                </TabsContent>
                <TabsContent value="versions" className="pt-2">
                    <VersionsPanel
                        base={base}
                        history={data.history}
                        current={automation.version}
                        onRestored={() => void load()}
                    />
                </TabsContent>
                <TabsContent value="settings" className="pt-2">
                    <Panel>
                        <div className="flex flex-col gap-4">
                            <Field
                                label="Description"
                                hint="The assistant reads this to pick the automation."
                            >
                                <Textarea
                                    value={description}
                                    onChange={(e) => setDescription(e.target.value)}
                                    rows={3}
                                />
                            </Field>
                            <Field label="Start page">
                                <Input value={automation.startUrl} readOnly />
                            </Field>
                            <Field
                                label="Allowed domains"
                                hint="One per line: example.com, *.example.com (subdomains) or *."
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
                                Allow only in privileged runs (your own chats — not runs triggered
                                by mails or other outside input)
                            </label>
                            {automation.parameters.length > 0 && (
                                <div className="text-sm">
                                    <span className="font-medium">Parameters</span>
                                    <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                                        {automation.parameters.map((p) => (
                                            <li key={p.name}>
                                                <code>%{p.name}%</code> — {p.description}
                                                {p.example ? ` (e.g. ${p.example})` : ""}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                    </Panel>
                </TabsContent>
            </Tabs>
            {isTesting && (
                <TestRunDialog
                    base={base}
                    automation={automation}
                    onClose={() => setIsTesting(false)}
                    onStarted={(run) => go({ view: "run", runId: run.id })}
                />
            )}
            {isDeleting && (
                <Dialog title={`Delete ${automation.id}?`} onClose={() => setIsDeleting(false)}>
                    <p className="text-sm text-muted-foreground">
                        Removes the automation, its browser profile (logins), stored secrets,
                        versions and run history.
                    </p>
                    <div className="flex justify-end gap-2">
                        <Button variant="ghost" onClick={() => setIsDeleting(false)}>
                            Cancel
                        </Button>
                        <Button
                            variant="destructive"
                            onClick={() =>
                                void apiFetch(base, { method: "DELETE" }).then(() =>
                                    go({ view: "list" }),
                                )
                            }
                        >
                            <Trash2 /> Delete
                        </Button>
                    </div>
                </Dialog>
            )}
            {shownRun && (
                <RunResultDialog
                    api={api}
                    run={shownRun}
                    onClose={() => setShownRunId(null)}
                    onOpenLog={() => go({ view: "run", runId: shownRun.id })}
                />
            )}
        </>
    );
}

/**
 * Plain text of a run's result for the table: summary (or error) without
 * markdown marks, cut.
 *
 * @param run Run.
 * @returns Preview text.
 */
function resultPreview(run: RunDto): string {
    const text = (run.summary ?? run.error ?? "")
        .replace(/[*_`#>|]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return text.length > RESULT_PREVIEW_LENGTH ? `${text.slice(0, RESULT_PREVIEW_LENGTH)}…` : text;
}

/**
 * The runs as a table; a click opens the result (or the live view of a
 * run that is still going).
 *
 * @param props.runs Runs, newest first.
 * @param props.onOpen Row click.
 */
function RunsTable({
    runs,
    onOpen,
}: {
    readonly runs: readonly RunDto[];
    readonly onOpen: (run: RunDto) => void;
}) {
    if (runs.length === 0) {
        return <p className="text-sm text-muted-foreground">No runs yet.</p>;
    }
    return (
        <div className="overflow-x-auto rounded-xl border">
            <table className="w-full text-left text-sm">
                <thead className="border-b bg-muted/50 text-xs text-muted-foreground">
                    <tr>
                        <th className="px-3 py-2 font-medium">Status</th>
                        <th className="px-3 py-2 font-medium whitespace-nowrap">Date</th>
                        <th className="px-3 py-2 font-medium">Actor</th>
                        <th className="px-3 py-2 font-medium">Version</th>
                        <th className="w-full px-3 py-2 font-medium">Result</th>
                    </tr>
                </thead>
                <tbody>
                    {runs.map((run) => (
                        <tr
                            key={run.id}
                            tabIndex={0}
                            className="cursor-pointer border-b align-top last:border-b-0 hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
                            onClick={() => onOpen(run)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    onOpen(run);
                                }
                            }}
                        >
                            <td className="px-3 py-2">
                                <span className="flex items-center gap-1.5">
                                    <StatusBadge status={run.status} />
                                    {isRunActive(run) && (
                                        <Loader2 className="size-3 animate-spin" />
                                    )}
                                    {run.healed && <Badge tone="warn">healed</Badge>}
                                </span>
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                                {formatTime(run.createdAt)}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                                {run.origin === "agent"
                                    ? "Assistant"
                                    : run.origin === "renewal"
                                      ? "Access renewal"
                                      : "Test run"}
                            </td>
                            <td className="px-3 py-2 text-muted-foreground">
                                {run.versionUsed ? `v${run.versionUsed}` : "–"}
                            </td>
                            <td className="px-3 py-2">
                                <span
                                    className={
                                        run.status === "failed"
                                            ? "line-clamp-2 text-destructive"
                                            : "line-clamp-2"
                                    }
                                >
                                    {isRunActive(run) ? (
                                        <span className="text-muted-foreground">
                                            In progress — click to watch
                                        </span>
                                    ) : (
                                        resultPreview(run)
                                    )}
                                </span>
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/**
 * The full result of a finished run: request, summary as markdown, error,
 * control check, data, files and the failure screenshot.
 *
 * @param props.api API base.
 * @param props.run Run.
 * @param props.onClose Close.
 * @param props.onOpenLog Open the run's page with its full log.
 */
function RunResultDialog({
    api,
    run,
    onClose,
    onOpenLog,
}: {
    readonly api: string;
    readonly run: RunDto;
    readonly onClose: () => void;
    readonly onOpenLog: () => void;
}) {
    return (
        <Dialog
            title={
                <span className="flex items-center gap-2">
                    Run of {formatTime(run.createdAt)} <StatusBadge status={run.status} />
                </span>
            }
            onClose={onClose}
            className="max-w-3xl"
        >
            <RunResultBody api={api} run={run} />
            <div className="flex justify-end">
                <Button variant="outline" size="sm" onClick={onOpenLog}>
                    <ScrollText /> Full log
                </Button>
            </div>
        </Dialog>
    );
}

/**
 * Ask for the request of a test run and start it.
 *
 * @param props.base Automation API base.
 * @param props.automation Automation (parameter examples).
 * @param props.onClose Close.
 * @param props.onStarted Called with the queued run.
 */
function TestRunDialog({
    base,
    automation,
    onClose,
    onStarted,
}: {
    readonly base: string;
    readonly automation: Automation;
    readonly onClose: () => void;
    readonly onStarted: (run: RunDto) => void;
}) {
    const [prompt, setPrompt] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [isStarting, setIsStarting] = useState(false);
    const start = async () => {
        setError(null);
        setIsStarting(true);
        try {
            onStarted(await apiFetch<RunDto>(`${base}/runs`, { method: "POST", body: { prompt } }));
        } catch (e) {
            setError((e as Error).message);
            setIsStarting(false);
        }
    };
    return (
        <Dialog title="Test run" onClose={onClose}>
            <form
                className="flex flex-col gap-4"
                onSubmit={(e) => {
                    e.preventDefault();
                    void start();
                }}
            >
                <Field
                    label="Request"
                    hint={
                        automation.parameters.length > 0
                            ? `Fills the parameters: ${automation.parameters.map((p) => `%${p.name}%`).join(", ")}.`
                            : "Optional: the automation takes no parameters."
                    }
                >
                    <Textarea
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                e.currentTarget.form?.requestSubmit();
                            }
                        }}
                        rows={3}
                        autoFocus
                        placeholder={
                            automation.parameters.length > 0
                                ? `e.g. "${automation.parameters.map((p) => p.example ?? p.name).join(", ")}"`
                                : "Optional request"
                        }
                    />
                </Field>
                {error && <p className="text-sm text-destructive">{error}</p>}
                <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={isStarting}>
                        {isStarting ? <Loader2 className="animate-spin" /> : <Play />} Start
                    </Button>
                </div>
            </form>
        </Dialog>
    );
}

/** Set or replace the automation's secrets (values never shown). */
function SecretsPanel({
    base,
    automation,
    status,
}: {
    readonly base: string;
    readonly automation: Automation;
    readonly status: { variable: string; isSet: boolean }[];
}) {
    const [editing, setEditing] = useState<string | null>(null);
    const [value, setValue] = useState("");
    const [note, setNote] = useState<string | null>(null);
    const store = async (variable: string) => {
        try {
            await apiFetch(`${base}/secrets/${encodeURIComponent(variable)}`, {
                method: "POST",
                body: { value },
            });
            setNote(`${variable} stored.`);
            setEditing(null);
            setValue("");
        } catch (e) {
            setNote((e as Error).message);
        }
    };
    return (
        <Panel>
            {automation.secrets.length === 0 && (
                <p className="text-sm text-muted-foreground">
                    This automation types no secrets into the page.
                </p>
            )}
            <ul className="flex flex-col gap-2 text-sm">
                {automation.secrets.map((secret) => {
                    const isSet = status.find((s) => s.variable === secret.variable)?.isSet;
                    return (
                        <li key={secret.variable} className="flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-2">
                                <span className="flex items-center gap-2">
                                    <KeyRound className="size-4 text-muted-foreground" />
                                    {secret.description ?? secret.variable}
                                    <Badge tone={isSet ? "good" : "bad"}>
                                        {isSet ? secret.kind : "missing"}
                                    </Badge>
                                </span>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                        setEditing(
                                            editing === secret.variable ? null : secret.variable,
                                        )
                                    }
                                >
                                    {isSet ? "Replace" : "Set"}
                                </Button>
                            </div>
                            {editing === secret.variable && (
                                <form
                                    className="flex gap-2"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        void store(secret.variable);
                                    }}
                                >
                                    <Input
                                        type={secret.kind === "username" ? "text" : "password"}
                                        autoComplete="off"
                                        value={value}
                                        onChange={(e) => setValue(e.target.value)}
                                        autoFocus
                                    />
                                    <Button type="submit" disabled={!value}>
                                        Store
                                    </Button>
                                </form>
                            )}
                        </li>
                    );
                })}
            </ul>
            {note && <p className="mt-2 text-xs text-muted-foreground">{note}</p>}
        </Panel>
    );
}

/** Saved versions with restore. */
function VersionsPanel({
    base,
    history,
    current,
    onRestored,
}: {
    readonly base: string;
    readonly history: { version: number; changeReason: string; updatedAt: string }[];
    readonly current: number;
    readonly onRestored: () => void;
}) {
    const reasons: Record<string, string> = {
        recorded: "recorded",
        edited: "edited",
        healed: "self-healed",
        imported: "imported",
    };
    return (
        <Panel>
            <ul className="flex flex-col gap-1 text-sm">
                {history.map((entry) => (
                    <li key={entry.version} className="flex items-center justify-between gap-2">
                        <span>
                            v{entry.version} · {reasons[entry.changeReason] ?? entry.changeReason}{" "}
                            <span className="text-xs text-muted-foreground">
                                {formatTime(entry.updatedAt)}
                            </span>
                        </span>
                        {entry.version !== current && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                    void apiFetch(`${base}/restore/${entry.version}`, {
                                        method: "POST",
                                    }).then(onRestored)
                                }
                            >
                                <RotateCcw /> Restore
                            </Button>
                        )}
                    </li>
                ))}
            </ul>
        </Panel>
    );
}

/**
 * Why the automation needs the user, with what to do about it.
 *
 * @param props.attention Why.
 * @param props.canRenew Whether "Renew access" is offered.
 * @param props.canEdit Whether "Edit in chat" is offered.
 * @param props.isBusy A session is being opened.
 * @param props.onRenew Open a renewal.
 * @param props.onEdit Open an edit by chat.
 * @param props.onShowRun Show the failed run.
 */
function AttentionNotice({
    attention,
    canRenew,
    canEdit,
    isBusy,
    onRenew,
    onEdit,
    onShowRun,
}: {
    readonly attention: Attention;
    readonly canRenew: boolean;
    readonly canEdit: boolean;
    readonly isBusy: boolean;
    readonly onRenew: () => void;
    readonly onEdit: () => void;
    readonly onShowRun: () => void;
}) {
    const isExpired = attention.kind === "access-expired";
    return (
        <div
            className={
                isExpired
                    ? "flex flex-col gap-2 rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 text-sm"
                    : "flex flex-col gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
            }
        >
            <p className="flex items-center gap-2 font-medium">
                {isExpired ? <KeyRound className="size-4" /> : <TriangleAlert className="size-4" />}
                {isExpired ? "The access you unlocked by hand has expired" : "The last run failed"}
                <span className="font-normal text-muted-foreground">
                    · {formatTime(attention.since)}
                </span>
            </p>
            <p className="text-muted-foreground">
                {isExpired
                    ? "The site no longer accepts the captcha or login you did by hand, so every run stops at that point. Renew it: solve the captcha or log in once more — the steps stay as they are."
                    : attention.reason}
            </p>
            <div className="flex flex-wrap gap-2">
                {canRenew && (
                    <Button size="sm" onClick={onRenew} disabled={isBusy}>
                        <KeyRound /> Renew access
                    </Button>
                )}
                {canEdit && (
                    <Button size="sm" variant="outline" onClick={onEdit} disabled={isBusy}>
                        <MessageSquare /> Edit in chat
                    </Button>
                )}
                <Button size="sm" variant="ghost" onClick={onShowRun}>
                    <ScrollText /> Show the run
                </Button>
            </div>
        </div>
    );
}
