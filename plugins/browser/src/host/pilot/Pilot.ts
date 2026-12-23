import type { HostLanguageModel } from "@getfamiliar/shared";
import { generateText, Output } from "ai";
import type { BrowserPrompts } from "../Prompts.js";
import { type Automation, normalizeParameterValue } from "../store/Automation.js";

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

/** The prompt names a value a parameter does not allow. */
export class InvalidParametersError extends Error {
    constructor(
        readonly problems: readonly string[],
        readonly automationId: string,
    ) {
        super(
            `The prompt for browser automation "${automationId}" gives values the automation cannot use: ${problems.join("; ")}. Call again with a value it allows.`,
        );
        this.name = "InvalidParametersError";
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
 * @param prompts The plugin's prompts.
 * @returns Parameter name → value.
 * @throws {MissingParametersError} When the prompt leaves a parameter open.
 * @throws {InvalidParametersError} When a value does not fit its parameter's type.
 */
export async function bindParameters(
    pilot: HostLanguageModel,
    automation: Automation,
    prompt: string,
    currentTime: string,
    prompts: BrowserPrompts,
): Promise<Record<string, string>> {
    if (automation.parameters.length === 0) {
        return {};
    }
    const properties: Record<string, unknown> = {};
    for (const parameter of automation.parameters) {
        const description = `${parameter.description}${parameter.example ? ` (example: ${parameter.example})` : ""}`;
        properties[parameter.name] =
            parameter.type === "number"
                ? { type: ["number", "null"], description }
                : parameter.type === "choice"
                  ? { enum: [...(parameter.options ?? []), null], description }
                  : { type: ["string", "null"], description };
    }
    const schema = {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
    };
    const result = await generateText({
        model: pilot.model,
        system: prompts.render("bind-parameters", {
            CURRENT_TIME: currentTime,
            SCHEMA: JSON.stringify(schema),
        }),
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
    const bound: Record<string, string> = {};
    const problems: string[] = [];
    for (const parameter of automation.parameters) {
        const normalized = normalizeParameterValue(parameter, String(values[parameter.name]));
        if ("problem" in normalized) {
            problems.push(normalized.problem);
        } else {
            bound[parameter.name] = normalized.value;
        }
    }
    if (problems.length > 0) {
        throw new InvalidParametersError(problems, automation.id);
    }
    return bound;
}
