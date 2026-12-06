import type { ApprovalView } from "@getfamiliar/shared";
import { CheckIcon, ChevronDownIcon, ShieldCheckIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";

/** Route of this page (contributed to the menu by the web-ui plugin's host side). */
export const APPROVALS_ROUTE = "/approvals";

/** How often the list is refreshed, so requests decided elsewhere disappear. */
const REFRESH_MS = 10_000;

/** Characters of a parameter value shown before the table is expanded. */
const PREVIEW_CHARS = 200;

/**
 * Every open approval request (tool calls waiting for the user): summary,
 * tool, origin, created and expiry time, the parameters (expandable to
 * their full values), and Allow / Deny with optional feedback. Requests
 * decided in a chat disappear at the next refresh.
 *
 * @returns The page.
 */
export function ApprovalsPage() {
    const [approvals, setApprovals] = useState<readonly ApprovalView[] | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            const response = await fetch("/api/approvals", {
                headers: { accept: "application/json" },
            });
            if (response.status === 401) {
                window.location.assign("/login");
                return;
            }
            const body = (await response.json()) as { approvals: ApprovalView[] };
            setApprovals(body.approvals);
            setError(null);
        } catch (err) {
            setError(`Could not load the approvals: ${String(err)}`);
        }
    }, []);

    useEffect(() => {
        void load();
        const timer = setInterval(() => void load(), REFRESH_MS);
        return () => clearInterval(timer);
    }, [load]);

    const decide = useCallback(
        async (id: string, decision: "allow" | "deny", feedback: string): Promise<void> => {
            try {
                const response = await fetch(`/api/approvals/${encodeURIComponent(id)}`, {
                    method: "POST",
                    headers: { "content-type": "application/json", accept: "application/json" },
                    body: JSON.stringify({ decision, feedback }),
                });
                const body = (await response.json()) as { message?: string; error?: string };
                setError(response.ok ? null : (body.error ?? body.message ?? "Decision failed"));
            } catch (err) {
                setError(`Decision failed: ${String(err)}`);
            }
            await load();
        },
        [load],
    );

    return (
        <div className="flex flex-1 flex-col gap-4 p-4 pt-0">
            {error !== null && <p className="text-destructive text-sm">{error}</p>}
            {approvals === null ? null : approvals.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-16 text-muted-foreground">
                    <ShieldCheckIcon className="size-8" />
                    <p>No tool call is waiting for your approval.</p>
                </div>
            ) : (
                approvals.map((approval) => (
                    <ApprovalEntry key={approval.id} approval={approval} onDecide={decide} />
                ))
            )}
        </div>
    );
}

/**
 * One open request.
 *
 * @param props.approval The request.
 * @param props.onDecide Records a decision.
 * @returns The card.
 */
function ApprovalEntry({
    approval,
    onDecide,
}: {
    readonly approval: ApprovalView;
    readonly onDecide: (id: string, decision: "allow" | "deny", feedback: string) => Promise<void>;
}) {
    const [feedback, setFeedback] = useState("");
    const [isSending, setIsSending] = useState(false);
    const decide = async (decision: "allow" | "deny") => {
        setIsSending(true);
        try {
            await onDecide(approval.id, decision, decision === "deny" ? feedback : "");
        } finally {
            setIsSending(false);
        }
    };
    const origin =
        approval.originType === "chat"
            ? `chat on ${approval.channel ?? "?"}`
            : `handler for ${approval.originTopic}`;
    return (
        <Card>
            <CardHeader>
                <CardTitle className="font-mono">{approval.tool}</CardTitle>
                <CardDescription>
                    From {origin} · created {new Date(approval.createdAt).toLocaleString()} ·
                    expires {new Date(approval.expiresAt).toLocaleString()} · id {approval.id}
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3 text-sm">
                {approval.summary !== null && <p>{approval.summary}</p>}
                <Collapsible>
                    <ul className="flex flex-col gap-1">
                        {approval.parameters.map((parameter) => (
                            <li key={parameter.name} className="break-words">
                                <span className="font-medium">{parameter.name}:</span>{" "}
                                <span className="text-muted-foreground">
                                    {parameter.value.length > PREVIEW_CHARS
                                        ? `${parameter.value.slice(0, PREVIEW_CHARS)}… (${parameter.value.length} chars)`
                                        : parameter.value}
                                </span>
                            </li>
                        ))}
                    </ul>
                    <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm" className="mt-1 px-0">
                            <ChevronDownIcon />
                            Full values
                        </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                        <table className="w-full table-fixed border-collapse text-xs">
                            <tbody>
                                {approval.parameters.map((parameter) => (
                                    <tr key={parameter.name} className="border-t align-top">
                                        <th className="w-1/4 py-1 pr-2 text-left font-medium">
                                            {parameter.name}
                                        </th>
                                        <td className="py-1 font-mono whitespace-pre-wrap break-words">
                                            {parameter.value}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </CollapsibleContent>
                </Collapsible>
                <div className="flex flex-wrap items-center gap-2">
                    <Input
                        className="min-w-48 flex-1"
                        placeholder="Feedback for a denial (optional)"
                        value={feedback}
                        onChange={(event) => setFeedback(event.target.value)}
                        disabled={isSending}
                    />
                    <Button size="sm" onClick={() => void decide("allow")} disabled={isSending}>
                        <CheckIcon />
                        Allow
                    </Button>
                    <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => void decide("deny")}
                        disabled={isSending}
                    >
                        <XIcon />
                        Deny
                    </Button>
                </div>
            </CardContent>
        </Card>
    );
}
