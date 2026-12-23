import type { LanguageModelV4 } from "@ai-sdk/provider";

/**
 * Resolution of a model reference (`fast`, `deepseek-v4-flash`,
 * `openai/gpt-4o-mini`, `smart@high`) into a provider, a model id and an
 * optional reasoning level. Shared by the
 * agent container's `ModelFactory` and the host's
 * `ctx.inference.languageModel`, so a handler's `model:` and a plugin's
 * model setting mean the same thing.
 */

/**
 * Alias names the shipped workspace templates use (`model: fast` for
 * routing and bookkeeping, `model: smart` for judgment). Without an
 * `inference.aliases` entry they fall back to `defaultModel`, so the
 * templates work on a config that defines no aliases.
 */
export const STANDARD_MODEL_ALIASES: readonly string[] = ["fast", "smart"];

/**
 * Reasoning levels a model ref may carry as an `@<level>` suffix
 * (`hetzner/zai-org/GLM-5.3-Flash@high`). They are the AI SDK's
 * provider-neutral `reasoning` call option without `provider-default`
 * (that is what a ref without suffix means); each provider adapter maps
 * the level to its own request field. `default` is deliberately not a
 * level: Vertex model ids end in `@default`.
 */
export const REASONING_LEVELS = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const;

/** One of {@link REASONING_LEVELS}. */
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** A model ref with its reasoning suffix split off. */
export interface ReasoningSplit {
    /** The ref without the suffix. */
    readonly ref: string;
    /** The level of the suffix; absent when the ref carries none. */
    readonly reasoning?: ReasoningLevel;
}

/**
 * Split a trailing `@<level>` reasoning suffix off a model ref. Only the
 * last `@` counts and only when what follows is one of
 * {@link REASONING_LEVELS} (case-insensitive), because many model ids
 * contain an `@` themselves (`requesty/gpt-5.4@eu`,
 * `google-vertex/claude-opus-4-5@20251101`, `cloudflare-workers-ai/@cf/…`);
 * those stay intact, and `requesty/gpt-5.4@eu@high` keeps `@eu`.
 *
 * @param modelRef The model ref as written.
 * @returns The ref without the suffix, and the normalized level if there was one.
 */
export function splitReasoningSuffix(modelRef: string): ReasoningSplit {
    const atIdx = modelRef.lastIndexOf("@");
    if (atIdx <= 0) {
        return { ref: modelRef };
    }
    const suffix = modelRef.slice(atIdx + 1).toLowerCase();
    const level = REASONING_LEVELS.find((candidate) => candidate === suffix);
    if (level === undefined) {
        return { ref: modelRef };
    }
    return { ref: modelRef.slice(0, atIdx), reasoning: level };
}

/**
 * Wrap a model so every request carries the given reasoning level as the
 * AI SDK's provider-neutral `reasoning` call option, unless the caller
 * set one itself. Used by every builder of a resolved model ref (the
 * agent container's `ModelFactory`, the host's `ctx.inference`).
 *
 * @param model The provider model.
 * @param reasoning The level from the ref's `@<level>` suffix.
 * @returns A model that delegates to `model` with the level filled in.
 */
export function withReasoningLevel(
    model: LanguageModelV4,
    reasoning: ReasoningLevel,
): LanguageModelV4 {
    return {
        specificationVersion: model.specificationVersion,
        provider: model.provider,
        modelId: model.modelId,
        get supportedUrls() {
            return model.supportedUrls;
        },
        doGenerate: (options) =>
            model.doGenerate({ ...options, reasoning: options.reasoning ?? reasoning }),
        doStream: (options) =>
            model.doStream({ ...options, reasoning: options.reasoning ?? reasoning }),
    };
}

/**
 * Render the label of a resolved model ref: `<provider>/<modelId>`, plus
 * `@<level>` when a reasoning level is set. Stored on `agentruns.model`
 * and used in logs.
 *
 * @param resolved The resolved ref.
 * @returns The label.
 */
export function modelRefLabel(resolved: ResolvedModelRef): string {
    const base = `${resolved.provider}/${resolved.modelId}`;
    return resolved.reasoning === undefined ? base : `${base}@${resolved.reasoning}`;
}

/** What {@link resolveModelRef} resolves against. */
export interface ModelRefCatalogue {
    readonly defaultProvider: string;
    readonly defaultModel: string;
    /** Provider key → its npm package; only the keys matter here. */
    readonly npmPackages: Readonly<Record<string, string>>;
    /** Alias name → model ref (`inference.aliases`, empty when unset). */
    readonly aliases: Readonly<Record<string, string>>;
}

/** Outcome of {@link resolveModelRef}. */
export interface ResolvedModelRef {
    readonly provider: string;
    readonly modelId: string;
    /** The `inference.aliases` key the ref was resolved through, if any. */
    readonly alias?: string;
    /**
     * Reasoning level from an `@<level>` suffix — the caller's, else the
     * alias target's. Absent when neither carries one (provider default).
     */
    readonly reasoning?: ReasoningLevel;
}

/**
 * Resolve a model ref into `(provider, modelId)` and an optional
 * reasoning level.
 *
 * A trailing `@<level>` ({@link splitReasoningSuffix}) is split off
 * first, so it works on aliases too (`smart@high`); an alias target may
 * carry its own suffix, which the caller's suffix overrides.
 *
 * An empty ref, or a {@link STANDARD_MODEL_ALIASES | standard alias}
 * that `inference.aliases` doesn't define, falls back to `defaultModel`.
 * The (possibly defaulted) ref is then looked up once in `aliases` —
 * exact match, single level — and the result goes through the
 * provider-prefix logic: a `/`-head that names an enabled provider
 * selects it, anything else is a bare id under the default provider.
 *
 * @param modelRef Alias, bare id, or `<provider>/<id>`, each optionally with `@<level>`.
 * @param cat The provider catalogue to resolve against.
 * @returns The resolved provider / model id, plus the alias used and the reasoning level, if any.
 */
export function resolveModelRef(
    modelRef: string | undefined,
    cat: ModelRefCatalogue,
): ResolvedModelRef {
    const outer = splitReasoningSuffix(modelRef ?? "");
    const isUnconfiguredStandardAlias =
        STANDARD_MODEL_ALIASES.includes(outer.ref) && !Object.hasOwn(cat.aliases, outer.ref);
    const requested = splitReasoningSuffix(
        outer.ref.length === 0 || isUnconfiguredStandardAlias ? cat.defaultModel : outer.ref,
    );
    const aliasTarget = Object.hasOwn(cat.aliases, requested.ref)
        ? cat.aliases[requested.ref]
        : undefined;
    const alias = aliasTarget === undefined ? undefined : requested.ref;
    const target = aliasTarget === undefined ? requested : splitReasoningSuffix(aliasTarget);
    const reasoning = outer.reasoning ?? requested.reasoning ?? target.reasoning;
    const withReasoning = reasoning === undefined ? {} : { reasoning };
    const ref = target.ref;
    const slashIdx = ref.indexOf("/");
    if (slashIdx > 0) {
        const head = ref.slice(0, slashIdx);
        if (cat.npmPackages[head] !== undefined) {
            return { provider: head, modelId: ref.slice(slashIdx + 1), alias, ...withReasoning };
        }
    }
    return { provider: cat.defaultProvider, modelId: ref, alias, ...withReasoning };
}
