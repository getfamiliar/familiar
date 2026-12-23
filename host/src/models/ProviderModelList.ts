import type { Logger, ModelMetaData } from "@getfamiliar/shared";
import { NPM_PROVIDER_PROFILES, resolveUpstreamBase } from "../bastion/NpmProviderProfiles.js";
import type { ResolvedProvider } from "./ProviderResolution.js";

/** Request limit; below the container's 5 s limit for the whole metadata lookup. */
const FETCH_TIMEOUT_MS = 4_000;

/** How long a downloaded list answers for the models it contains. */
const LIST_TTL_MS = 24 * 60 * 60 * 1000;

/** How long to wait before asking again after a failure or for a model the list lacks. */
const RETRY_AFTER_MS = 10 * 60 * 1000;

/** Some providers' firewalls refuse node's default user agent. */
const USER_AGENT = "Mozilla/5.0 (compatible; familiar)";

/** Names under which providers report the context window, most common first. */
const CONTEXT_FIELDS = [
    "context_length",
    "context_window",
    "max_context_length",
    "max_model_len",
    "max_input_tokens",
] as const;

/** Names under which providers report the output limit, most common first. */
const OUTPUT_FIELDS = [
    "max_output_length",
    "max_completion_tokens",
    "max_output_tokens",
    "max_tokens",
] as const;

/** One provider's list as last downloaded. */
interface CachedList {
    /** Models by id; empty while no download succeeded. */
    readonly models: ReadonlyMap<string, ModelMetaData>;
    /** When it was downloaded; 0 when never. */
    readonly fetchedAt: number;
    /** When the last attempt ended, successful or not. */
    readonly attemptedAt: number;
}

/** Dependencies of {@link ProviderModelList}. */
export interface ProviderModelListConfig {
    /** Endpoint, SDK package and key of a provider. */
    readonly resolveProvider: (key: string) => Promise<ResolvedProvider | undefined>;
    readonly log: Logger;
    /** Replaced in tests. */
    readonly fetch?: typeof fetch;
    /** Clock in ms; replaced in tests. */
    readonly now?: () => number;
}

/**
 * Model limits from the providers' own model lists (`GET <base>/models`).
 *
 * models.dev misses ids that only exist at the provider, such as aliases
 * (`syn:large:text`) and brand-new models. Most OpenAI-compatible providers
 * report the limits in their list, though not under standardized names.
 * Lists are kept in memory and fetched only when a model needs them.
 */
export class ProviderModelList {
    private readonly lists = new Map<string, CachedList>();
    /** Downloads in flight, so parallel runs share one request. */
    private readonly pending = new Map<string, Promise<CachedList>>();

    constructor(private readonly config: ProviderModelListConfig) {}

    /**
     * Look a model up in its provider's list. Never throws.
     *
     * @param provider Provider id.
     * @param model Model id as sent to the provider.
     * @returns What the list says, or `undefined` when it is unavailable or
     *   lacks the model.
     */
    async lookup(provider: string, model: string): Promise<ModelMetaData | undefined> {
        const cached = this.lists.get(provider);
        if (cached !== undefined && !this.isRefreshDue(cached, model)) {
            return cached.models.get(model);
        }
        let download = this.pending.get(provider);
        if (download === undefined) {
            download = this.download(provider, cached).finally(() => this.pending.delete(provider));
            this.pending.set(provider, download);
        }
        return (await download).models.get(model);
    }

    /** Whether the list is too old to answer for the model. */
    private isRefreshDue(list: CachedList, model: string): boolean {
        const now = (this.config.now ?? Date.now)();
        if (now - list.attemptedAt < RETRY_AFTER_MS) {
            return false;
        }
        return !list.models.has(model) || now - list.fetchedAt >= LIST_TTL_MS;
    }

