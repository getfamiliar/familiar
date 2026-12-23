import type { PluginMcpService } from "./PluginMcpService.js";

export interface JsonSchemaProperty {
    readonly type?: string | readonly string[];
    readonly description?: string;
    readonly enum?: readonly unknown[];
    readonly items?: unknown;
}

export interface JsonSchemaObject extends JsonSchemaProperty {
    readonly properties?: Record<string, JsonSchemaProperty>;
    readonly required?: readonly string[];
}

/** Tool record projected from an MCP SDK `listTools` response. */
export interface McpToolRecord {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: JsonSchemaObject | undefined;
    readonly outputSchema: JsonSchemaObject | undefined;
    /** The server's own `readOnlyHint` annotation, when given. */
    readonly readOnly?: boolean;
    /** The server's own `destructiveHint` annotation, when given. */
    readonly destructive?: boolean;
}

export type McpListResult =
    | { kind: "ok"; tools: McpToolRecord[] }
    | { kind: "error"; message: string };

/**
 * Narrow `unknown` to {@link JsonSchemaObject} when it looks like a
 * JSON-Schema object (a plain object, not an array). Returns `undefined`
 * otherwise — the renderer treats that as "schema not provided".
 */
export function coerceSchema(value: unknown): JsonSchemaObject | undefined {
    if (value === null || value === undefined) {
        return undefined;
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        return undefined;
    }
    return value as JsonSchemaObject;
}

/**
 * List every tool one MCP server reports, before any `mcp.yml` gating,
 * and project them down to {@link McpToolRecord}s. Follows pagination
 * like the agent container's client does. Errors are returned as a value
 * so the caller can continue with the next MCP instead of aborting the
 * whole listing.
 *
 * @param service The MCP client pool to dial through.
 * @param key The server's `mcp.yml` id.
 * @returns The tools, or the error message.
 */
export async function listToolsFor(service: PluginMcpService, key: string): Promise<McpListResult> {
    try {
        const client = service.getByKey(key);
        const tools: McpToolRecord[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        do {
            const response = await client.listTools(cursor === undefined ? undefined : { cursor });
            for (const raw of response.tools ?? []) {
                const record = toToolRecord(raw);
                if (record !== undefined) {
                    tools.push(record);
                }
            }
            cursor = response.nextCursor;
            if (cursor !== undefined && seenCursors.has(cursor)) {
                throw new Error(`MCP "${key}" repeats the tools/list cursor "${cursor}"`);
            }
            if (cursor !== undefined) {
                seenCursors.add(cursor);
            }
        } while (cursor !== undefined);
        return { kind: "ok", tools };
    } catch (err) {
        return { kind: "error", message: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * Project one raw `tools/list` item.
 *
 * @param raw The item as the server sent it.
 * @returns The record, or `undefined` for an item without a name.
 */
function toToolRecord(raw: unknown): McpToolRecord | undefined {
    if (raw === null || typeof raw !== "object") {
        return undefined;
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.name !== "string" || obj.name.length === 0) {
        return undefined;
    }
    const annotations = (obj.annotations ?? {}) as Record<string, unknown>;
    return {
        name: obj.name,
        description: typeof obj.description === "string" ? obj.description : "",
        inputSchema: coerceSchema(obj.inputSchema),
        outputSchema: coerceSchema(obj.outputSchema),
        ...(typeof annotations.readOnlyHint === "boolean"
            ? { readOnly: annotations.readOnlyHint }
            : {}),
        ...(typeof annotations.destructiveHint === "boolean"
            ? { destructive: annotations.destructiveHint }
            : {}),
    };
}
