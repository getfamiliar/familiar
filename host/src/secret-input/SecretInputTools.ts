import { type PluginTool, runJsonTool, ToolError, type ToolSuspension } from "@getfamiliar/shared";
import { parseSecretInputArgs, type SecretInputService } from "./SecretInputService.js";

/** Tool group of the secret tools. */
export const SECRETS_TOOL_GROUP = "secrets";

/** Name of the core tool. */
export const ASK_SECRET_TOOL = "ask_secret";

/** Dependencies of {@link buildSecretInputTools}. */
export interface SecretInputToolsDeps {
    readonly service: SecretInputService;
}

/** Arguments of `ask_secret`. */
interface AskSecretArgs {
    readonly name: string;
    readonly title: string;
    readonly description?: string;
    readonly pattern?: string;
}

/**
 * Build the secret input tools: `ask_secret`.
 *
 * @param deps The secret input service.
 * @returns The tools, registered by the host under `pluginId = "core"`.
 */
export function buildSecretInputTools(deps: SecretInputToolsDeps): readonly PluginTool[] {
    return [buildAskSecretTool(deps)];
}

/**
 * `ask_secret` — ask the user to enter a secret in the chat UI; the
 * value goes straight into the secret store. The call suspends until the
 * user answered (or the request expired); the agent only learns whether
 * the secret was stored. Privileged: it writes (and may replace) any
 * secret.
 *
 * @param deps Tool dependencies.
 * @returns The tool.
 */
function buildAskSecretTool(
    deps: SecretInputToolsDeps,
): PluginTool<AskSecretArgs, object | ToolSuspension> {
    return {
        name: ASK_SECRET_TOOL,
        level: "privileged",
        groups: [SECRETS_TOOL_GROUP],
        description:
            "Ask the user to enter a secret (API key, token, password) in the chat UI and store it in the encrypted " +
            "secret store under `name`. You never see the value: the user types it into a dedicated input of their chat " +
            "app and it goes straight into the store, then the running daemon applies it like `familiar secrets set` " +
            "(inference keys, MCP env secrets, plugin secrets). The call waits until the user answered; the result says " +
            "whether the secret was stored or the user cancelled. Works in the web chat and `familiar cli-chat` only; " +
            "other channels (e.g. messengers) fail with SecretInputUnsupported — then ask the user to switch chats or run " +
            "`familiar secrets set <name>`. Never ask for secret values in a chat message. Names: `mcp/<id>/<ENV_NAME>` " +
            "for MCP env secrets, `inference/keys/<provider>` for model API keys, `<plugin-id>/…` for a plugin's secrets. " +
            "An existing secret of the same name is replaced (the user is told).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["name", "title"],
            properties: {
                name: {
                    type: "string",
                    description:
                        "Secret store name, slash-separated, e.g. `mcp/github/GITHUB_PERSONAL_ACCESS_TOKEN`.",
                },
                title: {
                    type: "string",
                    description:
                        "Short label of what the user enters, e.g. `GitHub personal access token`.",
                },
                description: {
                    type: "string",
                    description:
                        "Optional markdown help shown with the input: where to get the value, required scopes, ….",
                },
                pattern: {
                    type: "string",
                    description:
                        "Optional JavaScript regular expression the whole value must match (no anchors needed), e.g. `ghp_[A-Za-z0-9]{36}`. Only use one you are sure of.",
                },
            },
        },
        execute: async (args, callCtx) => {
            const parsed = parseSecretInputArgs(args);
            const suspension = await callCtx.suspend();
            await deps.service.request({
                event: callCtx.event,
                agentrun: callCtx.agentrun,
                waitId: suspension.waitId,
                ...parsed,
            });
            return suspension;
        },
        resume: async (waitId, _args, callCtx) => {
            const row = await deps.service.outcomeOf(waitId);
            if (row === undefined) {
                throw new ToolError(
                    "SecretInputUnknown",
                    "The secret request this call waited for no longer exists.",
                );
            }
            switch (row.status) {
                case "pending":
                    // Woken early (should not happen): keep waiting on a fresh wait.
                    throw new ToolError(
                        "SecretInputPending",
                        `The secret request for "${row.secretName}" is still open; call ask_secret again to wait for it.`,
                    );
                case "stored":
                    return runJsonTool(
                        async () => ({
                            status: "stored",
                            name: row.secretName,
                            overwritten: row.isOverwrite,
                            applied: row.applyReport ?? "(no report)",
                        }),
                        callCtx.toolRunContext,
                    );
                case "cancelled":
                    return runJsonTool(
                        async () => ({
                            status: "cancelled",
                            name: row.secretName,
                            message:
                                row.settledBy === "system"
                                    ? "The request was withdrawn before the user answered; nothing was stored."
                                    : "The user cancelled the input; nothing was stored. Don't ask again unless the user wants to.",
                        }),
                        callCtx.toolRunContext,
                    );
                case "expired":
                    throw new ToolError(
                        "SecretInputExpired",
                        `The user did not enter "${row.secretName}" in time; nothing was stored.`,
                    );
                case "superseded":
                    throw new ToolError(
                        "SecretInputSuperseded",
                        `A newer request for "${row.secretName}" replaced this one; nothing was stored by this call.`,
                    );
            }
        },
    };
}
