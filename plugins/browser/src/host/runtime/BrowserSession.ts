import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ClientLLM, Stagehand, StagehandBrowser } from "@browserbasehq/stagehand";
import {
    dockerCapture,
    dockerExec,
    ensureNetwork,
    isContainerRunning,
    type Logger,
    removeContainer,
} from "@getfamiliar/shared";
import type { StagehandLogLevel } from "../BrowserConfig.js";
import { EGRESS_PORT } from "../egress/EgressProxy.js";
import { CdpGateway, CONTAINER_CDP_PORT } from "./CdpGateway.js";
import { RawCdp } from "./RawCdp.js";
import { TargetPersona } from "./TargetPersona.js";

/** Bridge network with internet access; only the egress sidecars join it. */
export const BROWSER_NETWORK_NAME = "familiar-browser";
/** Egress-less network of the browser containers. */
export const BROWSER_INTERNAL_NETWORK_NAME = "familiar-browser-internal";
/** Name prefix of every container this plugin starts. */
export const BROWSER_CONTAINER_PREFIX = "familiar-browser-";
/** Where the image carries the Stagehand engine extension. */
export const CONTAINER_STAGEHAND_EXTENSION_DIR = "/opt/extensions/stagehand";
/** Node image of the egress sidecar (same digest as the agent image's base). */
export const EGRESS_NODE_IMAGE =
    "node:24-slim@sha256:242549cd46785b480c832479a730f4f2a20865d61ea2e404fdb2a5c3d3b73ecf";

/**
 * Hosts the browser itself needs regardless of the automation: the
 * Consent-O-Matic rule lists. Named explicitly (no pattern).
 */
export const INFRASTRUCTURE_HOSTS: readonly string[] = ["raw.githubusercontent.com"];

/**
 * Hosts Chromium still contacts on its own despite policy and flags
 * (spike E6). Blocked in runs (not allowlisted); left out of the
 * recorded domain list.
 */
export const CHROMIUM_BACKGROUND_HOSTS: readonly string[] = [
    "accounts.google.com",
    "clients2.google.com",
    "update.googleapis.com",
    "passwordsleakcheck-pa.googleapis.com",
];

// Stagehand reads this once at import; the browser resolves the path, so
// it must name the copy inside the container (set before the lazy import).
process.env.STAGEHAND_EXTENSION_DIRECTORY_PATH = CONTAINER_STAGEHAND_EXTENSION_DIR;

/** One decision of the egress proxy. */
export interface EgressDecision {
    readonly ts: string;
    readonly kind: string;
    readonly host?: string;
    readonly port?: number;
    readonly allowed?: boolean;
    readonly reason?: string;
}

/** Settings for {@link BrowserSession.start}. */
export interface BrowserSessionOptions {
    /** Short unique id; container names derive from it. */
    readonly sessionId: string;
    /** Docker image of the browser (local tag). */
    readonly image: string;
    /** Absolute path of `seccomp-chromium.json`. */
    readonly seccompProfile: string;
    /** Absolute path of the compiled egress proxy script. */
    readonly egressScript: string;
    /** Host folder mounted as Chromium's profile. */
    readonly profileDir: string;
    /** Host folder mounted as `/downloads` (created fresh before start). */
    readonly downloadsDir: string;
    /** Egress allowlist (`["*"]` while recording). Infrastructure hosts are added. */
    readonly allowedHosts: readonly string[];
    /** Also apply Stagehand's in-browser domain policy (runs, not recordings). */
    readonly enforceDomainPolicy: boolean;
    /** Container memory limit. */
    readonly memoryLimitMb: number;
    readonly width?: number;
    readonly height?: number;
    readonly locale?: string;
    readonly timeZone?: string;
    /** Stagehand's wait for a quiet page around each action. */
    readonly domSettleTimeoutMs: number;
    /** Stagehand's own stderr logging. */
    readonly stagehandLogLevel: StagehandLogLevel;
    readonly log: Logger;
}

/**
 * One browser for one run or recording: egress proxy sidecar + browser
 * container on an internal network, the token-checked CDP gateway in
 * front of it, a raw CDP client (screencast, downloads, hit tests) and
 * the attached Stagehand handle. Close it in every path.
 */
