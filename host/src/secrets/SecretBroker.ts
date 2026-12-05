import {
    isSecretNameAllowed,
    isValidSecretName,
    type PluginSecrets,
    SECRET_APPROVALS,
    SecretAccessDeniedError,
    type SecretInfo,
    SecretNotFoundError,
    type SecretProvider,
    SecretValue,
    type SecretWriteOptions,
} from "@getfamiliar/shared";
import type { NewAccessLogEntry } from "./SecretStoreDb.js";

/** Name patterns an actor may access, or `"any"` for host components and the CLI. */
export type SecretScope = readonly string[] | "any";

/** Decision of a {@link SecretApprover}. */
export interface ApprovalDecision {
    readonly isApproved: boolean;
    /** Logged with the access (e.g. the denial reason). */
    readonly detail?: string;
}

/**
 * Asks the user whether `actor` may read `name`. Never sees the value.
 * The real implementation will go through the approval gate; until it
 * exists, {@link autoApprover} grants every request.
 */
export interface SecretApprover {
    requestApproval(request: {
        readonly name: string;
        readonly actor: string;
    }): Promise<ApprovalDecision>;
}

/** Detail logged for accesses the placeholder approver granted. */
export const AUTO_APPROVED_DETAIL = "auto-approved: approval gate not implemented";

/**
 * Placeholder approver until the approval gate exists: grants every
 * request, like tools of level `approval` are gated today, and says so
 * in the access log.
 */
export const autoApprover: SecretApprover = {
    async requestApproval() {
        return { isApproved: true, detail: AUTO_APPROVED_DETAIL };
    },
};

/** Dependencies of the {@link SecretBroker}. */
export interface SecretBrokerDeps {
    /** @returns The active provider (`secrets.provider`), read per call. */
    readonly activeProvider: () => SecretProvider;
    /** Writes one access-log row (never values). */
    readonly appendAccessLog: (entry: NewAccessLogEntry) => Promise<void>;
    readonly approver: SecretApprover;
    /** Called after every successful `set` / `delete` with the secret name. */
    readonly onChanged?: (name: string) => void;
}

/**
 * The single gate in front of the secret store. Every access — from a
 * plugin's `ctx.secrets`, a host component or the CLI — goes through a
 * scoped facade from {@link forActor}, which checks the name against the
 * actor's manifest patterns, asks for approval where the secret requires
 * it, calls the active provider and writes the access log. Approval and
 * the log live here, not in the provider, so they apply to external
 * providers too.
 */
export class SecretBroker {
    private readonly deps: SecretBrokerDeps;
    /** `first_use` approvals granted since the host started: `<actor>\0<name>`. */
    private readonly firstUseApprovals = new Set<string>();

    /** @param deps See {@link SecretBrokerDeps}. */
    constructor(deps: SecretBrokerDeps) {
        this.deps = deps;
    }

    /**
     * A {@link PluginSecrets} facade for one actor.
     *
     * @param actor Plugin id, `host:<component>` or `cli`.
     * @param scope Allowed name patterns (`"any"` for host components and the CLI).
     */
    forActor(actor: string, scope: SecretScope): PluginSecrets {
        return {
            list: (prefix) => this.list(scope, prefix),
            get: (name) => this.get(actor, scope, name),
            set: (name, value, opts) => this.set(actor, scope, name, value, opts),
            delete: (name) => this.delete(actor, scope, name),
        };
    }

    /** @returns Metadata of the secrets under `prefix` that `scope` covers. */
    private async list(scope: SecretScope, prefix: string | undefined): Promise<SecretInfo[]> {
        const all = await this.deps.activeProvider().list(prefix);
        return all.filter((info) => isInScope(info.name, scope));
    }

    /** Check scope and approval, resolve and log. */
    private async get(actor: string, scope: SecretScope, name: string): Promise<SecretValue> {
        await this.assertAllowed(actor, scope, name);
        const provider = this.deps.activeProvider();
        const info = await findInfo(provider, name);
        if (info === undefined) {
            throw new SecretNotFoundError(name);
        }
        const approvalDetail = await this.checkApproval(actor, info);
        const value = await provider.get(name, { actor });
        await this.deps.appendAccessLog({
            name,
            action: "get",
            actor,
            ...(approvalDetail === undefined ? {} : { detail: approvalDetail }),
        });
        return new SecretValue(value);
    }

