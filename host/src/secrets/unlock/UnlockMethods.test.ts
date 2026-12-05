import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FileDekCache, isOnTmpfs } from "./FileDekCache.js";
import { KernelKeyringCache } from "./KernelKeyringCache.js";
import { runCommand } from "./RunCommand.js";
import { parseSystemdVersion, SystemdCredsSealer } from "./SystemdCredsSealer.js";

const MOUNTS = [
    "/dev/sda1 / ext4 rw 0 0",
    "tmpfs /run tmpfs rw 0 0",
    "tmpfs /run/user/1000 tmpfs rw 0 0",
    "/dev/sdb1 /run/user/1000/odd ext4 rw 0 0",
].join("\n");

describe("isOnTmpfs", () => {
    it("uses the longest covering mount point", () => {
        assert.equal(isOnTmpfs("/run/user/1000", MOUNTS), true);
        assert.equal(isOnTmpfs("/run/user/1000/familiar", MOUNTS), true);
        assert.equal(isOnTmpfs("/run/user/1000/odd/x", MOUNTS), false);
        assert.equal(isOnTmpfs("/home/user", MOUNTS), false);
        assert.equal(
            isOnTmpfs("/running", MOUNTS),
            false,
            "a prefix of a path segment doesn't count",
        );
    });
});

describe("parseSystemdVersion", () => {
    it("reads the major version", () => {
        assert.equal(parseSystemdVersion("systemd 257 (257.9-1~deb13u1)\n+PAM +AUDIT"), 257);
        assert.equal(parseSystemdVersion("garbage"), null);
    });
});

describe("FileDekCache", () => {
    it("stores the key with mode 0600 and warns about loose modes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "familiar-keyfile-"));
        try {
            const warnings: string[] = [];
            const path = join(dir, "config", "secrets.key");
            const cache = new FileDekCache({
                id: "keyfile",
                path,
                onLooseMode: (message) => warnings.push(message),
            });
            assert.equal(await cache.probe(), true);
            assert.equal(await cache.get(), null);
            const key = new Uint8Array(32).fill(5);
            await cache.put(key);
            assert.equal(statSync(path).mode & 0o777, 0o600);
            assert.deepEqual(await cache.get(), key);
            chmodSync(path, 0o644);
            await cache.get();
            assert.equal(warnings.length, 1);
            writeFileSync(path, "c2hvcnQ=\n");
            await assert.rejects(cache.get(), /32-byte/);
            await cache.clear();
            assert.equal(await cache.get(), null);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

/** @returns Whether `binary` can be started. */
async function hasBinary(binary: string, versionArg: string): Promise<boolean> {
    return (await runCommand(binary, [versionArg])).code !== null;
}

describe("system methods (real binaries)", async () => {
    const hasSystemdCreds = await hasBinary("systemd-creds", "--version");
    const hasKeyctl = await hasBinary("keyctl", "--version");

    it("systemd-creds probes without throwing", {
        skip: !hasSystemdCreds && "systemd-creds not installed",
    }, async () => {
        const result = await new SystemdCredsSealer("host").probe();
        assert.equal(typeof result, "boolean");
    });

    it("keyctl round-trips through the user keyring", {
        skip: !hasKeyctl && "keyctl not installed",
    }, async () => {
        const cache = new KernelKeyringCache(`test-${process.pid}`);
        if (!(await cache.probe())) {
            return; // no usable keyring in this session
        }
        const key = new Uint8Array(32).fill(9);
        await cache.put(key);
        assert.deepEqual(await cache.get(), key);
        await cache.clear();
        assert.equal(await cache.get(), null);
    });
});
