import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SecretApproval, SecretInfo } from "@getfamiliar/shared";
import { groupSecretListing } from "./SecretListing.js";

/** @returns A secret info with approval `never` unless given. */
function info(name: string, approval: SecretApproval = "never"): SecretInfo {
    return { name, approval };
}

const SECRETS = [
    info("inference/keys/openai"),
    info("telegram/bot-token"),
    info("whatsapp/user/creds"),
    info("whatsapp/user/keys/pre-key/MQ"),
    info("whatsapp/user/keys/pre-key/Mg"),
    info("whatsapp/user/keys/session/YQ", "always"),
];

describe("groupSecretListing", () => {
    it("keeps names up to three levels and collapses deeper ones into their folder", () => {
        assert.deepEqual(groupSecretListing(SECRETS, undefined), [
            { kind: "secret", info: SECRETS[0] },
            { kind: "secret", info: SECRETS[1] },
            { kind: "secret", info: SECRETS[2] },
            { kind: "folder", folder: "whatsapp/user/keys/", count: 3, approval: "mixed" },
        ]);
    });

    it("opens a folder one level at a time when the prefix reaches it", () => {
        const keys = SECRETS.slice(3);
        assert.deepEqual(groupSecretListing(keys, "whatsapp/user/keys/"), [
            {
                kind: "folder",
                folder: "whatsapp/user/keys/pre-key/",
                count: 2,
                approval: "never",
            },
            {
                kind: "folder",
                folder: "whatsapp/user/keys/session/",
                count: 1,
                approval: "always",
            },
        ]);
        assert.deepEqual(
            groupSecretListing(keys.slice(0, 2), "whatsapp/user/keys/pre-key/"),
            keys.slice(0, 2).map((secret) => ({ kind: "secret", info: secret })),
        );
    });

    it("groups at the default depth for a shallow prefix", () => {
        assert.deepEqual(groupSecretListing(SECRETS.slice(2), "whatsapp/"), [
            { kind: "secret", info: SECRETS[2] },
            { kind: "folder", folder: "whatsapp/user/keys/", count: 3, approval: "mixed" },
        ]);
    });
});
