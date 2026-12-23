import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { type ProviderCatalogue, resolveModelRef } from "./ModelFactory.js";

const catalogue: ProviderCatalogue = {
    bastionUrl: "http://bastion",
    bastionToken: "tok",
    defaultProvider: "featherless",
    defaultModel: "workhorse",
    npmPackages: {
        featherless: "@ai-sdk/openai-compatible",
        openai: "@ai-sdk/openai",
    },
    aliases: {
        fast: "deepseek-ai/DeepSeek-V4-Flash",
        workhorse: "zai-org/GLM-5.1",
        smart: "openai/gpt-5",
    },
};

describe("resolveModelRef — aliases", () => {
    it("resolves an alias to a bare model id under the default provider", () => {
        assert.deepEqual(resolveModelRef("fast", catalogue), {
            provider: "featherless",
            modelId: "deepseek-ai/DeepSeek-V4-Flash",
            alias: "fast",
        });
    });

    it("resolves an alias to a provider-prefixed model ref", () => {
        assert.deepEqual(resolveModelRef("smart", catalogue), {
            provider: "openai",
            modelId: "gpt-5",
            alias: "smart",
        });
    });

    it("resolves an alias used as defaultModel when the handler omits model", () => {
        assert.deepEqual(resolveModelRef(undefined, catalogue), {
            provider: "featherless",
            modelId: "zai-org/GLM-5.1",
            alias: "workhorse",
        });
        assert.deepEqual(resolveModelRef("", catalogue), resolveModelRef(undefined, catalogue));
    });

    it("passes an unknown name through as a bare model id", () => {
        assert.deepEqual(resolveModelRef("speedy", catalogue), {
            provider: "featherless",
            modelId: "speedy",
            alias: undefined,
        });
    });

    it("leaves non-alias refs unaffected", () => {
        assert.deepEqual(resolveModelRef("openai/gpt-4o-mini", catalogue), {
            provider: "openai",
            modelId: "gpt-4o-mini",
            alias: undefined,
        });
        assert.deepEqual(resolveModelRef("zai-org/GLM-5.1", catalogue), {
            provider: "featherless",
            modelId: "zai-org/GLM-5.1",
            alias: undefined,
        });
    });

    it("does not resolve inherited object keys as aliases", () => {
        assert.equal(resolveModelRef("toString", catalogue).alias, undefined);
    });

    it("falls back to defaultModel for an unconfigured standard alias", () => {
        const withoutAliases: ProviderCatalogue = {
            ...catalogue,
            defaultModel: "zai-org/GLM-5.1",
            aliases: {},
        };
        for (const name of ["fast", "smart"]) {
            assert.deepEqual(resolveModelRef(name, withoutAliases), {
                provider: "featherless",
                modelId: "zai-org/GLM-5.1",
                alias: undefined,
            });
        }
        // A non-standard unknown name is still a bare model id.
        assert.equal(resolveModelRef("speedy", withoutAliases).modelId, "speedy");
    });
});

describe("resolveModelRef — reasoning suffix", () => {
    const withDeepAlias: ProviderCatalogue = {
        ...catalogue,
        aliases: { ...catalogue.aliases, deep: "openai/gpt-5@medium" },
    };

    it("splits the level off bare and provider-prefixed ids", () => {
        assert.deepEqual(resolveModelRef("zai-org/GLM-5.1@High", catalogue), {
            provider: "featherless",
            modelId: "zai-org/GLM-5.1",
            alias: undefined,
            reasoning: "high",
        });
        assert.deepEqual(resolveModelRef("openai/gpt-5@low", catalogue), {
            provider: "openai",
            modelId: "gpt-5",
            alias: undefined,
            reasoning: "low",
        });
    });

    it("applies a suffix to an alias", () => {
        assert.deepEqual(resolveModelRef("smart@xhigh", catalogue), {
            provider: "openai",
            modelId: "gpt-5",
            alias: "smart",
            reasoning: "xhigh",
        });
    });

    it("takes the alias target's level unless the caller overrides it", () => {
        assert.equal(resolveModelRef("deep", withDeepAlias).reasoning, "medium");
        assert.equal(resolveModelRef("deep", withDeepAlias).modelId, "gpt-5");
        assert.equal(resolveModelRef("deep@none", withDeepAlias).reasoning, "none");
    });

    it("applies a suffix to an unconfigured standard alias", () => {
        const withoutAliases: ProviderCatalogue = {
            ...catalogue,
            defaultModel: "zai-org/GLM-5.1",
            aliases: {},
        };
        assert.deepEqual(resolveModelRef("fast@low", withoutAliases), {
            provider: "featherless",
            modelId: "zai-org/GLM-5.1",
            alias: undefined,
            reasoning: "low",
        });
    });

    it("leaves @-parts that are no level in the model id", () => {
        assert.equal(resolveModelRef("gpt-5.4@eu", catalogue).modelId, "gpt-5.4@eu");
        assert.equal(resolveModelRef("gpt-5.4@eu", catalogue).reasoning, undefined);
        assert.equal(resolveModelRef("gpt-5.4@eu@high", catalogue).modelId, "gpt-5.4@eu");
        assert.equal(resolveModelRef("@cf/meta/llama", catalogue).modelId, "@cf/meta/llama");
    });
});
