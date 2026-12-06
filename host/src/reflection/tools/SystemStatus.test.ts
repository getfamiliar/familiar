import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VaultStatus } from "../../secrets/SecretVault.js";
import { describeUnlockMethod } from "../../secrets/unlock/DekMethods.js";
import { formatSecretStoreRows } from "./SystemStatus.js";

const UNLOCKED_TPM: VaultStatus = {
    mode: "auto",
    method: "systemd-creds-tpm2",
    isUnlocked: true,
    lockedReason: null,
    isAwaitingPassphrase: false,
    recoveryKeyCount: 2,
    secretCount: 14,
};

describe("formatSecretStoreRows", () => {
    it("names mode and method in plain language with the counts", () => {
        assert.deepEqual(formatSecretStoreRows(UNLOCKED_TPM), [
            "| Secret store | mode auto — TPM 2.0 via systemd-creds (key bound to this machine's TPM), unlocked |",
            "| Secrets | 14 stored |",
            "| Recovery keys | 2 |",
        ]);
    });

    it("says why a store is locked and warns about missing recovery keys", () => {
        const rows = formatSecretStoreRows({
            ...UNLOCKED_TPM,
            mode: "reboot",
            method: "keyring",
            isUnlocked: false,
            lockedReason: "waiting for the passphrase",
            recoveryKeyCount: 0,
        });
        assert.match(
            rows[0] ?? "",
            /mode reboot — kernel keyring .*, locked: waiting for the passphrase/,
        );
        assert.match(rows[2] ?? "", /\| Recovery keys \| none — /);
    });
});

describe("describeUnlockMethod", () => {
    it("explains known ids, keeps unknown ones and handles an uninitialized store", () => {
        assert.match(describeUnlockMethod("keyfile"), /config\/secrets\.key/);
        assert.equal(describeUnlockMethod("future-method"), "future-method");
        assert.equal(describeUnlockMethod(null), "not initialized yet");
    });
});
