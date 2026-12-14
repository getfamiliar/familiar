import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { RunLog } from "./RunLog.js";

describe("RunLog", () => {
    it("redacts secrets in every string, notifies viewers and reads the file back", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runlog-"));
        const file = path.join(dir, "r1.jsonl");
        const log = new RunLog(file, (error) => assert.fail(String(error)));
        log.setSecrets([{ variable: "password", value: "hunter22" }]);
        const seen: string[] = [];
        log.subscribe((entry) => seen.push(entry.type));
        log.append({
            type: "llm",
            prompt: "field value: hunter22",
            nested: { list: ["hunter22"] },
        });
        log.append({ type: "run-end", status: "succeeded" });
        await log.flushed();
        assert.deepEqual(seen, ["llm", "run-end"]);
        const entries = await RunLog.read(file);
        assert.equal(entries.length, 2);
        assert.equal(entries[0]?.prompt, "field value: %password%");
        assert.deepEqual(entries[0]?.nested, { list: ["%password%"] });
        assert.ok(!(await fs.readFile(file, "utf8")).includes("hunter22"));
        await fs.rm(dir, { recursive: true });
    });
});
