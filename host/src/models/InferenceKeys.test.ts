import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { PluginSecrets } from "@getfamiliar/shared";
import { defaultProviderError, listInferenceProviderKeys } from "./InferenceKeys.js";

describe("InferenceKeys", () => {
    it("lists providers directly under inference/keys/", async () => {
        const secrets = {
            list: async () => [
                { name: "inference/keys/openai", approval: "never" },
                { name: "inference/keys/featherless", approval: "never" },
                { name: "inference/keys/nested/x", approval: "never" },
            ],
        } as unknown as PluginSecrets;
        assert.deepEqual(await listInferenceProviderKeys(secrets), ["featherless", "openai"]);
    });

    it("names the secret to set when the default provider has no key", () => {
        assert.equal(defaultProviderError("openai", ["openai"]), null);
        assert.match(
            defaultProviderError("deepseek", ["openai"]) ?? "",
            /familiar secrets set inference\/keys\/deepseek/,
        );
    });
});
