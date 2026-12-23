import { ToolError } from "@getfamiliar/shared";

/**
 * JSON schema type of an id argument. Ids are bigserials we print as plain
 * numbers, so models pass them as a number as often as a string.
 */
export const ID_ARGUMENT_TYPE = ["string", "integer"] as const;

/**
 * Turn a numeric argument into its string form; anything else stays as is.
 *
 * @param value The raw argument.
 * @returns The digits for a safe integer, else the unchanged value.
 */
export function integerToString(value: unknown): unknown {
    return Number.isSafeInteger(value) ? String(value) : value;
}

/**
 * Validate a row id the agent passed as a string or a number.
 *
 * @param value The raw argument.
 * @param kind What the id names, for the message (`event`, `agentrun`).
 * @returns The id as a string of digits.
 * @throws ToolError `InvalidArgument` when it is missing or not a positive integer.
 */
export function requireId(value: unknown, kind: string): string {
    const id = integerToString(value);
    if (id === undefined || id === null || id === "") {
        throw new ToolError("InvalidArgument", `${kind} id is required.`);
    }
    if (typeof id !== "string" || !/^\d+$/.test(id)) {
        throw new ToolError(
            "InvalidArgument",
            `${kind} id must be a positive integer, got ${JSON.stringify(value)}.`,
        );
    }
    return id;
}
