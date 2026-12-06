import { ToolError } from "@getfamiliar/shared";
import { bastionAuthHeaders } from "../utils/BastionAuth.js";

/** Configuration of {@link ApprovalClient}. */
export interface ApprovalClientConfig {
    /** Bastion base URL (passed config `bastionUrl`). */
    readonly bastionUrl: string;
    /** Shared bastion token (passed config `bastionToken`). */
    readonly bastionToken: string;
}

/**
 * The host's answer to a gated call, mirroring `GateResponse` of
 * `host/src/approvals/ApprovalService.ts`.
 */
export type GateResponse =
    | { readonly status: "executed"; readonly result: unknown }
    | { readonly status: "pending"; readonly approvalId: string }
    | { readonly status: "denied"; readonly code: string; readonly message: string }
    | {
          readonly status: "failed";
          readonly code: string;
          readonly message: string;
          readonly httpStatus?: number;
      };

/** A gated call as sent to the host. */
export interface GateRequestInput {
    readonly agentrunId: string;
    readonly toolCallId: string;
    readonly tool: string;
    readonly args: unknown;
    readonly toolCallOffloadingLimit: number;
}

/** A woken call asking for its outcome. */
export interface GateResumeInput {
    readonly agentrunId: string;
    readonly approvalId: string;
    readonly toolCallOffloadingLimit: number;
}

/**
 * Client of the host's approval gate (bastion `/approvals/`). Calls of
 * `approval`-level tools go here instead of to the tool: the host decides
 * whether the user must be asked, and executes the tool itself once
 * allowed. The client never sees approvals beyond its own call's outcome.
 */
export class ApprovalClient {
    private readonly config: ApprovalClientConfig;

    /** @param config Bastion URL and token. */
    constructor(config: ApprovalClientConfig) {
        this.config = config;
    }

    /**
     * Submit a gated call.
     *
     * @param input The call.
     * @returns The host's answer.
     * @throws ToolError on transport faults.
     */
    request(input: GateRequestInput): Promise<GateResponse> {
        return this.post("request", input);
    }

    /**
     * Ask for the outcome of a parked call after its wake-up.
     *
     * @param input The parked call.
     * @returns The host's answer.
     * @throws ToolError on transport faults.
     */
    resume(input: GateResumeInput): Promise<GateResponse> {
        return this.post("resume", input);
    }

    /** POST one gate request and parse the {@link GateResponse}. */
    private async post(action: "request" | "resume", body: object): Promise<GateResponse> {
        const url = `${this.config.bastionUrl.replace(/\/$/, "")}/approvals/${action}`;
        let res: Response;
        try {
            res = await fetch(url, {
                method: "POST",
                headers: {
                    ...bastionAuthHeaders(this.config.bastionToken),
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });
        } catch (err) {
            throw new ToolError(
                "Transport",
                `approval gate ${action} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new ToolError(
                "Transport",
                `approval gate ${action} HTTP ${res.status} ${res.statusText}${text ? `: ${text}` : ""}`,
                res.status,
            );
        }
        const parsed = (await res.json()) as unknown;
        if (!isGateResponse(parsed)) {
            throw new ToolError("Transport", `approval gate ${action} returned an unexpected body`);
        }
        return parsed;
    }
}

/**
 * Turn a final gate answer into the tool result the agent sees: the real
 * result, or a thrown {@link ToolError} for a denial or a tool failure.
 *
 * @param response A non-pending answer.
 * @returns The tool's result.
 * @throws ToolError for `denied` / `failed`.
 */
export function unwrapGateResponse(response: GateResponse): unknown {
    switch (response.status) {
        case "executed":
            return response.result;
        case "denied":
            throw new ToolError(response.code, response.message);
        case "failed":
            throw new ToolError(response.code, response.message, response.httpStatus);
        case "pending":
            throw new ToolError("ApprovalPending", "The approval is still pending.");
    }
}

/** @returns Whether the value is a {@link GateResponse}. */
function isGateResponse(value: unknown): value is GateResponse {
    if (value === null || typeof value !== "object") {
        return false;
    }
    const status = (value as { status?: unknown }).status;
    if (status === "executed") {
        return true;
    }
    if (status === "pending") {
        return typeof (value as { approvalId?: unknown }).approvalId === "string";
    }
    if (status === "denied" || status === "failed") {
        return (
            typeof (value as { code?: unknown }).code === "string" &&
            typeof (value as { message?: unknown }).message === "string"
        );
    }
    return false;
}
