import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { Stagehand } from "@browserbasehq/stagehand";
import type { RawCdp } from "../runtime/RawCdp.js";
import { StagehandDriver } from "./Driver.js";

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
});
