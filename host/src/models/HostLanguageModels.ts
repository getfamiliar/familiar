import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createMistral } from "@ai-sdk/mistral";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { createXai } from "@ai-sdk/xai";
import {
    BASTION_TOKEN_HEADER,
    type ConfigService,
    type HostLanguageModel,
    modelRefLabel,
    resolveModelRef,
    withReasoningLevel,
} from "@getfamiliar/shared";

/**
 * Placeholder API key the SDK clients send. Host-side models go through
 * the bastion's reverse proxy like the agent container's, which strips
 * inbound auth and injects the real key — so plugins never hold a
 * provider key, and the proxy's capture/logging covers their calls too.
 */
const PLACEHOLDER_API_KEY = "via-bastion";

/** Builds a model for one id against a provider's bastion route. */
type ModelBuilder = (
    providerId: string,
    baseURL: string,
    headers: Record<string, string>,
) => (id: string) => LanguageModelV4;

/**
 * npm package → SDK client factory. Mirrors the agent container's
 * `NPM_MODEL_BUILDERS` (`container/src/models/ModelFactory.ts`) and the
 * proxy's `NPM_PROVIDER_PROFILES`; **the three sets of supported npm
 * packages must stay in sync.** (Not shared: the SDK packages would have
 * to become dependencies of `shared`, which the container image resolves
 * from its own copy.)
 */
const NPM_MODEL_BUILDERS: Readonly<Record<string, ModelBuilder>> = {
    "@ai-sdk/openai": (_id, baseURL, headers) => {
        const client = createOpenAI({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/anthropic": (_id, baseURL, headers) => {
        const client = createAnthropic({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/google": (_id, baseURL, headers) => {
        const client = createGoogle({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/groq": (_id, baseURL, headers) => {
        const client = createGroq({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/mistral": (_id, baseURL, headers) => {
        const client = createMistral({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/xai": (_id, baseURL, headers) => {
        const client = createXai({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/deepseek": (_id, baseURL, headers) => {
        const client = createDeepSeek({ apiKey: PLACEHOLDER_API_KEY, baseURL, headers });
        return (id) => client.languageModel(id);
    },
    "@ai-sdk/openai-compatible": (providerId, baseURL, headers) => {
        const client = createOpenAICompatible({
            name: providerId,
            apiKey: PLACEHOLDER_API_KEY,
            baseURL,
            headers,
        });
        return (id) => client.languageModel(id);
    },
};

/** Dependencies of {@link buildHostLanguageModel}. */
export interface HostLanguageModelDeps {
    /** Config service; `inference.*` is read per call (reload-safe). */
    readonly config: ConfigService;
    /** Configured provider ids (those with a key in the secret store). */
    readonly listProviders: () => Promise<readonly string[]>;
    /** npm package of one provider, `undefined` when it doesn't resolve. */
    readonly npmPackageOf: (provider: string) => Promise<string | undefined>;
    /** Current bastion base URL and token (`/llm/<provider>/` lives there). */
    readonly bastion: () => { readonly baseUrl: string; readonly token: string };
}

/**
 * Read `inference.aliases` as a string map.
 *
 * @param config Config service.
 * @returns Alias → ref; empty when unset.
 * @throws If the value is malformed.
 */
function readAliases(config: ConfigService): Record<string, string> {
    const raw = config.getValue("inference.aliases");
    if (raw === undefined || raw === null) {
        return {};
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("inference.aliases must be a mapping of alias name → model ref.");
    }
    const aliases: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw)) {
        if (typeof value === "string" && value.length > 0) {
            aliases[name] = value;
        }
    }
    return aliases;
}

/**
 * Build a language model for a host-side caller (plugins via
 * `ctx.inference.languageModel`). Same ref semantics as a handler's
 * `model:` (aliases, `fast`/`smart` fallbacks, `<provider>/<id>`, an
 * `@<level>` reasoning suffix sent as the AI SDK's `reasoning` option); the
 * calls go through the bastion's `/llm/<provider>/` reverse proxy.
 *
 * @param modelRef Alias, bare id or `<provider>/<id>`; default model when omitted.
 * @param deps Config, provider listing and bastion endpoint.
 * @returns The model plus its resolved label.
 * @throws If the provider isn't configured or its npm package is unsupported.
 */
export async function buildHostLanguageModel(
    modelRef: string | undefined,
    deps: HostLanguageModelDeps,
): Promise<HostLanguageModel> {
    const providers = await deps.listProviders();
    const npmPackages: Record<string, string> = {};
    for (const provider of providers) {
        npmPackages[provider] = "configured";
    }
    const resolved = resolveModelRef(modelRef, {
        defaultProvider: deps.config.getString("inference.defaultProvider"),
        defaultModel: deps.config.getString("inference.defaultModel"),
        npmPackages,
        aliases: readAliases(deps.config),
    });
    if (!providers.includes(resolved.provider)) {
        throw new Error(
            `Model "${modelRef ?? "(default)"}" resolves to provider "${resolved.provider}", which has no API key in the secret store (configured: ${providers.join(", ") || "none"}).`,
        );
    }
    const npmPackage = await deps.npmPackageOf(resolved.provider);
    const builder = npmPackage === undefined ? undefined : NPM_MODEL_BUILDERS[npmPackage];
    if (builder === undefined) {
        throw new Error(
            `Provider "${resolved.provider}" uses npm package "${npmPackage ?? "unknown"}", which host-side models don't support (supported: ${Object.keys(NPM_MODEL_BUILDERS).join(", ")}).`,
        );
    }
    const bastion = deps.bastion();
    const providerModel = builder(
        resolved.provider,
        `${bastion.baseUrl.replace(/\/$/, "")}/llm/${resolved.provider}`,
        {
            [BASTION_TOKEN_HEADER]: bastion.token,
        },
    )(resolved.modelId);
    const model =
        resolved.reasoning === undefined
            ? providerModel
            : withReasoningLevel(providerModel, resolved.reasoning);
    return {
        model,
        label: modelRefLabel(resolved),
        provider: resolved.provider,
        modelId: resolved.modelId,
        ...(resolved.alias === undefined ? {} : { alias: resolved.alias }),
        ...(resolved.reasoning === undefined ? {} : { reasoning: resolved.reasoning }),
    };
}
