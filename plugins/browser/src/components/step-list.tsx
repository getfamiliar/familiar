import {
    ArrowDown,
    Asterisk,
    Clock,
    Download,
    FileSearch,
    Flag,
    Hand,
    IterationCw,
    KeyRound,
    Link2,
    type LucideIcon,
    MessageSquareWarning,
    MousePointerClick,
    Repeat,
    ScanSearch,
    Split,
    Stamp,
    Wrench,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge, Dialog } from "@/components/bits";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type {
    Action,
    ExpectedOutcome,
    FindMethod,
    Step,
    WaitCondition,
} from "@/host/store/Automation";
import { cn } from "@/lib/utils";

/** Per-step checkboxes the user sets. */
export type StepFlags = Record<string, { approval: boolean; optional: boolean }>;

/** Earthy icon colors per kind of step (light and dark). */
const TONES = {
    loop: "bg-[#ecdcae] text-[#7a5a0f] dark:bg-[#7a5a0f]/35 dark:text-[#e3c77a]",
    action: "bg-[#d3dee7] text-[#2f5573] dark:bg-[#2f5573]/40 dark:text-[#a9c4da]",
    data: "bg-[#f0d4c0] text-[#9a4a1f] dark:bg-[#9a4a1f]/35 dark:text-[#e8b08c]",
    paths: "bg-[#d8e0cc] text-[#4f6340] dark:bg-[#4f6340]/40 dark:text-[#bccba8]",
    user: "bg-[#ecd3cf] text-[#8a3b34] dark:bg-[#8a3b34]/35 dark:text-[#e3aaa3]",
    neutral: "bg-[#e4dfd6] text-[#5e564b] dark:bg-[#5e564b]/40 dark:text-[#cfc6b8]",
} as const;

/** Card backgrounds: the icon colors of {@link TONES}, softly dimmed. */
const CARD_TONES: Record<keyof typeof TONES, string> = {
    loop: "bg-[#ecdcae]/35 dark:bg-[#7a5a0f]/15",
    action: "bg-[#d3dee7]/40 dark:bg-[#2f5573]/18",
    data: "bg-[#f0d4c0]/35 dark:bg-[#9a4a1f]/15",
    paths: "bg-[#d8e0cc]/40 dark:bg-[#4f6340]/18",
    user: "bg-[#ecd3cf]/35 dark:bg-[#8a3b34]/15",
    neutral: "bg-[#e4dfd6]/40 dark:bg-[#5e564b]/18",
};

/**
 * Hover frame of a step card: the border lights up blue, thickened by an
 * outline over it. Only the innermost hovered card lights up, not the loop
 * or branch around it (`step-card` marks the cards).
 */
const CARD_HOVER =
    "step-card outline-0 outline-blue-500 -outline-offset-1 transition-[border-color,outline-color] [&:hover:not(:has(.step-card:hover))]:border-blue-500 [&:hover:not(:has(.step-card:hover))]:outline-2";

/** What a find step does with the element, in words. */
const FIND_METHOD_LABELS: Record<FindMethod, string> = {
    click: "clicks it",
    fill: "types",
    selectOptionFromDropdown: "chooses",
    press: "presses",
};

/** Icon, name and color of each step type. */
const STEP_KINDS: Record<
    Step["type"],
    { readonly icon: LucideIcon; readonly label: string; readonly tone: keyof typeof TONES }
> = {
    goto: { icon: Link2, label: "Open page", tone: "action" },
    act: { icon: MousePointerClick, label: "Action", tone: "action" },
    download: { icon: Download, label: "Download", tone: "data" },
    extract: { icon: FileSearch, label: "Read data", tone: "data" },
    forEach: { icon: Repeat, label: "For each entry", tone: "loop" },
    wait: { icon: Clock, label: "Wait", tone: "neutral" },
    userCode: { icon: KeyRound, label: "Ask for a code", tone: "user" },
    branch: { icon: Split, label: "Paths", tone: "paths" },
    intervention: { icon: Hand, label: "Your turn", tone: "user" },
    repeat: { icon: IterationCw, label: "Repeat until", tone: "loop" },
    dialog: { icon: MessageSquareWarning, label: "Answer dialog", tone: "action" },
    find: { icon: ScanSearch, label: "Find & act", tone: "action" },
};

