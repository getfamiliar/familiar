import { randomBytes } from "node:crypto";
import type { HostSealer, HostSealerId } from "./DekMethods.js";
import { runCommand } from "./RunCommand.js";

/** `systemd-creds --user` needs systemd 256 or newer. */
const MIN_SYSTEMD_VERSION = 256;

/** Credential name bound into the sealed blob. */
const CREDENTIAL_NAME = "familiar-dek";

/**
 * Parse the major version from `systemd-creds --version` (`systemd 257 (257.9-1)`).
 *
 * @returns The version, or `null` when the output has no recognizable version.
 */
export function parseSystemdVersion(output: string): number | null {
    const match = /systemd\s+(\d+)/.exec(output);
    return match?.[1] === undefined ? null : Number(match[1]);
}

/**
 * Seals the data key with `systemd-creds --user`, bound to the TPM plus
 * the host key (`host+tpm2`) or to the host key alone (`host`). The
 * sealed blob lives in the database; it only unseals on this machine
 * (and, with TPM, only with this TPM).
 */
export class SystemdCredsSealer implements HostSealer {
    readonly id: HostSealerId;
    private readonly withKey: "host+tpm2" | "host";

    /** @param variant `tpm2` for `host+tpm2`, `host` for the host key only. */
    constructor(variant: "tpm2" | "host") {
        this.id = variant === "tpm2" ? "systemd-creds-tpm2" : "systemd-creds-host";
        this.withKey = variant === "tpm2" ? "host+tpm2" : "host";
    }

    async probe(): Promise<boolean> {
        const version = await runCommand("systemd-creds", ["--version"]);
        if (version.code !== 0) {
            return false;
        }
        const major = parseSystemdVersion(version.stdout.toString("utf8"));
        if (major === null || major < MIN_SYSTEMD_VERSION) {
            return false;
        }
        try {
            const sample = new Uint8Array(randomBytes(32));
            const roundTrip = await this.unseal(await this.seal(sample));
            return Buffer.from(roundTrip).equals(Buffer.from(sample));
        } catch {
            return false;
        }
    }

    async seal(dataKey: Uint8Array): Promise<Uint8Array> {
        const result = await runCommand(
            "systemd-creds",
            [
                "--user",
                "encrypt",
                `--name=${CREDENTIAL_NAME}`,
                `--with-key=${this.withKey}`,
                "-",
                "-",
            ],
            dataKey,
        );
        if (result.code !== 0 || result.stdout.length === 0) {
            throw new Error(
                `systemd-creds encrypt (${this.withKey}) failed: ${result.stderr || `exit ${result.code}`}`,
            );
        }
        return new Uint8Array(result.stdout);
    }

    async unseal(blob: Uint8Array): Promise<Uint8Array> {
        const result = await runCommand(
            "systemd-creds",
            ["--user", "decrypt", `--name=${CREDENTIAL_NAME}`, "-", "-"],
            blob,
        );
        if (result.code !== 0) {
            throw new Error(
                `systemd-creds decrypt (${this.withKey}) failed: ${result.stderr || `exit ${result.code}`}`,
            );
        }
        return new Uint8Array(result.stdout);
    }
}
