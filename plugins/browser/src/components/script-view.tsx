import { highlightScript, type ScriptTokenKind } from "@/lib/script-highlight";
import { cn } from "@/lib/utils";

/** Text color per token kind; plain text keeps the frame's color. */
const TOKEN_CLASSES: Record<ScriptTokenKind, string | undefined> = {
    plain: undefined,
    keyword: "text-violet-700 dark:text-violet-300",
    literal: "text-orange-700 dark:text-orange-300",
    string: "text-emerald-700 dark:text-emerald-300",
    number: "text-orange-700 dark:text-orange-300",
    comment: "italic text-muted-foreground",
    call: "text-sky-700 dark:text-sky-300",
    property: "text-slate-700 dark:text-slate-300",
};

/**
 * An automation's script, read-only, with line numbers and syntax colors. A marked line (the
 * one a run failed at) is highlighted.
 *
 * @param props.script Script text.
 * @param props.markedLine 1-based line to highlight.
 * @param props.className Extra classes of the frame.
 */
export function ScriptView({
    script,
    markedLine,
    className,
}: {
    readonly script: string;
    readonly markedLine?: number;
    readonly className?: string;
}) {
    if (script.trim().length === 0) {
        return <p className="text-sm text-muted-foreground">No script yet.</p>;
    }
    const lines = highlightScript(script);
    const width = String(lines.length).length;
    return (
        <pre
            className={cn(
                "overflow-x-auto rounded-md border bg-muted/40 py-2 font-mono text-xs leading-5",
                className,
            )}
        >
            {lines.map((line, index) => {
                const number = index + 1;
                return (
                    <div
                        // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                        key={index}
                        className={cn(
                            "flex px-3",
                            number === markedLine && "bg-destructive/15 text-destructive",
                        )}
                    >
                        <span
                            className="mr-3 shrink-0 select-none text-right text-muted-foreground"
                            style={{ width: `${width}ch` }}
                        >
                            {number}
                        </span>
                        <span className="whitespace-pre">
                            {line.map((token, tokenIndex) => (
                                <span
                                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional
                                    key={tokenIndex}
                                    className={TOKEN_CLASSES[token.kind]}
                                >
                                    {token.text}
                                </span>
                            ))}
                        </span>
                    </div>
                );
            })}
        </pre>
    );
}