/** Props shared by the flow and its cards. */
interface FlowProps {
    readonly flags?: StepFlags;
    readonly onOpen: (stepId: string) => void;
}

/**
 * The recorded steps as a top-down flow: one card per step with its
 * colored type icon, the intent and the optional / ask-me labels, arrows
 * between the cards. Loops hold their steps, branches their paths side by
 * side. A click on a step opens its details (actions, checks, conditions)
 * with the "ask me" / "optional" checkboxes.
 *
 * @param props.steps Steps.
 * @param props.startUrl Start page, shown as a fixed first entry.
 * @param props.flags Editable flags (omit for read-only).
 * @param props.onFlags Change handler.
 */
export function StepList({
    steps,
    startUrl,
    flags,
    onFlags,
}: {
    readonly steps: readonly Step[];
    /** Opened by every run before the first step; not a step itself. */
    readonly startUrl?: string;
    readonly flags?: StepFlags;
    readonly onFlags?: (flags: StepFlags) => void;
}) {
    const [openStepId, setOpenStepId] = useState<string | null>(null);
    if (steps.length === 0 && startUrl === undefined) {
        return <p className="text-sm text-muted-foreground">No steps yet.</p>;
    }
    const openStep = openStepId === null ? undefined : findStep(steps, openStepId);
    return (
        <TooltipProvider delayDuration={200}>
            <StepFlow
                steps={steps}
                {...(startUrl === undefined ? {} : { startUrl })}
                {...(flags === undefined ? {} : { flags })}
                onOpen={setOpenStepId}
            />
            {openStep && (
                <StepDialog
                    step={openStep}
                    flag={flagOf(openStep, flags)}
                    {...(onFlags === undefined
                        ? {}
                        : {
                              onFlag: (flag: StepFlags[string]) =>
                                  onFlags({ ...(flags ?? {}), [openStep.id]: flag }),
                          })}
                    onClose={() => setOpenStepId(null)}
                />
            )}
        </TooltipProvider>
    );
}

/**
 * Steps from top to bottom, an arrow between two cards (centered under
 * the icons).
 *
 * @param props.steps Steps.
 * @param props.startUrl Start page card before the first step.
 */
function StepFlow({
    steps,
    startUrl,
    ...props
}: FlowProps & { readonly steps: readonly Step[]; readonly startUrl?: string }) {
    const cards: { readonly key: string; readonly card: ReactNode }[] = [
        ...(startUrl === undefined ? [] : [{ key: "start", card: <StartCard url={startUrl} /> }]),
        ...steps.map((step) => ({ key: step.id, card: <StepCard step={step} {...props} /> })),
    ];
    return (
        <ol className="flex flex-col">
            {cards.map(({ key, card }, index) => (
                <li key={key}>
                    {index > 0 && <FlowArrow />}
                    {card}
                </li>
            ))}
        </ol>
    );
}

/** Arrow between two cards, under the icon column (border 1px + padding 12px). */
function FlowArrow() {
    return (
        <div
            aria-hidden
            className="ml-[13px] flex w-7 justify-center py-1 text-muted-foreground/60"
        >
            <ArrowDown className="size-4" />
        </div>
    );
}

/**
 * Colored type icon with its name as tooltip.
 *
 * @param props.type Step type, or "start" for the start page.
 */
function StepIcon({ type }: { readonly type: Step["type"] | "start" }) {
    const kind =
        type === "start"
            ? { icon: Flag, label: "Start page — opened on every run", tone: "neutral" as const }
            : STEP_KINDS[type];
    const Icon = kind.icon;
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span
                    role="img"
                    aria-label={kind.label}
                    className={cn(
                        "flex size-7 shrink-0 items-center justify-center rounded-md",
                        TONES[kind.tone],
                    )}
                >
                    <Icon className="size-4" />
                </span>
            </TooltipTrigger>
            <TooltipContent side="top">{kind.label}</TooltipContent>
        </Tooltip>
    );
}

