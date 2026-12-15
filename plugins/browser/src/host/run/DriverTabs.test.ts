import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { Stagehand } from "@browserbasehq/stagehand";
import type { RawCdp } from "../runtime/RawCdp.js";
import { PageFrozenError, StagehandDriver } from "./Driver.js";

describe("StagehandDriver tabs", () => {
    it("opens one tab when the live view and the runner ask at the same time", async () => {
        const opened: string[] = [];
        let instances = 0;
        const factory = async () => {
            instances++;
            // Let the other caller run while the instance is being created.
            await new Promise((resolve) => setTimeout(resolve, 10));
            return {
                browser: {
                    context: {
                        pages: async () =>
                            opened.map((url, index) => ({
                                pageId: `tab-${index + 1}`,
                                url: () => url,
                            })),
                        newPage: async (url: string) => {
                            await new Promise((resolve) => setTimeout(resolve, 10));
                            const pageId = `tab-${opened.length + 1}`;
                            opened.push(url);
                            return { pageId, url: () => url };
                        },
                    },
                },
            } as unknown as Stagehand;
        };
        const cdp = { on: () => () => {} } as unknown as RawCdp;
        const driver = new StagehandDriver(factory, cdp, "https://portal.example/");
        const [targetId, url] = await Promise.all([driver.pageTargetId(), driver.url()]);
        assert.equal(instances, 1);
        assert.deepEqual(opened, ["https://portal.example/"]);
        assert.equal(targetId, "tab-1");
        assert.equal(url, "https://portal.example/");
    });

    it("takes over the tab a failed opening left instead of opening another", async () => {
        const tabs: { pageId: string; url: () => string }[] = [];
        let attempts = 0;
        const stagehand = {
            browser: {
                context: {
                    pages: async () => [...tabs],
                    newPage: async (url: string) => {
                        attempts++;
                        tabs.push({ pageId: `tab-${tabs.length + 1}`, url: () => url });
                        throw new Error("Stagehand extension world not ready for frame x");
                    },
                },
            },
        } as unknown as Stagehand;
        const cdp = { on: () => () => {} } as unknown as RawCdp;
        const driver = new StagehandDriver(async () => stagehand, cdp, "https://portal.example/");
        await assert.rejects(driver.pageTargetId(), /extension world not ready/);
        assert.equal(driver.currentTargetId(), "tab-1");
        assert.equal(await driver.pageTargetId(), "tab-1");
        assert.equal(attempts, 1);
        assert.equal(tabs.length, 1);
    });
});

describe("StagehandDriver frozen tab", () => {
    /**
     * A driver whose tab never answers until it is reloaded.
     *
     * @param isFrozen Whether the tab starts frozen.
     * @returns The driver and the DevTools calls it made.
     */
    function frozenDriver(isFrozen: boolean): { driver: StagehandDriver; calls: string[] } {
        const calls: string[] = [];
        let isTabFrozen = isFrozen;
        let releaseObserve: (() => void) | undefined;
        const page = { pageId: "tab-1", url: () => "https://portal.example/" };
        const stagehand = {
            browser: { context: { pages: async () => [page], newPage: async () => page } },
            observe: () =>
                new Promise((resolve) => {
                    const answer = () => resolve({ data: [{ description: "late" }] });
                    if (isTabFrozen) {
                        releaseObserve = answer;
                    } else {
                        setTimeout(answer, 30);
                    }
                }),
        } as unknown as Stagehand;
        const cdp = {
            on: () => () => {},
            send: async (method: string) => {
                calls.push(method);
                if (method === "Target.attachToTarget") {
                    return { sessionId: "s1" };
                }
                if (method === "Runtime.evaluate") {
                    return isTabFrozen ? new Promise(() => undefined) : { result: { value: 1 } };
                }
                if (method === "Page.reload") {
                    isTabFrozen = false;
                    releaseObserve?.();
                }
                return {};
            },
        } as unknown as RawCdp;
        const driver = new StagehandDriver(async () => stagehand, cdp, "https://portal.example/");
        driver.freezeCheckMs = 10;
        driver.livenessTimeoutMs = 20;
        return { driver, calls };
    }

    it("reloads a tab that stopped answering and reports it", async () => {
        const { driver, calls } = frozenDriver(true);
        await assert.rejects(driver.observe("the Save button"), PageFrozenError);
        assert.ok(calls.includes("Page.reload"));
    });

    it("leaves a slow call on an answering tab alone", async () => {
        const { driver, calls } = frozenDriver(false);
        const found = await driver.observe("the Save button");
        assert.equal(found[0]?.description, "late");
        assert.ok(!calls.includes("Page.reload"));
    });
});
