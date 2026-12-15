import { Download, Image } from "lucide-react";
import { Markdown } from "@/components/markdown";
import type { RunDto } from "@/host/web/Protocol";
import { formatBytes, formatTime } from "@/lib/api";

/**
 * What a run produced: who started it, the request, the summary as
 * markdown, error, the script line it failed at, healed elements, files
 * and the failure screenshot.
 *
 * @param props.api API base.
 * @param props.run Run.
 */
export function RunResultBody({ api, run }: { readonly api: string; readonly run: RunDto }) {
    return (
        <>
            <p className="text-xs text-muted-foreground">
                {run.origin === "agent"
                    ? "Started by the assistant"
                    : run.origin === "renewal"
                      ? "Check after renewing the access"
                      : "Test run"}
                {run.versionUsed ? ` · version ${run.versionUsed}` : ""}
                {run.finishedAt ? ` · finished ${formatTime(run.finishedAt)}` : ""}
            </p>
            {run.prompt && <p className="text-sm text-muted-foreground">“{run.prompt}”</p>}
            {run.summary && <Markdown text={run.summary} />}
            {run.error && run.error !== run.summary && (
                <p className="text-sm whitespace-pre-wrap text-destructive">{run.error}</p>
            )}
            {run.failure && (
                <p className="text-sm">
                    Failed at line {run.failure.line} of the script: {run.failure.reason}
                </p>
            )}
            {run.healedElements && run.healedElements.length > 0 && (
                <p className="text-xs text-muted-foreground">
                    Found anew (the site changed): {run.healedElements.join(", ")}
                </p>
            )}
            {(run.files?.length || run.hasFailureScreenshot) && (
                <div className="flex flex-wrap gap-2">
                    {run.files?.map((f) => (
                        <a
                            key={f.name}
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted"
                            href={`${api}/runs/${run.id}/files/${encodeURIComponent(f.name)}`}
                        >
                            <Download className="size-3" /> {f.name} ({formatBytes(f.bytes)})
                        </a>
                    ))}
                    {run.hasFailureScreenshot && (
                        <a
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted"
                            href={`${api}/runs/${run.id}/failure.png`}
                            target="_blank"
                            rel="noreferrer"
                        >
                            <Image className="size-3" /> screenshot at failure
                        </a>
                    )}
                </div>
            )}
        </>
    );
}
