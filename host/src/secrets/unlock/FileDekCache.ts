import { randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DekCache, DekCacheId } from "./DekMethods.js";

/** File mode of a file holding the data key. */
const KEY_FILE_MODE = 0o600;

/**
 * Keeps the raw data key, base64-encoded, in a mode-0600 file. Backs two
 * methods: the key file `config/secrets.key` (`keyfile`, modes `auto`
 * fallback and `none`) and the tmpfs file under `$XDG_RUNTIME_DIR`
 * (`runtime-file`, mode `reboot`).
 */
export class FileDekCache implements DekCache {
    readonly id: DekCacheId;
    readonly location: string;
    private readonly isUsable: () => boolean;
    private readonly onLooseMode: (message: string) => void;

    /**
     * @param options.id `keyfile` or `runtime-file`.
     * @param options.path Absolute file path.
     * @param options.isUsable Extra precondition of the probe (e.g. "is tmpfs"); defaults to always.
     * @param options.onLooseMode Called when the file is readable by group or others.
     */
    constructor(options: {
        readonly id: "keyfile" | "runtime-file";
        readonly path: string;
        readonly isUsable?: () => boolean;
        readonly onLooseMode?: (message: string) => void;
    }) {
        this.id = options.id;
        this.location = options.path;
        this.isUsable = options.isUsable ?? (() => true);
        this.onLooseMode = options.onLooseMode ?? (() => {});
    }

    async probe(): Promise<boolean> {
        if (!this.isUsable()) {
            return false;
        }
        const probePath = `${this.location}.probe`;
        try {
            const sample = randomBytes(32);
            writeKeyFile(probePath, sample);
            const readBack = Buffer.from(readFileSync(probePath, "utf8").trim(), "base64");
            return readBack.equals(sample);
        } catch {
            return false;
        } finally {
            removeIfExists(probePath);
        }
    }

    async put(dataKey: Uint8Array): Promise<void> {
        writeKeyFile(this.location, Buffer.from(dataKey));
    }

    async get(): Promise<Uint8Array | null> {
        if (!existsSync(this.location)) {
            return null;
        }
        const mode = statSync(this.location).mode & 0o777;
        if ((mode & 0o077) !== 0) {
            this.onLooseMode(
                `${this.location} is accessible by other users (mode ${mode.toString(8)}); run "chmod 600 ${this.location}".`,
            );
        }
        const bytes = Buffer.from(readFileSync(this.location, "utf8").trim(), "base64");
        if (bytes.length !== 32) {
            throw new Error(`${this.location} does not contain a 32-byte data key.`);
        }
        return new Uint8Array(bytes);
    }

    async clear(): Promise<void> {
        removeIfExists(this.location);
    }
}

/** Write `bytes` base64-encoded to `path` atomically with mode 0600. */
function writeKeyFile(path: string, bytes: Buffer): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.tmp-${process.pid}`;
    writeFileSync(temporary, `${bytes.toString("base64")}\n`, { mode: KEY_FILE_MODE });
    chmodSync(temporary, KEY_FILE_MODE);
    renameSync(temporary, path);
}

/** Delete `path`, ignoring a missing file. */
function removeIfExists(path: string): void {
    try {
        unlinkSync(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }
}

/**
 * Whether `path` lies on a tmpfs mount, judged by the longest matching
 * mount point in `/proc/mounts`.
 *
 * @param path Absolute path.
 * @param mountsText Contents of `/proc/mounts` (injectable for tests).
 * @returns `true` only when the covering mount is `tmpfs`.
 */
export function isOnTmpfs(path: string, mountsText?: string): boolean {
    let text = mountsText;
    if (text === undefined) {
        try {
            text = readFileSync("/proc/mounts", "utf8");
        } catch {
            return false;
        }
    }
    let best: { mountPoint: string; fsType: string } | null = null;
    for (const line of text.split("\n")) {
        const [, mountPoint, fsType] = line.split(" ");
        if (mountPoint === undefined || fsType === undefined) {
            continue;
        }
        const decoded = mountPoint.replace(/\\040/g, " ");
        const covers = decoded === "/" || path === decoded || path.startsWith(`${decoded}/`);
        if (covers && (best === null || decoded.length > best.mountPoint.length)) {
            best = { mountPoint: decoded, fsType };
        }
    }
    return best?.fsType === "tmpfs";
}
