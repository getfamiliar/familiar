import type { PluginSecrets } from "@getfamiliar/shared";

/**
 * Secret-store prefix of the LLM API keys. The key of provider `<id>`
 * lives at `inference/keys/<id>` (e.g. `inference/keys/openai`); the set
 * of such secrets is the set of configured providers.
 */
export const INFERENCE_KEY_PREFIX = "inference/keys/";

/**
 * @param providerKey Provider id, e.g. `featherless`.
 * @returns The secret name holding its API key.
 */
export function inferenceKeyName(providerKey: string): string {
    return `${INFERENCE_KEY_PREFIX}${providerKey}`;
}

/**
 * List the configured inference providers: every secret directly under
 * {@link INFERENCE_KEY_PREFIX} (deeper names are ignored).
 *
 * @param secrets A host-scoped secrets facade.
 * @returns Provider ids, sorted.
 */
export async function listInferenceProviderKeys(secrets: PluginSecrets): Promise<string[]> {
    const infos = await secrets.list(INFERENCE_KEY_PREFIX);
    return infos
        .map((info) => info.name.slice(INFERENCE_KEY_PREFIX.length))
        .filter((key) => key.length > 0 && !key.includes("/"))
        .sort();
}

/**
 * Check `inference.defaultProvider` against the providers that have a key.
 *
 * @param defaultProvider The configured default provider.
 * @param providerKeys Providers with a key in the secret store.
 * @returns An error message, or `null` when fine.
 */
export function defaultProviderError(
    defaultProvider: string,
    providerKeys: readonly string[],
): string | null {
    if (providerKeys.includes(defaultProvider)) {
        return null;
    }
    return `inference.defaultProvider "${defaultProvider}" has no API key in the secret store — set it with "familiar secrets set ${inferenceKeyName(defaultProvider)}"`;
}
