import { Globe, ImageOff, KeyRound, Plus, Radio, TriangleAlert, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, Panel, StatusBadge } from "@/components/bits";
import { ImportAutomationDialog } from "@/components/import-automation";
import { NewAutomationDialog } from "@/components/new-automation";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import type { Attention, AutomationListItem } from "@/host/web/Protocol";
import { apiFetch, formatTime } from "@/lib/api";
import type { Route } from "@/lib/route";
import { cn } from "@/lib/utils";

/**
 * Preview of an automation's start page; a placeholder when the automation
 * has none or the image does not decode.
 *
 * @param props.src Data URL from `automation.json`, if any.
 * @returns The preview area of a tile.
 */
function AutomationThumbnail({ src }: { readonly src: string | undefined }) {
    const [isBroken, setIsBroken] = useState(false);
    if (!src || isBroken) {
        return (
            <div className="flex w-36 shrink-0 items-center justify-center self-stretch border-r bg-muted text-muted-foreground">
                <ImageOff className="size-6 opacity-50" aria-label="No preview" />
            </div>
        );
    }
    return (
        <img
            src={src}
            alt=""
            onError={() => setIsBroken(true)}
            className="w-36 shrink-0 self-stretch border-r bg-muted object-cover object-top"
        />
    );
}

interface ListResponse {
    readonly automations: AutomationListItem[];
    readonly invalid: { id: string; error: string }[];
    readonly recordings: {
        recordingId: string;
        automationId: string;
        purpose: "record" | "edit" | "renew" | "import";
    }[];
}

/** How the list names an open session. */
const OPEN_SESSION_LABELS = {
    record: "Recording",
    edit: "Editing",
    renew: "Renewing the access of",
    import: "Importing",
} as const;

/**
 * Automations that need the user first (expired access, then failed
 * runs), each group in the server's order.
 *
 * @param automations List items.
 * @returns Sorted copy.
 */
function sortByAttention(automations: readonly AutomationListItem[]): AutomationListItem[] {
    const rank = (item: AutomationListItem): number =>
        item.attention?.kind === "access-expired" ? 0 : item.attention?.kind === "failed" ? 1 : 2;
    return [...automations].sort((a, b) => rank(a) - rank(b));
}

/**
 * What an automation needs from the user, on its tile.
 *
 * @param props.attention Why it needs attention.
 */
function AttentionBadge({ attention }: { readonly attention: Attention }) {
    return attention.kind === "access-expired" ? (
        <span className="flex items-center gap-1.5 self-start rounded-md bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400">
            <KeyRound className="size-3.5" /> Access expired — renew it
        </span>
    ) : (
        <span
            className="flex items-center gap-1.5 self-start rounded-md bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive"
            title={attention.reason}
        >
            <TriangleAlert className="size-3.5" /> Last run failed — needs a look
        </span>
    );
}

/**
 * All automations, open recordings, and the entry to record a new one
 * (a dialog over the list, route `new`).
 *
 * @param props.api API base.
 * @param props.go Navigate.
 * @param props.isCreating Whether the "new automation" dialog is open.
 */
export function AutomationList({
    api,
    go,
    isCreating,
}: {
    readonly api: string;
    readonly go: (route: Route) => void;
    readonly isCreating: boolean;
}) {
    const [data, setData] = useState<ListResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [isImporting, setIsImporting] = useState(false);

    useEffect(() => {
        apiFetch<ListResponse>(`${api}/automations`)
            .then(setData)
            .catch((e: Error) => setError(e.message));
    }, [api]);

    return (
        <>
            <PageHeader crumbs={[]}>
                <Button
                    size="sm"
                    variant="outline"
                    className="ml-auto"
                    onClick={() => setIsImporting(true)}
                >
                    <Upload /> Import
                </Button>
                <Button size="sm" onClick={() => go({ view: "new" })}>
                    <Plus /> New automation
                </Button>
            </PageHeader>
            <header>
                <h1 className="flex items-center gap-2 text-xl font-semibold">
                    <Globe className="size-5" /> Browser automations
                </h1>
                <p className="text-sm text-muted-foreground">
                    Recorded once, run by the assistant on request — only on the domains you
                    allowed.
                </p>
            </header>
            {error && <p className="text-sm text-destructive">{error}</p>}
            {data?.recordings.map((r) => (
                <Panel key={r.recordingId}>
                    <div className="flex items-center justify-between gap-3">
                        <span className="flex items-center gap-2 text-sm">
                            <Radio className="size-4 text-destructive" />{" "}
                            {OPEN_SESSION_LABELS[r.purpose]} <strong>{r.automationId}</strong> is
                            open
                        </span>
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={() => go({ view: "record", recordingId: r.recordingId })}
                        >
                            Continue
                        </Button>
                    </div>
                </Panel>
            ))}
            {data && data.automations.length === 0 && data.recordings.length === 0 && (
                <Panel>
                    <p className="text-sm text-muted-foreground">
                        No automations yet. Start one: enter a start page, then tell the browser
                        step by step what to do — it records everything and repairs itself later
                        when the site changes.
                    </p>
                </Panel>
            )}
            <div className="grid gap-3 md:grid-cols-2">
                {data &&
                    sortByAttention(data.automations).map((a) => (
                        <button
                            key={a.id}
                            type="button"
                            onClick={() => go({ view: "detail", id: a.id })}
                            className={cn(
                                "flex min-h-32 overflow-hidden rounded-xl border bg-card text-left transition hover:border-foreground/30",
                                a.attention?.kind === "access-expired" && "border-amber-500/60",
                                a.attention?.kind === "failed" && "border-destructive/50",
                            )}
                        >
                            <AutomationThumbnail src={a.thumbnail} />
                            <div className="flex min-w-0 flex-1 flex-col gap-2 p-4">
                                <span className="font-mono text-sm font-semibold">{a.id}</span>
                                {a.attention && <AttentionBadge attention={a.attention} />}
                                <p className="line-clamp-2 text-sm text-muted-foreground">
                                    {a.description || "No description"}
                                </p>
                                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                    <span>
                                        {a.stepCount} steps · v{a.version}
                                    </span>
                                    {a.changeReason === "healed" && (
                                        <Badge tone="warn">self-healed</Badge>
                                    )}
                                    {a.lastRun && (
                                        <>
                                            <StatusBadge status={a.lastRun.status} />
                                            <span>{formatTime(a.lastRun.createdAt)}</span>
                                        </>
                                    )}
                                </div>
                            </div>
                        </button>
                    ))}
            </div>
            {data?.invalid.map((entry) => (
                <p key={entry.id} className="text-sm text-destructive">
                    {entry.id}: {entry.error}
                </p>
            ))}
            {isImporting && (
                <ImportAutomationDialog
                    api={api}
                    go={go}
                    takenIds={[
                        ...(data?.automations.map((a) => a.id) ?? []),
                        ...(data?.invalid.map((a) => a.id) ?? []),
                    ]}
                    onClose={() => setIsImporting(false)}
                />
            )}
            {isCreating && (
                <NewAutomationDialog api={api} go={go} onClose={() => go({ view: "list" })} />
            )}
        </>
    );
}