    /**
     * Download a provider's list. On failure the previous one stays.
     *
     * @param provider Provider id.
     * @param previous The list known so far.
     * @returns The list to use now.
     */
    private async download(
        provider: string,
        previous: CachedList | undefined,
    ): Promise<CachedList> {
        let models: ReadonlyMap<string, ModelMetaData> | undefined;
        try {
            models = await this.fetchModels(provider);
        } catch (err) {
            this.config.log.warn(
                { provider, err: err instanceof Error ? err.message : String(err) },
                `model list of provider "${provider}" unavailable: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        const now = (this.config.now ?? Date.now)();
        const list: CachedList = {
            models: models ?? previous?.models ?? new Map(),
            fetchedAt: models === undefined ? (previous?.fetchedAt ?? 0) : now,
            attemptedAt: now,
        };
        this.lists.set(provider, list);
        return list;
    }

    /**
     * Request and parse the list.
     *
     * @param provider Provider id.
     * @returns Models by id.
     * @throws When the provider is unknown, or the request or its body is bad.
     */
    private async fetchModels(provider: string): Promise<ReadonlyMap<string, ModelMetaData>> {
        const resolved = await this.config.resolveProvider(provider);
        if (resolved === undefined) {
            throw new Error("provider is not configured");
        }
        const base = resolveUpstreamBase(resolved.npmPackage, resolved.apiEndpoint);
        const headers: Record<string, string> = { "user-agent": USER_AGENT };
        NPM_PROVIDER_PROFILES[resolved.npmPackage]?.applyAuth(headers, resolved.apiKey);
        const res = await (this.config.fetch ?? fetch)(`${base}/models`, {
            headers,
            // The key must not follow a redirect to another host.
            redirect: "error",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
            throw new Error(`GET ${base}/models answered ${res.status}`);
        }
        const models = parseModelList(await res.json());
        this.config.log.info(
            { provider, models: models.size },
            `model list of provider "${provider}" loaded: ${models.size} models`,
        );
        return models;
    }
}

/**
 * Parse an OpenAI-style model list (`{ data: [{ id, … }] }`, or the bare
 * array). Entries without an id are skipped, unknown fields ignored.
 *
 * @param body The parsed response body.
 * @returns Models by id.
 */
export function parseModelList(body: unknown): ReadonlyMap<string, ModelMetaData> {
    const entries = Array.isArray(body) ? body : asRecord(body)?.data;
    const models = new Map<string, ModelMetaData>();
    if (!Array.isArray(entries)) {
        return models;
    }
    for (const raw of entries) {
        const entry = asRecord(raw);
        if (entry === undefined || typeof entry.id !== "string") {
            continue;
        }
        const contextLimit = firstPositive(entry, CONTEXT_FIELDS);
        const outputLimit =
            firstPositive(entry, OUTPUT_FIELDS) ??
            firstPositive(asRecord(entry.top_provider) ?? {}, OUTPUT_FIELDS);
        models.set(entry.id, {
            contextLimit,
            // As large as the whole window means "no separate limit": asking
            // for that much would leave no room for the prompt.
            outputLimit:
                outputLimit !== undefined &&
                contextLimit !== undefined &&
                outputLimit >= contextLimit
                    ? undefined
                    : outputLimit,
            toolCall: hasFeature(entry, "tools") ? true : undefined,
            reasoning: hasFeature(entry, "reasoning") ? true : undefined,
        });
    }
    return models;
}

/** Whether the entry lists the feature; absence proves nothing. */
function hasFeature(entry: Record<string, unknown>, feature: string): boolean {
    return [entry.supported_features, entry.supported_parameters].some(
        (list) => Array.isArray(list) && list.includes(feature),
    );
}

/** The first of the fields holding a positive number. */
function firstPositive(
    entry: Record<string, unknown>,
    fields: readonly string[],
): number | undefined {
    for (const field of fields) {
        const value = entry[field];
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            return value;
        }
    }
    return undefined;
}

/** Narrow to an object, or `undefined`. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}
