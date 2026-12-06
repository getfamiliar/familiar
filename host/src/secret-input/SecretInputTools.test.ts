import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    type AgentRunRow,
    type EventRow,
    type HostContext,
    isToolSuspension,
    ToolError,
    toolSuspension,
} from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { executeRegisteredTool, resumeRegisteredTool } from "../plugins/ToolsGateway.js";
import type { RegisteredPluginTool } from "../plugins/ToolsRegistry.js";
import type { SecretInputService } from "./SecretInputService.js";
import type { SecretInputRow } from "./SecretInputStore.js";
import { buildSecretInputTools } from "./SecretInputTools.js";

const EVENT = { id: "8", isChat: true, preferredChatChannelId: "web" } as unknown as EventRow;
const RUN = { id: "21", eventId: "8" } as unknown as AgentRunRow;

/** The tool registered like the registry does, over a fake service. */
function setup(outcome: Partial<SecretInputRow> | undefined) {
    const requests: unknown[] = [];
    const service = {
        request: async (input: unknown) => {
            requests.push(input);
            return {};
        },
        outcomeOf: async () =>
            outcome === undefined
                ? undefined
                : ({ secretName: "x/token", isOverwrite: false, ...outcome } as SecretInputRow),
    } as unknown as SecretInputService;
    const [tool] = buildSecretInputTools({ service });
    const registered: RegisteredPluginTool = {
        pluginId: "core",
        toolName: tool.name,
        key: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        hostContext: { tmpDir: "/tmp", scratchDir: "/tmp" } as unknown as HostContext,
        log: new MockLogger(),
        execute: tool.execute.bind(tool),
        resume: tool.resume?.bind(tool),
        groups: new Set(tool.groups),
        level: tool.level ?? "default",
    };
    return { registered, requests };
}

describe("ask_secret", () => {
    it("suspends the call and hands the request to the service", async () => {
        const { registered, requests } = setup(undefined);
        const result = await executeRegisteredTool(
            registered,
            { name: "x/token", title: "Token" },
            EVENT,
            RUN,
            1000,
            { suspend: async () => toolSuspension("w1") },
        );
        assert.equal(isToolSuspension(result), true);
        assert.equal(requests.length, 1);
        assert.equal((requests[0] as { waitId: string }).waitId, "w1");
    });

    it("refuses where the call can't be parked", async () => {
        const { registered } = setup(undefined);
        await assert.rejects(
            executeRegisteredTool(
                registered,
                { name: "x/token", title: "Token" },
                EVENT,
                RUN,
                1000,
            ),
            (err: ToolError) => err.code === "SuspendUnsupported",
        );
    });

    it("reports a stored secret without the value", async () => {
        const { registered } = setup({ status: "stored", applyReport: "# Config reloaded" });
        const result = await resumeRegisteredTool(registered, "w1", {}, EVENT, RUN, 1000);
        assert.deepEqual(result, {
            status: "stored",
            name: "x/token",
            overwritten: false,
            applied: "# Config reloaded",
        });
    });

    it("reports a cancellation and fails on expiry", async () => {
        const cancelled = setup({ status: "cancelled", settledBy: "web:alex" });
        assert.equal(
            (
                (await resumeRegisteredTool(cancelled.registered, "w1", {}, EVENT, RUN, 1000)) as {
                    status: string;
                }
            ).status,
            "cancelled",
        );
        const expired = setup({ status: "expired" });
        await assert.rejects(
            resumeRegisteredTool(expired.registered, "w1", {}, EVENT, RUN, 1000),
            (err: ToolError) => err.code === "SecretInputExpired",
        );
    });

    it("a tool without resume can't be resumed", async () => {
        const { registered } = setup(undefined);
        await assert.rejects(
            resumeRegisteredTool({ ...registered, resume: undefined }, "w1", {}, EVENT, RUN, 1000),
            (err: ToolError) => err instanceof ToolError && err.code === "ResumeUnsupported",
        );
    });
});
