import { Circle } from "lucide-react";
import { useState } from "react";
import { Dialog, Field } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RecordingStartDto } from "@/host/web/Protocol";
import { apiFetch } from "@/lib/api";
import type { Route } from "@/lib/route";

/**
 * Dialog to start a recording: id and start page (the models come from
 * `browser.models` in config.yml).
 *
 * @param props.api API base.
 * @param props.go Navigate (to the recording once started).
 * @param props.onClose Close without starting.
 */
export function NewAutomationDialog({
    api,
    go,
    onClose,
}: {
    readonly api: string;
    readonly go: (route: Route) => void;
    readonly onClose: () => void;
}) {
    const [id, setId] = useState("");
    const [startUrl, setStartUrl] = useState("https://");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const idValid = /^[a-z0-9_-]+$/.test(id);

    const start = async () => {
        setBusy(true);
        setError(null);
        try {
            const body: RecordingStartDto = { automationId: id, startUrl };
            const { recordingId } = await apiFetch<{ recordingId: string }>(`${api}/recordings`, {
                method: "POST",
                body,
            });
            go({ view: "record", recordingId });
        } catch (e) {
            setError((e as Error).message);
            setBusy(false);
        }
    };

    return (
        <Dialog title="New automation" onClose={onClose}>
            <form
                className="flex flex-col gap-4"
                onSubmit={(e) => {
                    e.preventDefault();
                    void start();
                }}
            >
                <Field
                    label="Id"
                    hint="Lower-case letters, digits, _ and -. The assistant calls the automation by this id."
                >
                    <Input
                        value={id}
                        onChange={(e) => setId(e.target.value.toLowerCase())}
                        placeholder="utility-invoices"
                        autoFocus
                    />
                </Field>
                <Field
                    label="Start page"
                    hint="Opened directly; the automation starts here. Pick a page as close to the goal as possible — e.g. the login page of the customer portal rather than the homepage."
                >
                    <Input
                        value={startUrl}
                        onChange={(e) => setStartUrl(e.target.value)}
                        type="url"
                    />
                </Field>
                {error && <p className="text-sm text-destructive">{error}</p>}
                <div className="flex items-center justify-between gap-2">
                    <Button type="button" variant="ghost" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={busy || !idValid || startUrl.length < 10}>
                        <Circle className="fill-destructive text-destructive" /> Start recording
                    </Button>
                </div>
            </form>
        </Dialog>
    );
}
