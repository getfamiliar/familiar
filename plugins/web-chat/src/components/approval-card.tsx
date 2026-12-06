import { CheckIcon, ChevronDownIcon, ShieldQuestionIcon, XIcon } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import type { ChatApprovalDto } from "@/host/ChatProtocol";

/** Characters of a parameter value shown before the table is expanded. */
const PREVIEW_CHARS = 200;

/**
 * A tool call waiting for the user's approval: summary, parameters (cut,
 * expandable to full values), origin and deadline, with Allow / Deny and
 * an optional feedback text for a denial. Typing a chat message answers
 * it too (anything but "yes"/"ok" denies with the text as feedback).
 *
 * @param props.approval The open request.
 * @param props.onDecide Records the decision; resolves to whether it was recorded.
 * @returns The card.
 */
export function ApprovalCard({
    approval,
    onDecide,
}: {
    readonly approval: ChatApprovalDto;
    readonly onDecide: (decision: "allow" | "deny", feedback?: string) => Promise<boolean>;
}) {
    const [feedback, setFeedback] = React.useState("");
    const [isSending, setIsSending] = React.useState(false);
    const decide = async (decision: "allow" | "deny") => {
        setIsSending(true);
        try {
            await onDecide(decision, decision === "deny" && feedback.trim() ? feedback : undefined);
        } finally {
            setIsSending(false);
        }
    };
    const origin =
        approval.originType === "chat" ? "this chat" : `handler for ${approval.originTopic}`;
    return (
        <div className="flex flex-col gap-3 rounded-lg border border-amber-500/50 bg-amber-50/50 p-4 text-sm dark:bg-amber-950/20">
            <div className="flex items-center gap-2 font-medium">
                <ShieldQuestionIcon className="size-4 text-amber-600" />
                Approval needed: <code className="font-mono">{approval.tool}</code>
            </div>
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
            <p className="text-muted-foreground text-xs">
                From {origin} · expires {new Date(approval.expiresAt).toLocaleString()} · id{" "}
                {approval.id}
            </p>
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
        </div>
    );
}
