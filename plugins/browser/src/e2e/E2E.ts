/**
 * End-to-end check of the runtime against real sites (dev only):
 * `npm run e2e -w @getfamiliar/plugin-browser [-- scenario…]`.
 *
 * Needs docker and a running Familiar daemon (models go through its
 * bastion proxy, like the plugin's do). Uses only public test sites made
 * for automation (the-internet.herokuapp.com, books.toscrape.com).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { HostLanguageModel } from "@getfamiliar/shared";
import { DEFAULT_DOM_SETTLE_TIMEOUT_MS } from "../host/BrowserConfig.js";
import { currentTimeNote } from "../host/CurrentTime.js";
import { StagehandDriver } from "../host/run/Driver.js";
import { checkOcclusion } from "../host/run/Outcome.js";
import { BROWSER_IMAGE_NAME, prepareBrowserBuildContext } from "../host/runtime/BrowserImage.js";
import { BrowserSession, browserResources } from "../host/runtime/BrowserSession.js";
import { type BridgeCall, createModelBridge } from "../host/runtime/ModelBridge.js";
import { lookAlikes } from "../host/script/ElementProbes.js";
import { LANGUAGE_API } from "../host/script/ScriptApi.js";
import { checkScript } from "../host/script/ScriptLanguage.js";
import { runScript, type ScriptEvent, type ScriptOutcome } from "../host/script/ScriptRunner.js";
import type { Automation, CachedElement } from "../host/store/Automation.js";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "../..");
const WORK_DIR = path.join(REPO_ROOT, "tmp", "browser-e2e");

/** Public demo credentials, printed on the login page itself. */
const DEMO_USER = "tomsmith";
const DEMO_PASSWORD = "SuperSecretPassword!";

/**
 * Model through the running daemon's bastion (openai-compatible providers).
 *
 * @param provider Provider id.
 * @param modelId Model id.
 * @returns Host-style model.
 */
function bastionModel(provider: string, modelId: string): HostLanguageModel {
    let token: string;
    try {
        token = readFileSync(path.join(REPO_ROOT, "tmp", ".bastion-token"), "utf8").trim();
    } catch {
        // No daemon: scenarios without inference still run; a model call fails loudly.
        const unavailable = new Proxy({} as HostLanguageModel["model"], {
            get: (_target, prop) => {
                if (prop === "doGenerate" || prop === "doStream") {
                    return () =>
                        Promise.reject(
                            new Error("no running daemon: start familiar for model calls"),
                        );
                }
                return prop === "specificationVersion"
                    ? "v4"
                    : prop === "provider"
                      ? provider
                      : prop === "modelId"
                        ? modelId
                        : undefined;
            },
        });
        return {
            model: unavailable,
            label: `${provider}/${modelId} (unavailable)`,
            provider,
            modelId,
        };
    }
    const client = createOpenAICompatible({
        name: provider,
        apiKey: "via-bastion",
        baseURL: `http://127.0.0.1:8788/llm/${provider}`,
        headers: { "x-familiar-bastion-token": token },
    });
    return {
        model: client.languageModel(modelId),
        label: `${provider}/${modelId}`,
        provider,
        modelId,
    };
}

/** Build the browser image like the plugin does in dev. */
async function buildImage(): Promise<void> {
    const context = browserResources(PLUGIN_ROOT).imageContext;
    await prepareBrowserBuildContext(context);
    await new Promise<void>((resolve, reject) => {
        const proc = spawn("docker", ["build", "-q", "-t", BROWSER_IMAGE_NAME, context], {
            stdio: ["ignore", "ignore", "inherit"],
        });
        proc.on("close", (code) =>
            code === 0 ? resolve() : reject(new Error(`docker build exited ${code}`)),
        );
    });
}

/**
 * Automation skeleton.
 *
 * @param id Id.
 * @param startUrl Start page.
 * @param domains Allowed domains.
 * @param script The script.
 * @param elements Stored elements (`<method>:<target>`).
 * @returns The automation.
 */
function automation(
    id: string,
    startUrl: string,
    domains: string[],
    script: string,
    elements: Record<string, CachedElement> = {},
): Automation {
    return {
        id,
        version: 1,
        description: id,
        startUrl,
        domains,
        parameters: [],
        secrets: [],
        requiresPrivileged: false,
        script,
        elements,
        createdAt: "",
        updatedAt: "",
        changeReason: "recorded",
    };
}