export class BrowserSession {
    private stagehand: Stagehand | undefined;
    private closed = false;
    private domainPolicyApplied = false;

    private constructor(
        readonly options: BrowserSessionOptions,
        readonly browserContainer: string,
        readonly proxyContainer: string,
        readonly gateway: CdpGateway,
        readonly cdp: RawCdp,
        readonly handle: StagehandBrowser,
        readonly startupMs: number,
        private readonly persona: TargetPersona,
    ) {}

    /**
     * Start containers, gateway and Stagehand connection.
     *
     * @param options Session settings.
     * @returns The running session.
     * @throws If any part fails to come up; partial state is torn down.
     */
    static async start(options: BrowserSessionOptions): Promise<BrowserSession> {
        const started = Date.now();
        const browserContainer = `${BROWSER_CONTAINER_PREFIX}${options.sessionId}`;
        const proxyContainer = `${BROWSER_CONTAINER_PREFIX}egress-${options.sessionId}`;
        let gateway: CdpGateway | undefined;
        let cdp: RawCdp | undefined;
        try {
            await ensureNetwork(BROWSER_INTERNAL_NETWORK_NAME, { internal: true });
            await ensureNetwork(BROWSER_NETWORK_NAME);
            await startEgressProxy(proxyContainer, options);
            await startBrowserContainer(browserContainer, proxyContainer, options);
            gateway = new CdpGateway(browserContainer);
            await gateway.listen();
            const version = (await (
                await fetch(`${gateway.baseUrl}/json/version`, { headers: gateway.headers })
            ).json()) as {
                webSocketDebuggerUrl: string;
            };
            cdp = await RawCdp.connect(version.webSocketDebuggerUrl, gateway.headers);
            await closeExtensionPages(cdp);
            await cdp.send("Browser.setDownloadBehavior", {
                behavior: "allowAndName",
                downloadPath: "/downloads",
                eventsEnabled: true,
            });
            const persona = await TargetPersona.start(cdp, options.log);
            const { localBrowser } = await import("@browserbasehq/stagehand");
            const handle = await localBrowser.connect({
                cdpUrl: gateway.baseUrl,
                headers: gateway.headers,
                extensionCdpUrl: await gateway.internalBrowserWsUrl(),
            });
            return new BrowserSession(
                options,
                browserContainer,
                proxyContainer,
                gateway,
                cdp,
                handle,
                Date.now() - started,
                persona,
            );
        } catch (error) {
            cdp?.close();
            await gateway?.close().catch(() => undefined);
            await removeContainer(browserContainer);
            await removeContainer(proxyContainer);
            throw error;
        }
    }

    /**
     * Attach a Stagehand instance with the given model. A previous
     * instance is closed first: the extension accepts one client per
     * browser, and a model switch reuses the handle.
     *
     * @param llm Model bridge for Stagehand's own inference.
     * @param selfHeal Let a failing recorded action re-infer once.
     * @returns The instance.
     */
    async useStagehand(llm: ClientLLM, selfHeal: boolean): Promise<Stagehand> {
        if (this.stagehand) {
            await this.stagehand.close().catch(() => undefined);
        }
        const { Stagehand } = await import("@browserbasehq/stagehand");
        this.stagehand = await Stagehand.create({
            browser: this.handle,
            model: llm,
            cache: false,
            selfHeal,
            domSettleTimeoutMs: this.options.domSettleTimeoutMs,
            // Stagehand logs every failed CDP call as ERROR, also the ones it
            // expects and handles (frame-owner probes while snapshotting
            // iframes). Real failures reach us as errors / act results.
            logging: { level: this.options.stagehandLogLevel },
        } as Parameters<typeof Stagehand.create>[0]);
        // The browser context exists only once an instance is attached; the
        // policy lives in the extension, so setting it once per session is
        // enough — before the first navigation, which needs an instance.
        if (this.options.enforceDomainPolicy && !this.domainPolicyApplied) {
            await this.handle.context.setDomainPolicy({
                allowedDomains: [...this.options.allowedHosts, ...INFRASTRUCTURE_HOSTS],
            });
            this.domainPolicyApplied = true;
        }
        return this.stagehand;
    }