    /** Check scope, merge metadata, write and log. */
    private async set(
        actor: string,
        scope: SecretScope,
        name: string,
        value: string,
        opts: SecretWriteOptions | undefined,
    ): Promise<void> {
        await this.assertAllowed(actor, scope, name);
        if (opts?.approval !== undefined && !SECRET_APPROVALS.includes(opts.approval)) {
            throw new Error(
                `Invalid approval "${String(opts.approval)}" — use one of ${SECRET_APPROVALS.join(", ")}.`,
            );
        }
        const provider = this.deps.activeProvider();
        const existing = await findInfo(provider, name);
        const label = opts?.label ?? existing?.label;
        const info: SecretInfo = {
            name,
            approval: opts?.approval ?? existing?.approval ?? "never",
            ...(label === undefined || label === "" ? {} : { label }),
        };
        await provider.set(info, value, { actor });
        this.forgetFirstUseApprovals(name);
        await this.deps.appendAccessLog({ name, action: "set", actor });
        this.deps.onChanged?.(name);
    }

    /** Check scope, delete and log. */
    private async delete(actor: string, scope: SecretScope, name: string): Promise<void> {
        await this.assertAllowed(actor, scope, name);
        await this.deps.activeProvider().delete(name, { actor });
        this.forgetFirstUseApprovals(name);
        await this.deps.appendAccessLog({ name, action: "delete", actor });
        this.deps.onChanged?.(name);
    }

    /**
     * Validate the name and the actor's scope; log and throw on refusal.
     *
     * @throws SecretAccessDeniedError
     */
    private async assertAllowed(actor: string, scope: SecretScope, name: string): Promise<void> {
        if (!isValidSecretName(name)) {
            await this.deny(actor, name, "invalid secret name");
        }
        if (!isInScope(name, scope)) {
            await this.deny(
                actor,
                name,
                "outside the secret patterns the plugin manifest declares",
            );
        }
    }

    /**
     * Apply the secret's approval policy.
     *
     * @returns Detail to log with the access, if any.
     * @throws SecretAccessDeniedError when the user denies (or the request times out).
     */
    private async checkApproval(actor: string, info: SecretInfo): Promise<string | undefined> {
        if (info.approval === "never") {
            return undefined;
        }
        const key = `${actor}\0${info.name}`;
        if (info.approval === "first_use" && this.firstUseApprovals.has(key)) {
            return undefined;
        }
        const decision = await this.deps.approver.requestApproval({ name: info.name, actor });
        if (!decision.isApproved) {
            await this.deny(actor, info.name, decision.detail ?? "approval denied");
        }
        if (info.approval === "first_use") {
            this.firstUseApprovals.add(key);
        }
        return decision.detail;
    }

    /** Drop remembered `first_use` approvals of `name` (value or policy changed). */
    private forgetFirstUseApprovals(name: string): void {
        for (const key of this.firstUseApprovals) {
            if (key.endsWith(`\0${name}`)) {
                this.firstUseApprovals.delete(key);
            }
        }
    }

    /**
     * Log a denial and throw.
     *
     * @throws SecretAccessDeniedError always.
     */
    private async deny(actor: string, name: string, reason: string): Promise<never> {
        await this.deps.appendAccessLog({ name, action: "denied", actor, detail: reason });
        throw new SecretAccessDeniedError(name, actor, reason);
    }
}

/** @returns Whether `scope` covers `name`. */
function isInScope(name: string, scope: SecretScope): boolean {
    return scope === "any" || isSecretNameAllowed(name, scope);
}

/** @returns The metadata of exactly `name`, or `undefined`. */
async function findInfo(provider: SecretProvider, name: string): Promise<SecretInfo | undefined> {
    const candidates = await provider.list(name);
    return candidates.find((info) => info.name === name);
}