/** Logs in unless the secure area already shows (a `wait_for` branch). */
const LOGIN_SCRIPT = [
    'const state = wait_for({ text: "Login Page" }, { text: "You logged into a secure area" });',
    "if (state === 0) {",
    '    fill("the user name field", secret("username"));',
    '    fill("the password field", secret("password"));',
    '    click("the Login button", { expect: { url: "*/secure", text: "You logged into a secure area" } });',
    "}",
    'return "Logged in";',
].join("\n");

/** The login page's elements as a recording would have stored them. */
const LOGIN_ELEMENTS: Record<string, CachedElement> = {
    "fill:the user name field": {
        selector: "xpath=//*[@id='username']",
        description: "user name field",
    },
    "fill:the password field": {
        selector: "xpath=//*[@id='password']",
        description: "password field",
    },
    "click:the Login button": {
        selector: "xpath=/html/body/div[2]/div/div/form/button",
        description: "Login button",
        text: "Login",
    },
};

/** The demo login's secrets. */
const LOGIN_SECRETS = { username: DEMO_USER, password: DEMO_PASSWORD };

/** Scenario definitions. */
const SCENARIOS: Record<
    string,
    () => {
        automation: Automation;
        secrets?: Record<string, string>;
        expectOk: boolean;
        /** Further checks on the browser after the run (no model calls). */
        afterRun?: (
            driver: StagehandDriver,
            session: BrowserSession,
        ) => Promise<{ passed: boolean; detail: unknown }>;
    }
