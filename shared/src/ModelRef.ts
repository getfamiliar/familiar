/**
 * Resolution of a model reference (`fast`, `deepseek-v4-flash`,
 * `openai/gpt-4o-mini`) into a provider and model id. Shared by the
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
}

/**
 * Resolve a model ref into `(provider, modelId)`.
 *
 * An empty ref, or a {@link STANDARD_MODEL_ALIASES | standard alias}
 * that `inference.aliases` doesn't define, falls back to `defaultModel`.
 * The (possibly defaulted) ref is then looked up once in `aliases` —
 * exact match, single level — and the result goes through the
 * provider-prefix logic: a `/`-head that names an enabled provider
 * selects it, anything else is a bare id under the default provider.
 *
 * @param modelRef Alias, bare id, or `<provider>/<id>`.
 * @param cat The provider catalogue to resolve against.
 * @returns The resolved provider / model id, plus the alias used, if any.
 */
export function resolveModelRef(
    modelRef: string | undefined,
    cat: ModelRefCatalogue,
): ResolvedModelRef {
    const isUnconfiguredStandardAlias =
        modelRef !== undefined &&
        STANDARD_MODEL_ALIASES.includes(modelRef) &&
        !Object.hasOwn(cat.aliases, modelRef);
    const requestedRef =
        modelRef === undefined || modelRef.length === 0 || isUnconfiguredStandardAlias
            ? cat.defaultModel
            : modelRef;
    const aliasTarget = Object.hasOwn(cat.aliases, requestedRef)
        ? cat.aliases[requestedRef]
        : undefined;
    const alias = aliasTarget === undefined ? undefined : requestedRef;
    const ref = aliasTarget ?? requestedRef;
    const slashIdx = ref.indexOf("/");
    if (slashIdx > 0) {
        const head = ref.slice(0, slashIdx);
        if (cat.npmPackages[head] !== undefined) {
            return { provider: head, modelId: ref.slice(slashIdx + 1), alias };
        }
    }
    return { provider: cat.defaultProvider, modelId: ref, alias };
}