    /**
     * The egress proxy's decisions so far (visited / blocked hosts).
     *
     * @returns Parsed log lines.
     */
    async egressLog(): Promise<EgressDecision[]> {
        const output = await new Promise<string>((resolve) => {
            const proc = spawn("docker", ["logs", this.proxyContainer], {
                stdio: ["ignore", "pipe", "ignore"],
            });
            let out = "";
            proc.stdout.on("data", (chunk: Buffer) => {
                out += chunk.toString();
            });
            proc.on("close", () => resolve(out));
            proc.on("error", () => resolve(""));
        });
        return output
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .flatMap((line) => {
                try {
                    return [JSON.parse(line) as EgressDecision];
                } catch {
                    return [];
                }
            });
    }

    /**
     * Tear down: Stagehand, CDP, gateway, containers. Idempotent.
     */
    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        await this.stagehand?.close().catch(() => undefined);
        this.persona.stop();
        await this.shutDownBrowser();
        this.cdp.close();
        await this.gateway.close().catch(() => undefined);
        await removeContainer(this.browserContainer);
        await removeContainer(this.proxyContainer);
    }

    /**
     * Let Chromium quit on its own before the container is removed: it
     * writes cookies (fresh logins) to the profile lazily, and `docker rm
     * -f` kills it without that. Chromium is the container's main process,
     * so the container stops when it has quit. Failures are logged; the
     * forced removal afterwards runs in any case.
     */
    private async shutDownBrowser(): Promise<void> {
        const name = this.browserContainer;
        try {
            // The answer may never come: the connection drops as Chromium quits.
            await Promise.race([
                this.cdp.send("Browser.close").catch(() => undefined),
                sleep(BROWSER_CLOSE_ANSWER_MS),
            ]);
            const deadline = Date.now() + BROWSER_SHUTDOWN_TIMEOUT_MS;
            while (Date.now() < deadline) {
                if (!(await isContainerRunning(name))) {
                    return;
                }
                await sleep(200);
            }
            this.options.log.warn(
                `browser session ${this.options.sessionId}: Chromium in ${name} did not quit within ${BROWSER_SHUTDOWN_TIMEOUT_MS / 1000} s; removing the container anyway (recent cookies may be lost)`,
            );
        } catch (error) {
            this.options.log.warn(
                `browser session ${this.options.sessionId}: graceful shutdown of Chromium in ${name} failed, removing the container anyway: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}

/** How long {@link BrowserSession.close} waits for Chromium's answer to `Browser.close`. */
const BROWSER_CLOSE_ANSWER_MS = 2000;

/** How long {@link BrowserSession.close} waits for Chromium to quit and flush the profile. */
const BROWSER_SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * Wait.
 *
 * @param ms Milliseconds.
 * @returns When the time is up.
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start the egress proxy sidecar: internal network first, then the bridge.
 *
 * @param name Container name.
 * @param options Session options.
 */
async function startEgressProxy(name: string, options: BrowserSessionOptions): Promise<void> {
    await removeContainer(name);
    const allowed = options.allowedHosts.includes("*")
        ? ["*"]
        : [...options.allowedHosts, ...INFRASTRUCTURE_HOSTS];
    await dockerExec([
        "run",
        "-d",
        "--name",
        name,
        "--network",
        BROWSER_INTERNAL_NETWORK_NAME,
        "--read-only",
        "--user",
        "node",
        "--memory",
        "128m",
        "-e",
        `EGRESS_ALLOWED=${allowed.join(",")}`,
        "-v",
        `${options.egressScript}:/app/egress-proxy.mjs:ro`,
        EGRESS_NODE_IMAGE,
        "node",
        "/app/egress-proxy.mjs",
    ]);
    await dockerExec(["network", "connect", BROWSER_NETWORK_NAME, name]);
}

/**
 * Start the browser container and wait for CDP.
 *
 * @param name Container name.
 * @param proxy Egress proxy container name.
 * @param options Session options.
 * @throws If Chromium doesn't come up within 30 s.
 */
async function startBrowserContainer(
    name: string,
    proxy: string,
    options: BrowserSessionOptions,
): Promise<void> {
    await removeContainer(name);
    await fs.mkdir(options.profileDir, { recursive: true });
    // Created before the start: deleting a bind-mounted folder later leaves
    // the container writing into a dead directory (downloads cancel).
    await fs.rm(options.downloadsDir, { recursive: true, force: true });
    await fs.mkdir(options.downloadsDir, { recursive: true });
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    await dockerExec([
        "run",
        "-d",
        "--name",
        name,
        "--network",
        BROWSER_INTERNAL_NETWORK_NAME,
        "--shm-size=1g",
        "--memory",
        `${options.memoryLimitMb}m`,
        "--security-opt",
        `seccomp=${options.seccompProfile}`,
        "--user",
        `${uid}:${gid}`,
        "-v",
        `${options.profileDir}:/profile`,
        "-v",
        `${options.downloadsDir}:/downloads`,
        "-e",
        `SCREEN_WIDTH=${options.width ?? 1440}`,
        "-e",
        `SCREEN_HEIGHT=${options.height ?? 900}`,
        "-e",
        `BROWSER_LOCALE=${options.locale ?? "de-DE"}`,
        "-e",
        `TZ=${options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}`,
        options.image,
        `--proxy-server=http://${proxy}:${EGRESS_PORT}`,
    ]);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        const probe = await dockerCapture(["exec", name, "cdp-ready", String(CONTAINER_CDP_PORT)]);
        if (probe.code === 0) {
            return;
        }
        const state = await dockerCapture([
            "container",
            "inspect",
            "-f",
            "{{.State.Running}}",
            name,
        ]);
        if (state.code !== 0 || state.stdout.trim() !== "true") {
            throw new Error(
                `Browser container ${name} exited during startup:\n${await containerLogs(name)}`,
            );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
        `Browser container ${name}: Chromium did not answer within 30 s:\n${await containerLogs(name)}`,
    );
}

