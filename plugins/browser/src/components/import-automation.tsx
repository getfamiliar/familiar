import { Upload } from "lucide-react";
import { useState } from "react";
import { Dialog, Field } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ExportedAutomation } from "@/host/store/AutomationExport";
import type { AutomationImportDto } from "@/host/web/Protocol";
import { apiFetch } from "@/lib/api";
import type { Route } from "@/lib/route";

/** `format` of an exported automation (`EXPORT_FORMAT`; not imported to keep zod out of the page). */
const EXPORT_FORMAT = "familiar-browser-automation";

/**
 * A free id for the import: the exported one, else with `-2`, `-3`, … appended.
 *
 * @param suggested The id from the file.
 * @param takenIds Ids of the automations here.
 * @returns A free id.
 */
function freeId(suggested: string, takenIds: readonly string[]): string {
    if (!takenIds.includes(suggested)) {
        return suggested;
    }
    let counter = 2;
    while (takenIds.includes(`${suggested}-${counter}`)) {
        counter += 1;
    }
    return `${suggested}-${counter}`;
}

/**
 * Dialog to import an exported automation: pick the file, choose the id,
 * then set it up by chat (secrets, login by hand, test run) — it is stored
 * only when saved there.
 *
 * @param props.api API base.
 * @param props.go Navigate (to the setup chat once started).
 * @param props.takenIds Ids of the automations here.
 * @param props.onClose Close without importing.
 */
export function ImportAutomationDialog({
    api,
    go,
    takenIds,
    onClose,
}: {
    readonly api: string;
    readonly go: (route: Route) => void;
    readonly takenIds: readonly string[];
    readonly onClose: () => void;
}) {
    const [exported, setExported] = useState<ExportedAutomation | null>(null);
    const [id, setId] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const idValid = /^[a-z0-9_-]+$/.test(id);
    const isIdTaken = takenIds.includes(id);

    /**
     * Read the picked file; the server checks it fully on import.
     *
     * @param file The picked file.
     */
    const readFile = async (file: File) => {
        setError(null);
        setExported(null);
        try {
            const json = JSON.parse(await file.text()) as Partial<ExportedAutomation> | null;
            if (json?.format !== EXPORT_FORMAT || typeof json.suggestedId !== "string") {
                setError(
                    "This is not an exported browser automation (use the Export button on an automation's page).",
                );
                return;
            }
            setExported(json as ExportedAutomation);
            setId(freeId(json.suggestedId, takenIds));
        } catch (e) {
            setError(`The file is not valid JSON: ${(e as Error).message}`);
        }
    };

    const start = async () => {
        if (!exported) {
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const body: AutomationImportDto = { automationId: id, automation: exported };
            const { recordingId } = await apiFetch<{ recordingId: string }>(`${api}/imports`, {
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
        <Dialog title="Import automation" onClose={onClose}>
            <form
                className="flex flex-col gap-4"
                onSubmit={(e) => {
                    e.preventDefault();
                    void start();
                }}
            >
                <Field
                    label="File"
                    hint="An automation exported with the Export button (…automation.json)."
                >
                    <Input
                        type="file"
                        accept=".json,application/json"
                        onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) {
                                void readFile(file);
                            }
                        }}
                    />
                </Field>
                {exported && (
                    <>
                        <div className="flex flex-col gap-1 rounded-md bg-muted px-3 py-2 text-sm">
                            <p>{exported.description}</p>
                            <p className="text-muted-foreground">
                                Starts at <span className="break-all">{exported.startUrl}</span> ·{" "}
                                {exported.steps.length} top-level step
                                {exported.steps.length === 1 ? "" : "s"}
                            </p>
                            <p className="text-muted-foreground">
                                Allowed domains: {exported.domains.join(", ") || "none"}
                            </p>
                            {exported.secrets.length > 0 && (
                                <p className="text-muted-foreground">
                                    Secrets to enter:{" "}
                                    {exported.secrets.map((s) => `%${s.variable}%`).join(", ")}
                                </p>
                            )}
                        </div>
                        <Field
                            label="Id"
                            hint="Lower-case letters, digits, _ and -. The assistant calls the automation by this id."
                        >
                            <Input
                                value={id}
                                onChange={(e) => setId(e.target.value.toLowerCase())}
                            />
                        </Field>
                        {isIdTaken && (
                            <p className="text-sm text-destructive">
                                An automation "{id}" already exists here.
                            </p>
                        )}
                        <p className="text-xs text-muted-foreground">
                            Next, the assistant sets it up with you in the browser: it asks for the
                            secrets, you log in by hand where needed, then it does a test run.
                            Nothing is stored until you save.
                        </p>
                    </>
                )}
                {error && <p className="text-sm text-destructive">{error}</p>}
                <div className="flex items-center justify-between gap-2">
                    <Button type="button" variant="ghost" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={busy || !exported || !idValid || isIdTaken}>
                        <Upload /> Import &amp; set up
                    </Button>
                </div>
            </form>
        </Dialog>
    );
}
