import { Download, Image } from "lucide-react";
import { DataTable } from "@/components/bits";
import { Markdown } from "@/components/markdown";
import type { RunDto } from "@/host/web/Protocol";
import { formatBytes, formatTime } from "@/lib/api";

/**
 * What a run produced: who started it, the request, the summary as
 * markdown, error, failed step, control check, data, files and the
 * failure screenshot.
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
            {run.failedStep && (
                <p className="text-sm">
                    Failed at step <code>{run.failedStep.stepId}</code> “{run.failedStep.intent}”:{" "}
                    {run.failedStep.reason}
                </p>
            )}
            {run.check && (
                <p className="text-sm">
                    Control check: {run.check.achieved ? "confirmed" : "not confirmed"} —{" "}
                    {run.check.evidence}
                </p>
            )}
            {run.data && Object.keys(run.data).length > 0 && <DataTable data={run.data} />}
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
