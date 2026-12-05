import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { isPostgresPasswordKey, MASKED_SECRET_VALUE, maskPostgresPassword } from "./SecretKeys.js";

describe("maskPostgresPassword", () => {
    it("masks only the Postgres password, at any read depth", () => {
        const root = {
            core: { postgresPassword: "pw", defaultChatChannel: "cli" },
            telegram: { authorizedUserId: 42 },
        };
        assert.deepEqual(maskPostgresPassword(root, ""), {
            core: { postgresPassword: MASKED_SECRET_VALUE, defaultChatChannel: "cli" },
            telegram: { authorizedUserId: 42 },
        });
        assert.deepEqual(maskPostgresPassword(root.core, "core"), {
            postgresPassword: MASKED_SECRET_VALUE,
            defaultChatChannel: "cli",
        });
        assert.equal(maskPostgresPassword("pw", "core.postgresPassword"), MASKED_SECRET_VALUE);
        assert.equal(maskPostgresPassword("", "core.postgresPassword"), null);
        assert.equal(maskPostgresPassword("x", "mail.apiKeyish"), "x");
    });

    it("recognizes only the exact key", () => {
        assert.equal(isPostgresPasswordKey("core.postgresPassword"), true);
        assert.equal(isPostgresPasswordKey("telegram.botToken"), false);
    });
});
