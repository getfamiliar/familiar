import type { HostLanguageModel } from "@getfamiliar/shared";
import { generateText, Output } from "ai";
import type { CompletedDownload } from "../run/Driver.js";
import type { Automation } from "../store/Automation.js";

/** The caller's prompt doesn't determine a required parameter. */
export class MissingParametersError extends Error {
    constructor(
        readonly missing: readonly string[],
        readonly automationId: string,
    ) {
        super(
            `The prompt for browser automation "${automationId}" does not say what to use for: ${missing.join(", ")}. Call again and name these values in the prompt.`,
        );
        this.name = "MissingParametersError";
    }
}

/**
 * Bind the automation's parameters from the caller's free-text prompt.
 * No model call when the automation has no parameters.
 *
 * @param pilot Model.
 * @param automation Automation.
 * @param prompt Caller's prompt.
 * @param currentTime The current-time line (`currentTimeNote`), for relative dates like "last month".
 * @returns Parameter name → value.
 * @throws {MissingParametersError} When the prompt leaves a parameter open.
 */
export async function bindParameters(
    pilot: HostLanguageModel,
    automation: Automation,
    prompt: string,
    currentTime: string,
): Promise<Record<string, string>> {
    if (automation.parameters.length === 0) {
        return {};
    }
    const properties: Record<string, unknown> = {};
    for (const parameter of automation.parameters) {
        properties[parameter.name] = {
            type: ["string", "null"],
            description: `${parameter.description}${parameter.example ? ` (example: ${parameter.example})` : ""}`,
        };
    }
    const schema = {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
    };
    const result = await generateText({
        model: pilot.model,
        system: [
            "You fill in the parameters of a recorded browser automation from a request.",
            `${currentTime} Use the format of each example.`,
            'When the request leaves a parameter open (or there is no request) and its description names a default (e.g. "default: the newest"), use that default.',
            "Use null only when neither the request nor a default in the description determines a parameter. Do not invent values.",
            `Respond with one JSON object matching this schema, nothing else:\n${JSON.stringify(schema)}`,
        ].join("\n"),
        prompt: `Automation: ${automation.description}\n\nRequest: ${prompt || "(no request text)"}`,
        // JSON mode without a schema parameter: providers that only offer
        // json_object (DeepSeek) warn otherwise; the schema is in the prompt.
        output: Output.json(),
        maxRetries: 2,
    });
    const raw = result.output;
    const values: Record<string, unknown> =
        raw !== null && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
    const isGiven = (value: unknown): boolean =>
        (typeof value === "string" && value.trim().length > 0) || typeof value === "number";
    const missing = automation.parameters
        .filter((p) => !isGiven(values[p.name]))
        .map((p) => p.name);
    if (missing.length > 0) {
        throw new MissingParametersError(missing, automation.id);
    }
    return Object.fromEntries(automation.parameters.map((p) => [p.name, String(values[p.name])]));
}

/** Input of {@link summarizeRun}. */
export interface SummaryInput {
    readonly automation: Automation;
    readonly prompt: string;
    readonly extracts: Record<string, unknown>;
    readonly downloads: readonly CompletedDownload[];
    readonly check?: { readonly achieved: boolean; readonly evidence: string };
    /** The current-time line (`currentTimeNote`), for "this month" and the like. */
    readonly currentTime: string;
}

/**
 * The text answer for the calling agent: answers the prompt from the
 * run's data. Data stays authoritative — the result also carries it raw.
 *
 * @param pilot Model.
 * @param input Run results.
 * @returns Markdown text.
 */
export async function summarizeRun(pilot: HostLanguageModel, input: SummaryInput): Promise<string> {
    const result = await generateText({
        model: pilot.model,
        system: [
            "You report the result of a browser automation run to an assistant that asked for it.",
            "Answer the request from the data only. Be concise; use markdown (a table for lists of records).",
            "Never invent data. Mention downloaded files by name. When there is a control check, state clearly whether it confirmed success.",
            input.currentTime,
        ].join("\n"),
        prompt: JSON.stringify(
            {
                automation: {
                    id: input.automation.id,
                    description: input.automation.description,
                },
                request: input.prompt,
                extracted: input.extracts,
                downloads: input.downloads.map((d) => d.suggestedFilename),
                controlCheck: input.check,
            },
            null,
            1,
        ),
        maxRetries: 2,
    });
    return result.text.trim();
}

/** JSON Schema of the control step's answer. */
export const CHECK_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        achieved: {
            type: "boolean",
            description: "Whether the page shows that the goal was reached",
        },
        evidence: { type: "string", description: "What on the page shows it (quote visible text)" },
    },
    required: ["achieved", "evidence"],
    additionalProperties: false,
};

/**
 * Instruction of the control step for action automations.
 *
 * @param check The automation's `result.check` intent.
 * @returns Extract instruction.
 */
export function checkInstruction(check: string): string {
    return `Verify on the current page: ${check}. Report whether this is visibly confirmed, quoting the confirming text.`;
}
