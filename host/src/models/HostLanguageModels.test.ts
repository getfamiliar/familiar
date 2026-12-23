import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HostConfigService } from "../utils/ConfigService.js";
import { buildHostLanguageModel, type HostLanguageModelDeps } from "./HostLanguageModels.js";

/** Config file with the inference keys the builder reads. */
function configWith(yaml: string): HostConfigService {
    const dir = mkdtempSync(path.join(tmpdir(), "host-llm-"));
    const file = path.join(dir, "config.yml");
    writeFileSync(file, yaml);
    return new HostConfigService(file);
}

/** Deps with two providers (deepseek via openai-compatible, openai native). */
function deps(
    config: HostConfigService,
    packages: Record<string, string | undefined>,
): HostLanguageModelDeps {
    return {
        config,
        listProviders: async () => Object.keys(packages),
        npmPackageOf: async (provider) => packages[provider],
        bastion: () => ({ baseUrl: "http://127.0.0.1:8788/", token: "tok" }),
    };
}

const CONFIG = `inference:
  defaultProvider: deepseek
  defaultModel: deepseek-v4-flash
  aliases:
    smart: deepseek/deepseek-v4-pro
    vision: openai/gpt-5-mini
`;

describe("buildHostLanguageModel", () => {
    it("resolves an alias to its provider and model", async () => {
        const built = await buildHostLanguageModel(
            "smart",
            deps(configWith(CONFIG), {
                deepseek: "@ai-sdk/openai-compatible",
                openai: "@ai-sdk/openai",
            }),
        );
        assert.equal(built.label, "deepseek/deepseek-v4-pro");
        assert.equal(built.alias, "smart");
        assert.equal(built.model.modelId, "deepseek-v4-pro");
    });

    it("carries a reasoning suffix into label and result, not into the model id", async () => {
        const built = await buildHostLanguageModel(
            "smart@High",
            deps(configWith(CONFIG), { deepseek: "@ai-sdk/openai-compatible" }),
        );
        assert.equal(built.label, "deepseek/deepseek-v4-pro@high");
        assert.equal(built.reasoning, "high");
        assert.equal(built.modelId, "deepseek-v4-pro");
        assert.equal(built.model.modelId, "deepseek-v4-pro");
    });

    it("falls back to the default model for an unconfigured standard alias", async () => {
        const built = await buildHostLanguageModel(
            "fast",
            deps(configWith(CONFIG), { deepseek: "@ai-sdk/openai-compatible" }),
        );
        assert.equal(built.label, "deepseek/deepseek-v4-flash");
    });

    it("uses the bastion route of the provider", async () => {
        const built = await buildHostLanguageModel(
            "vision",
            deps(configWith(CONFIG), {
                deepseek: "@ai-sdk/openai-compatible",
                openai: "@ai-sdk/openai",
            }),
        );
        assert.equal(built.provider, "openai");
        assert.equal(built.model.provider.startsWith("openai"), true);
    });

    it("refuses when the resolved provider has no key", async () => {
        await assert.rejects(
            buildHostLanguageModel("fast", deps(configWith(CONFIG), { openai: "@ai-sdk/openai" })),
            /no API key/,
        );
    });

    it("refuses an unsupported npm package", async () => {
        await assert.rejects(
            buildHostLanguageModel(
                undefined,
                deps(configWith(CONFIG), { deepseek: "@ai-sdk/unknown" }),
            ),
            /don't support/,
        );
    });
});