/**
 * Close extension pages (Consent-O-Matic opens its options on first start).
 *
 * @param cdp Browser client.
 */
async function closeExtensionPages(cdp: RawCdp): Promise<void> {
    const { targetInfos } = await cdp.send<{
        targetInfos: { targetId: string; type: string; url: string }[];
    }>("Target.getTargets");
    for (const target of targetInfos) {
        if (target.type === "page" && target.url.startsWith("chrome-extension://")) {
            await cdp
                .send("Target.closeTarget", { targetId: target.targetId })
                .catch(() => undefined);
        }
    }
}

/**
 * Last log lines of a container, for error messages.
 *
 * @param name Container.
 * @returns Logs or a note.
 */
async function containerLogs(name: string): Promise<string> {
    return new Promise((resolve) => {
        const proc = spawn("docker", ["logs", "--tail", "30", name], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        proc.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();
        });
        proc.stderr.on("data", (chunk: Buffer) => {
            out += chunk.toString();
        });
        proc.on("close", () => resolve(out || "(no logs)"));
        proc.on("error", () => resolve("(docker logs failed)"));
    });
}

/**
 * Remove containers left behind by a crashed daemon.
 *
 * @param log Logger.
 */
export async function removeStaleBrowserContainers(log: Logger): Promise<void> {
    const listing = await dockerCapture([
        "ps",
        "-aq",
        "--filter",
        `name=^${BROWSER_CONTAINER_PREFIX}`,
    ]);
    const ids = listing.stdout.split("\n").filter((id) => id.trim().length > 0);
    if (ids.length > 0) {
        log.warn(
            `browser: removing ${ids.length} stale browser container(s) from an earlier daemon run`,
        );
        await dockerExec(["rm", "-f", ...ids], { allowFailure: true });
    }
}

/**
 * Resolve the plugin's on-disk resources (works from `build/` and `src/host/`).
 *
 * @param pluginRoot Plugin package root.
 * @returns Paths of image context, seccomp profile and compiled egress script.
 */
export function browserResources(pluginRoot: string): {
    imageContext: string;
    seccompProfile: string;
    egressScript: string;
} {
    return {
        imageContext: path.join(pluginRoot, "image"),
        seccompProfile: path.join(pluginRoot, "image", "seccomp-chromium.json"),
        egressScript: path.join(pluginRoot, "build", "egress", "EgressProxy.js"),
    };
}
