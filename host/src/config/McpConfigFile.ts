import { existsSync, readFileSync } from "node:fs";
import { ToolError } from "@getfamiliar/shared";
import { lintMcpConfigFile } from "../mcp/McpConfigLoader.js";
import { writeConfigAtomically } from "../utils/ConfigDocument.js";

/**
 * Read `mcp.yml` text; a missing file reads as empty.
 *
 * @param mcpConfigFile Absolute path.
 * @returns The file content.
 */
export function readMcpText(mcpConfigFile: string): string {
    return existsSync(mcpConfigFile) ? readFileSync(mcpConfigFile, "utf-8") : "";
}

/**
 * Write `mcp.yml` and lint it, restoring the previous content on errors.
 *
 * @param mcpConfigFile Absolute path.
 * @param text New content.
 * @throws ToolError `InvalidConfig` listing the lint errors (file restored).
 */
export function writeLintedMcp(mcpConfigFile: string, text: string): void {
    try {
        writeConfigAtomically(mcpConfigFile, text, () => {
            const lint = lintMcpConfigFile(mcpConfigFile);
            if (!lint.ok) {
                throw new Error(lint.errors.join("; "));
            }
        });
    } catch (err) {
        throw new ToolError(
            "InvalidConfig",
            `mcp.yml would become invalid, change rolled back: ${(err as Error).message}`,
        );
    }
}
