import { KeyRoundIcon, SaveIcon, XIcon } from "lucide-react";
import * as React from "react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ChatSecretRequestDto, ChatSecretResultDto } from "@/host/ChatProtocol";

/**
 * Whether `value` matches the request's pattern as a whole (`u` flag),
 * the same check the host runs on submit. A pattern the browser can't
 * compile is left to the host.
 *
 * @param pattern The request's pattern, or null.
 * @param value The typed value.
 * @returns Whether the value may be sent.
 */
function isPatternMatch(pattern: string | null, value: string): boolean {
    if (pattern === null) {
        return true;
    }
    let expression: RegExp;
    try {
        expression = new RegExp(`^(?:${pattern})$`, "u");
    } catch {
        return true;
    }
    return expression.test(value);
}

/**
 * The assistant asks for a secret (`ask_secret`): title, help text and
 * a password field. The value goes straight to the host's secret store —
 * it is never sent as a chat message, the assistant never sees it, and
 * the field is cleared as soon as it was taken.
 *
 * @param props.request The open request.
 * @param props.onSubmit Hands the value to the host.
 * @param props.onCancel Declines the request.
 * @returns The card.
 */
export function SecretRequestCard({
    request,
    onSubmit,
    onCancel,
}: {
    readonly request: ChatSecretRequestDto;
    readonly onSubmit: (value: string) => Promise<ChatSecretResultDto>;
    readonly onCancel: () => Promise<ChatSecretResultDto>;
}) {
    const [value, setValue] = React.useState("");
    const [isSending, setIsSending] = React.useState(false);
    const [problem, setProblem] = React.useState<string | null>(null);
    const isMatch = value.length > 0 && isPatternMatch(request.pattern, value);

    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!isMatch) {
            return;
        }
        setIsSending(true);
        setProblem(null);
        try {
            const result = await onSubmit(value);
            if (result.isAccepted) {
                setValue("");
            } else {
                setProblem(result.message);
            }
        } finally {
            setIsSending(false);
        }
    };

    const cancel = async () => {
        setIsSending(true);
        try {
            const result = await onCancel();
            if (result.isAccepted) {
                setValue("");
            } else {
                setProblem(result.message);
            }
        } finally {
            setIsSending(false);
        }
    };

    return (
        <form
            className="flex flex-col gap-3 rounded-lg border border-sky-500/50 bg-sky-50/50 p-4 text-sm dark:bg-sky-950/20"
            onSubmit={(event) => void submit(event)}
        >
            <div className="flex items-center gap-2 font-medium">
                <KeyRoundIcon className="size-4 text-sky-600" />
                {request.isOneTime ? "Code needed" : "Secret needed"}: {request.title}
            </div>
            {request.description !== null && <Markdown text={request.description} />}
            <p className="text-muted-foreground text-xs">
                {request.isOneTime ? (
                    "Used once and not stored. The assistant never sees the value"
                ) : (
                    <>
                        Stored encrypted as <code className="font-mono">{request.secretName}</code>
                        {request.isOverwrite && " — replaces the existing secret of that name"}. The
                        assistant never sees the value
                    </>
                )}{" "}
                · expires {new Date(request.expiresAt).toLocaleString()}
            </p>
            <div className="flex flex-wrap items-center gap-2">
                <Input
                    className="min-w-48 flex-1 font-mono"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={request.title}
                    aria-label={request.title}
                    value={value}
                    onChange={(event) => {
                        setValue(event.target.value);
                        setProblem(null);
                    }}
                    disabled={isSending}
                />
                <Button size="sm" type="submit" disabled={isSending || !isMatch}>
                    <SaveIcon />
                    Save
                </Button>
                <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    onClick={() => void cancel()}
                    disabled={isSending}
                >
                    <XIcon />
                    Cancel
                </Button>
            </div>
            {value.length > 0 && !isMatch && (
                <p className="text-destructive text-xs">
                    The value does not have the expected format.
                </p>
            )}
            {problem !== null && <p className="text-destructive text-xs">{problem}</p>}
        </form>
    );
}
