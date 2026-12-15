import { z } from "zod";
import {
    AUTOMATION_ID_PATTERN,
    type Automation,
    AutomationParameterSchema,
    AutomationSchema,
    AutomationSecretSchema,
    isValidDomainPattern,
} from "./Automation.js";
import type { AutomationDraft } from "./AutomationStore.js";

/** Marker of an exported automation file. */
export const EXPORT_FORMAT = "familiar-browser-automation";

/** Version of the export format this code writes and reads. */
export const EXPORT_FORMAT_VERSION = 2;

/** Exports before this version hold steps instead of a script and cannot be read. */
const FIRST_SCRIPT_FORMAT_VERSION = 2;

/** An exported file that cannot be imported (shown to the user as is). */
export class ImportInvalidError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ImportInvalidError";
    }
}

/**
 * An exported automation: the shareable part of `automation.json`. Instance
 * data (version, timestamps, thumbnail, the element cache, parameter
 * examples, secret store names) is left out: the importing installation
 * finds the elements again on its first run. Unknown fields are ignored on load
 * (zod's default `strip`, as in {@link AutomationSchema}), so files of other
 * versions stay readable.
 */
export const ExportedAutomationSchema = AutomationSchema.omit({
    id: true,
    version: true,
    createdAt: true,
    updatedAt: true,
    changeReason: true,
    thumbnail: true,
    parameters: true,
    secrets: true,
    elements: true,
}).extend({
    format: z.literal(EXPORT_FORMAT),
    formatVersion: z.number().int().min(1),
    /** The id the automation had where it was exported. */
    suggestedId: z.string().regex(AUTOMATION_ID_PATTERN),
    parameters: z.array(AutomationParameterSchema.omit({ example: true })),
    secrets: z.array(AutomationSecretSchema.omit({ secret: true })),
});
export type ExportedAutomation = z.infer<typeof ExportedAutomationSchema>;

/**
 * The shareable form of an automation. Mechanical only: the script stays
 * as written.
 *
 * @param automation The stored automation.
 * @returns The export.
 */
export function toExport(automation: Automation): ExportedAutomation {
    return {
        format: EXPORT_FORMAT,
        formatVersion: EXPORT_FORMAT_VERSION,
        suggestedId: automation.id,
        description: automation.description,
        startUrl: automation.startUrl,
        domains: [...automation.domains],
        parameters: automation.parameters.map(({ name, description }) => ({ name, description })),
        secrets: automation.secrets.map(({ variable, kind, description }) => ({
            variable,
            kind,
            ...(description === undefined ? {} : { description }),
        })),
        requiresPrivileged: automation.requiresPrivileged,
        script: automation.script,
    };
}

/**
 * Read an exported file.
 *
 * @param json Parsed JSON of the file.
 * @returns The export.
 * @throws {ImportInvalidError} When it is no export, from a newer format or invalid.
 */
export function parseExport(json: unknown): ExportedAutomation {
    const marker = z.object({ format: z.unknown(), formatVersion: z.unknown() }).safeParse(json);
    if (!marker.success || marker.data.format !== EXPORT_FORMAT) {
        throw new ImportInvalidError(
            "This is not an exported browser automation (use the Export button on an automation's page).",
        );
    }
    const formatVersion = marker.data.formatVersion;
    if (typeof formatVersion === "number" && formatVersion > EXPORT_FORMAT_VERSION) {
        throw new ImportInvalidError(
            `The file was exported in format version ${formatVersion}; this installation reads up to version ${EXPORT_FORMAT_VERSION}. Update Familiar first.`,
        );
    }
    if (typeof formatVersion === "number" && formatVersion < FIRST_SCRIPT_FORMAT_VERSION) {
        throw new ImportInvalidError(
            `The file was exported in format version ${formatVersion}, from before automations became scripts; it cannot be imported. Record the automation anew.`,
        );
    }
    const parsed = ExportedAutomationSchema.safeParse(json);
    if (!parsed.success) {
        throw new ImportInvalidError(
            `The exported automation is invalid: ${z.prettifyError(parsed.error)}`,
        );
    }
    const exported = parsed.data;
    const protocol = new URL(exported.startUrl).protocol;
    if (protocol !== "https:" && protocol !== "http:") {
        throw new ImportInvalidError("The start URL must use http or https.");
    }
    const badDomains = exported.domains.filter((domain) => !isValidDomainPattern(domain));
    if (badDomains.length > 0) {
        throw new ImportInvalidError(`Invalid domain patterns: ${badDomains.join(", ")}`);
    }
    return exported;
}

/**
 * An export as a draft under the id chosen on import: the secret store
 * names point to that id.
 *
 * @param exported The export.
 * @param automationId Id in this installation.
 * @returns The draft (not stored).
 */
export function draftFromExport(
    exported: ExportedAutomation,
    automationId: string,
): AutomationDraft {
    return {
        id: automationId,
        description: exported.description,
        startUrl: exported.startUrl,
        domains: [...exported.domains],
        parameters: exported.parameters.map(({ name, description }) => ({ name, description })),
        secrets: exported.secrets.map((secret) => ({
            ...secret,
            secret: `browser/${automationId}/${secret.variable}`,
        })),
        requiresPrivileged: exported.requiresPrivileged,
        script: exported.script,
        elements: {},
    };
}
