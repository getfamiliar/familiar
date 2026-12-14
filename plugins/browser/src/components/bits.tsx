import { X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { cn } from "@/lib/utils";

/** Small rounded label. */
export function Badge({
    children,
    tone = "muted",
}: {
    readonly children: ReactNode;
    readonly tone?: "muted" | "good" | "bad" | "warn" | "info";
}) {
    const tones = {
        muted: "bg-muted text-muted-foreground",
        good: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
        bad: "bg-destructive/15 text-destructive",
        warn: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
        info: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
    } as const;
    return (
        <span
            className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium",
                tones[tone],
            )}
        >
            {children}
        </span>
    );
}

/** Bordered section with an optional title row. */
export function Panel({
    title,
    actions,
    children,
    className,
}: {
    readonly title?: ReactNode;
    readonly actions?: ReactNode;
    readonly children: ReactNode;
    readonly className?: string;
}) {
    return (
        <section className={cn("rounded-xl border bg-card p-4 text-card-foreground", className)}>
            {(title || actions) && (
                <div className="mb-3 flex items-center justify-between gap-2">
                    {title && <h2 className="text-sm font-semibold">{title}</h2>}
                    {actions && <div className="flex items-center gap-2">{actions}</div>}
                </div>
            )}
            {children}
        </section>
    );
}

/** Label + control row. */
export function Field({
    label,
    hint,
    children,
}: {
    readonly label: string;
    readonly hint?: string;
    readonly children: ReactNode;
}) {
    return (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children and nested in the label
        <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{label}</span>
            {children}
            {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
        </label>
    );
}

/** Native select styled like the inputs. */
export function Select({
    value,
    onChange,
    options,
}: {
    readonly value: string;
    readonly onChange: (value: string) => void;
    readonly options: readonly { readonly value: string; readonly label: string }[];
}) {
    return (
        <select
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            value={value}
            onChange={(e) => onChange(e.target.value)}
        >
            {options.map((o) => (
                <option key={o.value} value={o.value}>
                    {o.label}
                </option>
            ))}
        </select>
    );
}

/** Run status as a badge. */
export function StatusBadge({ status }: { readonly status: string }) {
    const tone =
        status === "succeeded"
            ? "good"
            : status === "failed"
              ? "bad"
              : status === "running" || status === "queued"
                ? "info"
                : "muted";
    const labels: Record<string, string> = {
        succeeded: "succeeded",
        failed: "failed",
        running: "running",
        queued: "queued",
        superseded: "replaced",
    };
    return <Badge tone={tone}>{labels[status] ?? status}</Badge>;
}

/** Extracted data, readable: tables for lists of flat records, else JSON. */
export function DataTable({ data }: { readonly data: unknown }) {
    const rows = asRecordList(data);
    if (rows) {
        const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        return (
            <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-left text-xs">
                    <thead className="bg-muted/50">
                        <tr>
                            {columns.map((c) => (
                                <th key={c} className="px-2 py-1 font-medium">
                                    {c}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((row, i) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity
                            <tr key={i} className="border-t">
                                {columns.map((c) => (
                                    <td key={c} className="px-2 py-1 align-top">
                                        {formatCell(row[c])}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        );
    }
    return (
        <pre className="max-h-96 overflow-auto rounded-md bg-muted/50 p-2 text-xs">
            {JSON.stringify(data, null, 2)}
        </pre>
    );
}

/** A list of flat records, found directly or as the only array property. */
function asRecordList(data: unknown): Record<string, unknown>[] | null {
    const isFlatRecord = (v: unknown) =>
        v !== null &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        Object.values(v).every((x) => x === null || typeof x !== "object");
    if (Array.isArray(data) && data.length > 0 && data.every(isFlatRecord)) {
        return data as Record<string, unknown>[];
    }
    if (data !== null && typeof data === "object" && !Array.isArray(data)) {
        const values = Object.values(data);
        if (values.length === 1) {
            return asRecordList(values[0]);
        }
    }
    return null;
}

/** Cell text. */
function formatCell(value: unknown): string {
    if (value === null || value === undefined) {
        return "";
    }
    return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * Modal dialog. Rendered in place (no portal: the page's stylesheet is
 * scoped to its container) as a fixed overlay; Escape and a click on the
 * backdrop close it.
 *
 * @param props.title Heading.
 * @param props.onClose Close handler.
 * @param props.children Body.
 * @param props.className Extra classes of the dialog box.
 */
export function Dialog({
    title,
    onClose,
    children,
    className,
}: {
    readonly title: ReactNode;
    readonly onClose: () => void;
    readonly children: ReactNode;
    readonly className?: string;
}) {
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                onClose();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);
    return (
        // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click is a mouse shortcut; Escape and the close button cover the keyboard
        <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                className={cn(
                    "flex max-h-full w-full max-w-2xl flex-col gap-4 overflow-y-auto rounded-xl border bg-card p-5 text-card-foreground shadow-lg",
                    className,
                )}
            >
                <div className="flex items-center justify-between gap-2">
                    <h2 className="text-lg font-semibold">{title}</h2>
                    <button
                        type="button"
                        aria-label="Close"
                        className="rounded-md p-1 text-muted-foreground hover:bg-muted"
                        onClick={onClose}
                    >
                        <X className="size-4" />
                    </button>
                </div>
                {children}
            </div>
        </div>
    );
}

/**
 * Hover hint for a (possibly disabled) control; CSS only, no portal.
 *
 * @param props.hint Text, or null for none.
 * @param props.children The control.
 */
export function HoverHint({
    hint,
    children,
}: {
    readonly hint: string | null;
    readonly children: ReactNode;
}) {
    if (!hint) {
        return <>{children}</>;
    }
    return (
        <span className="group relative inline-flex">
            {children}
            <span
                role="tooltip"
                className="pointer-events-none absolute top-full right-0 z-50 mt-1.5 hidden w-64 rounded-md bg-foreground px-3 py-1.5 text-xs text-background group-hover:block"
            >
                {hint}
            </span>
        </span>
    );
}