> = {
    blobs: () => ({
        automation: automation(
            "e2e-blobs",
            "https://the-internet.herokuapp.com/",
            ["the-internet.herokuapp.com"],
            'return "ok";',
        ),
        expectOk: true,
        afterRun: async (driver, session) => {
            // Like a click (user gesture): the page opens files it built in memory.
            const { sessionId } = await session.cdp.send<{ sessionId: string }>(
                "Target.attachToTarget",
                { targetId: await driver.pageTargetId(), flatten: true },
            );
            const open = (expression: string) =>
                session.cdp.send("Runtime.evaluate", { expression, userGesture: true }, sessionId);
            // Each case: how it opens the file, whether it must end as a download.
            const cases: [string, string, boolean][] = [
                [
                    "pdf via window.open",
                    `window.open(URL.createObjectURL(new Blob(["%PDF-1.4\\n%%EOF\\n"], { type: "application/pdf" })))`,
                    true,
                ],
                [
                    "text via a link with an opener",
                    `(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["a;b\\n1;2\\n"], { type: "text/plain" })); a.target = "_blank"; a.rel = "opener"; document.body.appendChild(a); a.click(); })()`,
                    true,
                ],
                [
                    "image via a link in the same tab",
                    `(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0))], { type: "image/png" })); document.body.appendChild(a); a.click(); })()`,
                    true,
                ],
                [
                    "html via window.open",
                    `window.open(URL.createObjectURL(new Blob(["<h1>Report</h1>"], { type: "text/html" })))`,
                    false,
                ],
            ];
            const results: Record<string, unknown>[] = [];
            for (const [label, expression, isDownload] of cases) {
                const before = driver.completedDownloads().length;
                await open(expression);
                const deadline = Date.now() + (isDownload ? 10_000 : 3000);
                while (driver.completedDownloads().length === before && Date.now() < deadline) {
                    await new Promise((resolve) => setTimeout(resolve, 300));
                }
                await new Promise((resolve) => setTimeout(resolve, 2500));
                const downloaded = driver.completedDownloads().length > before;
                const blobTabs = (await driver.otherTabUrls()).filter((url) =>
                    url.startsWith("blob:"),
                ).length;
                const url = await driver.url();
                results.push({
                    label,
                    downloaded,
                    blobTabs,
                    url,
                    passed:
                        downloaded === isDownload &&
                        url.startsWith("https://the-internet.herokuapp.com/"),
                });
            }
            return {
                passed: results.every((result) => result.passed),
                detail: results,
            };
        },
    }),
    reset: () => ({
        automation: automation(
            "e2e-reset",
            "https://the-internet.herokuapp.com/",
            ["the-internet.herokuapp.com"],
            'return "ok";',
        ),
        expectOk: true,
        afterRun: async (driver) => {
            const origin = "https://the-internet.herokuapp.com";
            const read = () =>
                driver.evaluate(
                    () => ({ cookies: document.cookie, stored: localStorage.getItem("kept") }),
                    null,
                );
            await driver.evaluate(() => {
                // biome-ignore lint/suspicious/noDocumentCookie: the test needs a plain session cookie
                document.cookie = "session_only=1; path=/";
                // biome-ignore lint/suspicious/noDocumentCookie: and a persistent one next to it
                document.cookie = "remembered=1; path=/; max-age=86400";
                localStorage.setItem("kept", "1");
            }, null);
            const restarted = await driver.resetBrowserState("restarted", [origin]);
            const afterRestart = await read();
            await driver.resetBrowserState("fresh", [origin]);
            const afterFresh = await read();
            return {
                passed:
                    afterRestart.cookies.includes("remembered=1") &&
                    !afterRestart.cookies.includes("session_only") &&
                    afterRestart.stored === "1" &&
                    afterFresh.cookies === "" &&
                    afterFresh.stored === null,
                detail: { restarted, afterRestart, afterFresh },
            };
        },
    }),
    "find-look-alikes": () => ({
        automation: automation(
            "e2e-find-look-alikes",
            "https://the-internet.herokuapp.com/",
            ["the-internet.herokuapp.com"],
            'return "ok";',
        ),
        expectOk: true,
        afterRun: async (driver) => {
            // A week view: day headers apart from the tiles, the same time on several days.
            await driver.evaluate(() => {
                document.body.innerHTML = `
                    <div class="days"><span>Montag 21 Dez</span><span>Dienstag 22 Dez</span><span>Mittwoch 23 Dez</span></div>
                    <div class="grid">
                        <div class="col"><div class="tile"><b>BASE</b><span>08:30 - 09:30</span><i>Anna</i></div><div class="tile"><b>BASE</b><span>18:30 - 19:30</span><i>Anna</i></div></div>
                        <div class="col"><div class="tile"><b>BASE</b><span>16:30 - 17:30</span><i>Ben</i></div></div>
                        <div class="col"><div class="tile"><b>BASE</b><span>08:30 - 09:30</span><i>Cleo</i></div></div>
                    </div>
                    <select><option>08:30</option></select>`;
            }, null);
            const tile = "xpath=/html/body/div[2]/div[3]/div[1]";
            const shared = await lookAlikes(driver, tile, ["08:30"]);
            const unique = await lookAlikes(driver, tile, ["Cleo"]);
            const absent = await lookAlikes(driver, tile, ["Mittwoch 23 Dez"]);
            return {
                passed:
                    shared?.count === 1 &&
                    shared.texts[0]?.includes("Anna") === true &&
                    unique?.count === 0 &&
                    absent === undefined,
                detail: { shared, unique, absent },
            };
        },
    }),
    // A styled checkbox: a span in the label lies over the hidden input.
    "styled-checkbox": () => ({
        automation: automation(
            "e2e-styled-checkbox",
            "https://the-internet.herokuapp.com/",
            ["the-internet.herokuapp.com"],
            'return "ok";',
        ),
        expectOk: true,
        afterRun: async (driver) => {
            await driver.evaluate(() => {
                document.body.innerHTML = `
                    <style>
                        label { position: relative; display: inline-block; padding: 4px; }
                        label input { position: absolute; left: 4px; top: 4px; width: 16px; height: 16px; margin: 0; }
                        label span.checkbox { position: absolute; left: 4px; top: 4px; width: 16px; height: 16px; background: #ccc; }
                        .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.3); }
                    </style>
                    <form><label><input id="remember" type="checkbox"><span class="checkbox"></span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Dieses Gerät speichern</label></form>
                    <div class="login-layer" style="position: fixed; top: 0; right: 0; width: 300px; background: #fff">
                        <p>Melden Sie sich an</p>
                        <div class="field" style="position: relative">
                            <input id="device" type="checkbox" style="position: absolute; left: 0; top: 0; width: 16px; height: 16px; margin: 0; opacity: 0">
                            <span class="checkbox" style="position: absolute; left: 0; top: 0; width: 16px; height: 16px; background: #ccc"></span>
                            <label for="device" style="padding-left: 24px">Gerät speichern</label>
                        </div>
                        <div class="field" style="position: relative; margin-top: 8px">
                            <button id="layer-button">Anmelden</button>
                            <span style="position: absolute; inset: 0; background: rgba(0,0,0,0.1)"></span>
                        </div>
                    </div>
                    <p><button id="covered">Weiter</button></p>`;
            }, null);
            const styled = await checkOcclusion(driver, "xpath=//*[@id='remember']", "click");
            const sibling = await checkOcclusion(driver, "xpath=//*[@id='device']", "click");
            // A covered button inside the layer: the layer's own text is not
            // what covers it.
            const inLayer = await checkOcclusion(driver, "xpath=//*[@id='layer-button']", "click");
            await driver.evaluate(() => {
                const overlay = document.createElement("div");
                overlay.className = "overlay";
                document.body.appendChild(overlay);
                const box = document.createElement("div");
                box.className = "bootbox";
                box.setAttribute("role", "dialog");
                box.style.cssText = "position: fixed; top: 40%; left: 40%; background: #fff";
                box.innerHTML = "<p>Nicht genügend Guthaben</p><button>OK</button>";
                document.body.appendChild(box);
            }, null);
            const covered = await checkOcclusion(driver, "xpath=//*[@id='covered']", "click");
            return {
                passed:
                    !styled.occluded &&
                    !sibling.occluded &&
                    inLayer.occluded &&
                    inLayer.coveredText === undefined &&
                    covered.occluded &&
                    covered.coveredText?.includes("Nicht genügend Guthaben") === true,
                detail: { styled, sibling, inLayer, covered },
            };
        },
    }),
    login: () => ({
        automation: automation(
            "e2e-login",
            "https://the-internet.herokuapp.com/login",
            ["the-internet.herokuapp.com"],
            LOGIN_SCRIPT,
            LOGIN_ELEMENTS,
        ),
        secrets: LOGIN_SECRETS,
        expectOk: true,
    }),
    // The stored button selector no longer matches: found anew by its target.
    heal: () => ({
        automation: automation(
            "e2e-heal",
            "https://the-internet.herokuapp.com/login",
            ["the-internet.herokuapp.com"],
            LOGIN_SCRIPT,
            {
                ...LOGIN_ELEMENTS,
                "click:the Login button": {
                    selector: "xpath=//button[@id='renamed-login']",
                    description: "Login button",
                    text: "Login",
                },
            },
        ),
        secrets: LOGIN_SECRETS,
        expectOk: true,
    }),
    // The stored button showed another label: never clicked, the run fails.
    "label-change": () => ({
        automation: automation(
            "e2e-label-change",
            "https://the-internet.herokuapp.com/login",
            ["the-internet.herokuapp.com"],
            LOGIN_SCRIPT,
            {
                ...LOGIN_ELEMENTS,
                "click:the Login button": {
                    ...(LOGIN_ELEMENTS["click:the Login button"] as CachedElement),
                    text: "Sign out",
                },
            },
        ),
        secrets: LOGIN_SECRETS,
        expectOk: false,
    }),
    // Same, but the script says the label may change: clicked.
    "label-may-change": () => ({
        automation: automation(
            "e2e-label-may-change",
            "https://the-internet.herokuapp.com/login",
            ["the-internet.herokuapp.com"],
            LOGIN_SCRIPT.replace("{ expect:", "{ textMayChange: true, expect:"),
            {
                ...LOGIN_ELEMENTS,
                "click:the Login button": {
                    selector: "xpath=/html/body/div[2]/div/div/form/button",
                    description: "Login button",
                },
            },
        ),
        secrets: LOGIN_SECRETS,
        expectOk: true,
    }),
    download: () => ({
        automation: automation(
            "e2e-download",
            "https://the-internet.herokuapp.com/download",
            ["the-internet.herokuapp.com"],
            [
                'click("the first file link in the list", { expect: { downloads: 1 } });',
                'return "Downloaded";',
            ].join("\n"),
            {
                "click:the first file link in the list": {
                    selector: "xpath=//*[@id='content']//a[1]",
                    description: "first file link",
                },
            },
        ),
        expectOk: true,
    }),
    loop: () => ({
        automation: automation(
            "e2e-loop",
            "https://books.toscrape.com/catalogue/category/books/poetry_23/index.html",
            ["books.toscrape.com"],
            [
                'const books = extract("the title and the absolute detail page URL of the first three books on this page", { type: "array", items: { type: "object", properties: { title: { type: "string" }, url: { type: "string" } }, required: ["title", "url"] } });',
                'let text = "";',
                "for (const book of books) {",
                '    open(book.url, { expect: { text: "Product Description" } });',
                '    const detail = extract("the book title, its price and its availability", { type: "object", properties: { title: { type: "string" }, price: { type: "string" }, availability: { type: "string" } }, required: ["title", "price", "availability"] });',
                "    text += `${detail.title}: ${detail.price} (${detail.availability})\\n`;",
                "}",
                "return text;",
            ].join("\n"),
        ),
        expectOk: true,
    }),
    links: () => ({
        automation: automation(
            "e2e-links",
            "https://news.ycombinator.com/",
            ["news.ycombinator.com"],
            [
                'const stories = extract("the headline and the link of the first five stories (the title link, not the site or comments link)", { type: "array", items: { type: "object", properties: { headline: { type: "string" }, url: { type: "string" } }, required: ["headline", "url"] } });',
                "return json(stories);",
            ].join("\n"),
        ),
        expectOk: true,
    }),
    blocked: () => ({
        automation: automation(
            "e2e-blocked",
            "https://books.toscrape.com/",
            ["books.toscrape.com"],
            [
                'open("https://example.com/", { expect: { text: "Example Domain" } });',
                'return "should not get here";',
            ].join("\n"),
        ),
        expectOk: false,
    }),
};

