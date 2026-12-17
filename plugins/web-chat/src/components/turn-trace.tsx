import * as React from "react";
import { StatusIcon, type TraceStatus } from "@/components/status-icon";
import {
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceDescription,
    TraceIcon,
    TraceLine,
    TraceTitle,
} from "@/components/ui/trace";
import type { ChatRunDto, ChatStepDto, ChatToolCallDto, ChatTurnDto } from "@/host/ChatProtocol";

/**
 * Progress of one turn, the web counterpart of cli-chat's spinner lines:
 * a summary line naming the root agentrun's topic and model, below it the
 * root run's steps — reasoning as plain text, intermediate text and every
 * tool call with its arguments and result — and one line per subagent
 * (topic, model, state) with its steps. Open while the turn runs;
 * afterwards collapsed into the summary the user can expand.
 *
 * @param props.turn The turn.
 * @returns The trace, or nothing before the first agentrun.
 */
export function TurnTrace({ turn }: { readonly turn: ChatTurnDto }) {
    const isRunning = turn.state === "running";
    const [isOpen, setIsOpen] = React.useState<boolean>();
    const toolCount = turn.steps.reduce((sum, step) => sum + step.tools.length, 0);

    if (turn.runs.length === 0) {
        return isRunning ? (
            <Trace>
                <TraceLine status="running">
                    <TraceIcon>
                        <StatusIcon status="running" />
                    </TraceIcon>
                    <TraceTitle>Waiting for the assistant</TraceTitle>
                </TraceLine>
            </Trace>
        ) : null;
    }

    const rootRun = turn.runs.find((run) => run.parentId === null) ?? turn.runs[0];
    const details = (
        <div className="flex flex-col gap-2">
            {turn.runs.map((run) => (
                <RunTrace
                    key={run.id}
                    run={run}
                    steps={turn.steps.filter((step) => step.agentRunId === run.id)}
                    isRoot={run === rootRun}
                />
            ))}
        </div>
    );
    const summaryStatus: TraceStatus = isRunning
        ? "running"
        : turn.state === "failed"
          ? "error"
          : "done";
    const latestSaid = isRunning ? findLatestSaid(turn.steps) : null;
    const topic = rootRun?.topic ?? "the request";
    const summary = isRunning
        ? (latestSaid ?? `Working on ${topic}`)
        : turn.state === "failed"
          ? `${topic} failed: ${turn.error ?? "unknown error"}`
          : `${topic} done in ${turn.steps.length} ${turn.steps.length === 1 ? "step" : "steps"}${toolCount > 0 ? `, ${toolCount} ${toolCount === 1 ? "tool call" : "tool calls"}` : ""}`;
    const summaryDescription = rootRun === undefined ? "" : runDescription(rootRun, false);

    return (
        <Trace>
            <TraceCollapsible open={isOpen ?? isRunning} onOpenChange={setIsOpen}>
                <TraceCollapsibleTrigger>
                    <TraceLine
                        status={
                            summaryStatus === "done"
                                ? undefined
                                : summaryStatus === "error"
                                  ? "error"
                                  : "running"
                        }
                    >
                        <TraceIcon>
                            <StatusIcon status={summaryStatus} />
                        </TraceIcon>
                        <TraceTitle title={latestSaid ?? undefined}>{summary}</TraceTitle>
                        {summaryDescription !== "" && (
                            <TraceDescription>{summaryDescription}</TraceDescription>
                        )}
                    </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>{details}</TraceCollapsibleContent>
            </TraceCollapsible>
        </Trace>
    );
}

/**
 * The most recent "Said" text of a running turn — what the assistant
 * announced alongside its latest tool calls, from any of the turn's
 * agentruns — flattened to one line for the summary.
 *
 * @param steps The turn's finished steps, oldest first.
 * @returns The text, or `null` when no step has said anything yet.
 */
function findLatestSaid(steps: readonly ChatStepDto[]): string | null {
    for (let index = steps.length - 1; index >= 0; index--) {
        const step = steps[index];
        if (!isSaidStep(step)) {
            continue;
        }
        const text = step.text.replace(/\s+/g, " ").trim();
        if (text.length > 0) {
            return text;
        }
    }
    return null;
}

/**
 * Whether a step shows a "Said" line: intermediate text next to tool
 * calls (text without tools is the answer itself).
 *
 * @param step The step.
 * @returns `true` for a "Said" step.
 */
function isSaidStep(step: ChatStepDto): step is ChatStepDto & { readonly text: string } {
    return step.text !== null && step.tools.length > 0;
}