/** The start page, the fixed first entry. */
function StartCard({ url }: { readonly url: string }) {
    return (
        <div className={cn("rounded-lg border border-dashed p-3", CARD_TONES.neutral)}>
            <div className="flex items-center gap-3">
                <StepIcon type="start" />
                <div className="min-w-0 flex-1">
                    <span className="font-medium">Start page</span>
                    <p className="truncate font-mono text-xs text-muted-foreground">{url}</p>
                </div>
            </div>
        </div>
    );
}

/**
 * One step: icon, intent and labels (click → details); a loop's steps or
 * a branch's paths inside.
 *
 * @param props.step Step.
 */
function StepCard({ step, ...props }: FlowProps & { readonly step: Step }) {
    const { flags, onOpen } = props;
    const flag = flagOf(step, flags);
    return (
        <div
            className={cn(
                "rounded-lg border p-3",
                CARD_TONES[STEP_KINDS[step.type].tone],
                CARD_HOVER,
            )}
        >
            <div className="flex items-center gap-3">
                <StepIcon type={step.type} />
                <button
                    type="button"
                    className="-my-1 flex min-w-0 flex-1 flex-wrap items-center gap-2 rounded-md py-1 text-left hover:text-primary"
                    title="Show the details"
                    onClick={() => onOpen(step.id)}
                >
                    <span className="font-medium">{step.intent}</span>
                    {flag.optional && (
                        <Badge>
                            <Asterisk className="size-3" /> Optional
                        </Badge>
                    )}
                    {flag.approval && (
                        <Badge tone="info">
                            <Stamp className="size-3" /> Ask me
                        </Badge>
                    )}
                    {step.healedAt && (
                        <Badge tone="warn">
                            <Wrench className="size-3" /> healed{" "}
                            {new Date(step.healedAt).toLocaleDateString()}
                        </Badge>
                    )}
                </button>
            </div>
            {step.forEach && (
                <div className="mt-3 rounded-md border border-dashed bg-muted/30 p-3">
                    {step.forEach.steps.length === 0 ? (
                        <p className="text-xs text-muted-foreground">No steps yet.</p>
                    ) : (
                        <StepFlow steps={step.forEach.steps} {...props} />
                    )}
                </div>
            )}
            {step.paths && <BranchPaths step={step} {...props} />}
        </div>
    );
}

/**
 * A branch's paths side by side (two per row), each headed by the state
 * it starts from; below them the state every path ends in.
 *
 * @param props.step Branch step.
 */
function BranchPaths({ step, ...props }: FlowProps & { readonly step: Step }) {
    const expected = step.expected ? describeExpected(step.expected) : "";
    return (
        <>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
                {(step.paths ?? []).map((path) => (
                    <div
                        key={path.id}
                        className="flex min-w-0 flex-col gap-2 rounded-md border border-dashed bg-muted/30 p-3"
                    >
                        <div>
                            <h4 className="text-sm font-semibold">
                                {path.when ? `When ${describeState(path.when)}` : "Otherwise"}
                            </h4>
                            {path.intent && (
                                <p className="text-xs text-muted-foreground">{path.intent}</p>
                            )}
                        </div>
                        {path.steps.length === 0 ? (
                            <p className="text-xs text-muted-foreground">Nothing to do.</p>
                        ) : (
                            <StepFlow steps={path.steps} {...props} />
                        )}
                    </div>
                ))}
            </div>
            {expected && (
                <p className="mt-3 border-t pt-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">Every path ends with: </span>
                    {expected}
                </p>
            )}
        </>
    );
}

/**
 * A step's details as tables (what it does, its checks and conditions,
 * its recorded actions) with the user's checkboxes.
 *
 * @param props.step Step.
 * @param props.flag Its current flags.
 * @param props.onFlag Change handler (omit for read-only).
 * @param props.onClose Close handler.
 */