/**
 * Run one scenario in a fresh session.
 *
 * @param name Scenario.
 * @returns Report line.
 */
async function runScenario(name: string): Promise<Record<string, unknown>> {
    const scenario = SCENARIOS[name]?.();
    if (!scenario) {
        throw new Error(`unknown scenario ${name}`);
    }
    const resources = browserResources(PLUGIN_ROOT);
    const calls: BridgeCall[] = [];
    const events: ScriptEvent[] = [];
    const llm = createModelBridge({
        executor: bastionModel("deepseek", "deepseek-v4-flash"),
        currentTime: () => currentTimeNote(Intl.DateTimeFormat().resolvedOptions().timeZone),
        onCall: (call) => calls.push(call),
    });
    const started = Date.now();
    const session = await BrowserSession.start({
        sessionId: `e2e-${name}`,
        image: BROWSER_IMAGE_NAME,
        seccompProfile: resources.seccompProfile,
        egressScript: resources.egressScript,
        profileDir: path.join(WORK_DIR, name, "profile"),
        downloadsDir: path.join(WORK_DIR, name, "downloads"),
        allowedHosts: scenario.automation.domains,
        enforceDomainPolicy: true,
        memoryLimitMb: 1024,
        domSettleTimeoutMs: DEFAULT_DOM_SETTLE_TIMEOUT_MS,
        stagehandLogLevel: "off",
        log: { info: () => {}, warn: console.warn, error: console.error, debug: () => {} } as never,
    });
    let outcome: ScriptOutcome;
    try {
        const driver = new StagehandDriver(
            (selfHeal) => session.useStagehand(llm, selfHeal),
            session.cdp,
            scenario.automation.startUrl,
        );
        outcome = await runScript({
            driver,
            script: checkScript(scenario.automation.script, LANGUAGE_API, []),
            elements: scenario.automation.elements,
            params: {},
            secrets: scenario.secrets ?? {},
            totp: {},
            allowedDomains: scenario.automation.domains,
            hooks: {
                onEvent: (event) => {
                    events.push(event);
                    console.error(`[${name}] ${JSON.stringify(event)}`);
                },
            },
            signal: AbortSignal.timeout(180_000),
            outcomeTimeoutMs: 8000,
        });
        const egress = await session.egressLog();
        const blockedHosts = [
            ...new Set(egress.filter((d) => d.allowed === false).map((d) => d.host)),
        ];
        const after = scenario.afterRun ? await scenario.afterRun(driver, session) : undefined;
        const passed = outcome.ok === scenario.expectOk && (after?.passed ?? true);
        return {
            scenario: name,
            passed,
            ok: outcome.ok,
            ms: Date.now() - started,
            browserStartupMs: session.startupMs,
            llmCalls: calls.length,
            result: outcome.result,
            healed: outcome.healed,
            elements: Object.fromEntries(
                [...outcome.elements].map(([key, element]) => [key, element.selector]),
            ),
            downloads: await Promise.all(
                outcome.downloads.map(async (d) => ({
                    name: d.suggestedFilename,
                    bytes: (await fs.stat(path.join(WORK_DIR, name, "downloads", d.guid))).size,
                })),
            ),
            failure: outcome.failure,
            ...(after ? { afterRun: after.detail } : {}),
            heals: events.filter((e) => e.type === "heal" || e.type === "consent"),
            blockedHosts,
        };
    } finally {
        await session.close();
    }
}

const requested = process.argv.slice(2);
const names = requested.length > 0 ? requested : Object.keys(SCENARIOS);
await fs.mkdir(WORK_DIR, { recursive: true });
await buildImage();
let failures = 0;
for (const name of names) {
    try {
        const report = await runScenario(name);
        failures += report.passed ? 0 : 1;
        console.log(JSON.stringify(report, null, 1));
    } catch (error) {
        failures++;
        console.log(
            JSON.stringify({
                scenario: name,
                passed: false,
                crashed: error instanceof Error ? error.stack : String(error),
            }),
        );
    }
}
console.log(failures === 0 ? "E2E: all scenarios passed" : `E2E: ${failures} scenario(s) failed`);
process.exit(failures === 0 ? 0 : 1);