/**
 * The grey label of an agentrun: model, waiting state and (optionally) error.
 *
 * @param run The agentrun.
 * @param hasError Whether to include the run's error.
 * @returns The label, or "" when there is nothing to show.
 */
function runDescription(run: ChatRunDto, hasError: boolean): string {
    return [
        run.model,
        run.state === "waiting" ? "waiting for a subagent" : null,
        hasError ? run.error : null,
    ]
        .filter((part) => part !== null)
        .join(" · ");
}

/**
 * One agentrun and its steps. The root run's topic and model are in the
 * turn's summary line, so its steps stand without a line of their own.
 *
 * @param props.run The agentrun.
 * @param props.steps Its finished steps.
 * @param props.isRoot Whether it is the turn's root run.
 * @returns The lines.
 */
function RunTrace({
    run,
    steps,
    isRoot,
}: {
    readonly run: ChatRunDto;
    readonly steps: readonly ChatStepDto[];
    readonly isRoot: boolean;
}) {
    const status = runStatus(run);
    if (isRoot) {
        return steps.length === 0 ? null : (
            <div className="flex flex-col gap-1.5">
                {steps.map((step) => (
                    <StepTrace key={`${step.agentRunId}:${step.stepNumber}`} step={step} />
                ))}
            </div>
        );
    }
    return (
        <div className="flex flex-col gap-1.5">
            <TraceLine status={status === "done" ? undefined : status}>
                <TraceIcon>
                    <StatusIcon status={status} />
                </TraceIcon>
                <TraceTitle>
                    {run.parentId === null ? "" : "↳ "}
                    {run.topic}
                </TraceTitle>
                <TraceDescription>{runDescription(run, true)}</TraceDescription>
            </TraceLine>
            {steps.length > 0 && (
                <div className="ml-6 flex flex-col gap-1.5">
                    {steps.map((step) => (
                        <StepTrace key={`${step.agentRunId}:${step.stepNumber}`} step={step} />
                    ))}
                </div>
            )}
        </div>
    );
}

/**
 * One step: reasoning, intermediate text, tool calls.
 *
 * @param props.step The step.
 * @returns The lines.
 */
function StepTrace({ step }: { readonly step: ChatStepDto }) {
    return (
        <>
            {step.reasoning !== null && (
                <p className="text-sm whitespace-pre-wrap break-words text-muted-foreground">
                    {step.reasoning}
                </p>
            )}
            {isSaidStep(step) && <Expandable title="Said" body={step.text} status="done" />}
            {step.tools.map((tool) => (
                <ToolTrace key={tool.id} tool={tool} />
            ))}
        </>
    );
}

/**
 * One tool call with its arguments and result.
 *
 * @param props.tool The call.
 * @returns The line.
 */
function ToolTrace({ tool }: { readonly tool: ChatToolCallDto }) {
    const status: TraceStatus = tool.isError ? "error" : tool.output === null ? "running" : "done";
    const body = [
        `Arguments: ${tool.input}`,
        tool.output === null ? null : `${tool.isError ? "Error" : "Result"}: ${tool.output}`,
    ]
        .filter((line) => line !== null)
        .join("\n\n");
    return <Expandable title={tool.name} description={tool.input} body={body} status={status} />;
}

/**
 * A collapsible trace line.
 *
 * @param props.title Line title.
 * @param props.description Short description next to the title.
 * @param props.body Text shown when expanded.
 * @param props.status Line state.
 * @returns The line.
 */
function Expandable({
    title,
    description,
    body,
    status,
}: {
    readonly title: string;
    readonly description?: string;
    readonly body: string;
    readonly status: TraceStatus;
}) {
    return (
        <TraceCollapsible>
            <TraceCollapsibleTrigger>
                <TraceLine status={status === "done" ? undefined : status}>
                    <TraceIcon>
                        <StatusIcon status={status} />
                    </TraceIcon>
                    <TraceTitle>{title}</TraceTitle>
                    {description !== undefined && (
                        <TraceDescription className="max-w-80 truncate font-mono text-xs">
                            {description}
                        </TraceDescription>
                    )}
                </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent className="font-mono text-xs break-all whitespace-pre-wrap">
                {body}
            </TraceCollapsibleContent>
        </TraceCollapsible>
    );
}

/**
 * Trace status of an agentrun.
 *
 * @param run The agentrun.
 * @returns The status.
 */
function runStatus(run: ChatRunDto): TraceStatus {
    switch (run.state) {
        case "pending":
            return "pending";
        case "running":
        case "waiting":
            return "running";
        case "failed":
            return "error";
        case "done":
            return "done";
    }
}