function StepDialog({
    step,
    flag,
    onFlag,
    onClose,
}: {
    readonly step: Step;
    readonly flag: StepFlags[string];
    readonly onFlag?: (flag: StepFlags[string]) => void;
    readonly onClose: () => void;
}) {
    const rows = detailRows(step);
    const actions = step.actions ?? [];
    const hasFlags = onFlag !== undefined && step.type !== "forEach" && step.type !== "branch";
    return (
        <Dialog
            title={
                <span className="flex items-center gap-3">
                    <StepIcon type={step.type} />
                    {step.intent}
                </span>
            }
            onClose={onClose}
            className="max-w-3xl"
        >
            {rows.length > 0 && (
                <table className="w-full text-left text-sm">
                    <tbody>
                        {rows.map(([label, value]) => (
                            <tr key={label} className="border-t first:border-t-0">
                                <th className="w-40 py-1.5 pr-3 align-top font-medium text-muted-foreground">
                                    {label}
                                </th>
                                <td className="py-1.5 align-top break-words">{value}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {actions.length > 0 && <ActionTable actions={actions} />}
            {hasFlags && (
                <div className="flex flex-col gap-2 border-t pt-3 text-sm">
                    <label className="flex items-center gap-2">
                        <input
                            type="checkbox"
                            checked={flag.approval}
                            onChange={(e) => onFlag({ ...flag, approval: e.target.checked })}
                        />
                        <Stamp className="size-3.5 text-muted-foreground" />
                        Ask me before this step
                    </label>
                    <label className="flex items-center gap-2">
                        <input
                            type="checkbox"
                            checked={flag.optional}
                            onChange={(e) => onFlag({ ...flag, optional: e.target.checked })}
                        />
                        <Asterisk className="size-3.5 text-muted-foreground" />
                        Optional (skip if not possible)
                    </label>
                    <p className="text-xs text-muted-foreground">
                        Changes are kept with Save in the page header.
                    </p>
                </div>
            )}
        </Dialog>
    );
}

/** The recorded actions of a step, one row each. */
function ActionTable({ actions }: { readonly actions: readonly Action[] }) {
    return (
        <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-left text-xs">
                <thead className="bg-muted/50">
                    <tr>
                        <th className="px-2 py-1 font-medium">Does</th>
                        <th className="px-2 py-1 font-medium">On</th>
                        <th className="px-2 py-1 font-medium">With</th>
                        <th className="px-2 py-1 font-medium">Element</th>
                    </tr>
                </thead>
                <tbody>
                    {actions.map((action, index) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: recorded actions have no identity
                        <tr key={index} className="border-t">
                            <td className="px-2 py-1 align-top">{action.method ?? "act"}</td>
                            <td className="px-2 py-1 align-top">{action.description}</td>
                            <td className="px-2 py-1 align-top font-mono">
                                {(action.arguments ?? []).join(", ")}
                            </td>
                            <td className="px-2 py-1 align-top font-mono break-all">
                                {action.css ?? action.selector}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/**
 * Label / value rows describing a step (without its actions).
 *
 * @param step Step.
 * @returns Rows.
 */
function detailRows(step: Step): [string, ReactNode][] {
    const rows: [string, ReactNode][] = [];
    const mono = (text: string) => <span className="font-mono text-xs break-all">{text}</span>;
    if (step.url) {
        rows.push(["URL", mono(step.url)]);
    }
    if (step.extract) {
        rows.push(["Reads", step.extract.instruction]);
        const fields = schemaFields(step.extract.schema);
        if (fields.length > 0) {
            rows.push(["Fields", fields.join(", ")]);
        }
        rows.push(["Stored as", mono(step.extract.key)]);
        if (step.extract.screenshot) {
            rows.push(["Reads from", "a screenshot of the page (vision model)"]);
        }
    }
    if (step.forEach) {
        rows.push(["Goes through", `${step.forEach.source}, each entry as %${step.forEach.as}%`]);
        rows.push([
            "List rows",
            step.forEach.row
                ? mono(step.forEach.row)
                : "not known — a model finds each entry's element",
        ]);
        if (step.forEach.refresh) {
            rows.push(["List", "shrinks as entries are done; read again after each"]);
        }
    }
    if (step.find) {
        rows.push(["Searches", step.find.query]);
        rows.push([
            "Then",
            `${FIND_METHOD_LABELS[step.find.method]}${step.find.arguments?.[0] === undefined ? "" : ` "${step.find.arguments[0]}"`}`,
        ]);
        if (step.find.inRow) {
            rows.push(["In the entry's row", mono(step.find.inRow)]);
        }
    }
    if (step.waitMs) {
        rows.push(["Waits", `${step.waitMs} ms`]);
    }
    if (step.codeVariable) {
        rows.push(["Asks you for", `a one-time code → %${step.codeVariable}%`]);
    }
    if (step.dialog) {
        rows.push([
            "Answers",
            `${step.dialog.accept ? "OK" : "Cancel"}${step.dialog.promptText === undefined ? "" : ` with "${step.dialog.promptText}"`}`,
        ]);
    }
    if (step.notice) {
        rows.push(["Tells you", step.notice]);
    }
    if (step.repeat) {
        rows.push([
            "Repeats",
            `“${step.repeat.instruction}”, at most ${step.repeat.maxRepeats} times (not at all when the target already shows)`,
        ]);
    }
    if (step.until && Object.keys(step.until).length > 0) {
        rows.push([step.repeat ? "Until" : "Goes on once", describeState(step.until)]);
    }
    if (step.paths) {
        rows.push(["Paths", `${step.paths.length} — the first whose state shows is taken`]);
    }
    if (step.onlyIf && Object.keys(step.onlyIf).length > 0) {
        rows.push(["Only if", `${describeState(step.onlyIf)} — skipped otherwise`]);
    }
    const expected = step.expected ? describeExpected(step.expected) : "";
    if (expected) {
        rows.push([step.paths ? "Every path ends with" : "Expected after it", expected]);
    }
    if (step.healedAt) {
        rows.push(["Healed", new Date(step.healedAt).toLocaleString()]);
    }
    return rows;
}

/**
 * Field names of an extract schema (the entries' fields for a list).
 *
 * @param schema JSON Schema.
 * @returns Field names.
 */
function schemaFields(schema: Record<string, unknown>): string[] {
    const properties = (node: unknown): Record<string, unknown> | undefined => {
        const record = node as Record<string, unknown> | null;
        const value = record?.properties;
        return value !== null && typeof value === "object"
            ? (value as Record<string, unknown>)
            : undefined;
    };
    const top = properties(schema) ?? {};
    const lists = Object.values(top).filter(
        (value) => (value as Record<string, unknown> | null)?.type === "array",
    );
    const entry =
        lists.length === 1 ? properties((lists[0] as { items?: unknown }).items) : undefined;
    return Object.keys(entry ?? top);
}

/**
 * An expected outcome in words.
 *
 * @param expected Expected outcome.
 * @returns Text, empty when nothing is checked.
 */
function describeExpected(expected: ExpectedOutcome): string {
    return [
        expected.urlMatches && `the URL matches ${expected.urlMatches}`,
        expected.visibleText && `shows "${expected.visibleText}"`,
        expected.absentText && `no longer shows "${expected.absentText}"`,
        expected.downloads && `${expected.downloads} download(s)`,
        expected.dialogText && `a dialog asks "${expected.dialogText}"`,
    ]
        .filter(Boolean)
        .join(", ");
}

/**
 * A page state in words.
 *
 * @param state Condition (`urlChanges` only for interventions).
 * @returns Text.
 */
function describeState(state: WaitCondition): string {
    return [
        state.urlMatches && `the URL matches ${state.urlMatches}`,
        state.visibleText && `"${state.visibleText}" is shown`,
        state.absentText && `"${state.absentText}" is gone`,
        state.urlChanges && "the URL changes",
    ]
        .filter(Boolean)
        .join(" and ");
}

/**
 * The flags of a step: the user's edits, else the stored values.
 *
 * @param step Step.
 * @param flags Edited flags.
 * @returns Flags.
 */
function flagOf(step: Step, flags: StepFlags | undefined): StepFlags[string] {
    return (
        flags?.[step.id] ?? { approval: step.approval === true, optional: step.optional === true }
    );
}

/**
 * A step by id, loop bodies and paths included.
 *
 * @param steps Steps.
 * @param stepId Id.
 * @returns The step, or undefined.
 */
function findStep(steps: readonly Step[], stepId: string): Step | undefined {
    for (const step of steps) {
        if (step.id === stepId) {
            return step;
        }
        // Not the host's childStepLists: that module would pull zod into the page bundle.
        for (const nested of [
            step.forEach?.steps ?? [],
            ...(step.paths ?? []).map((path) => path.steps),
        ]) {
            const found = findStep(nested, stepId);
            if (found !== undefined) {
                return found;
            }
        }
    }
    return undefined;
}
