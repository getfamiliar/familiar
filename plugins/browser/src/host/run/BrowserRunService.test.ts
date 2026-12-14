import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { uniqueNames } from "./BrowserRunService.js";

describe("download names", () => {
    it("strips paths, control characters and leading dots, and makes names unique", () => {
        assert.deepEqual(
            uniqueNames([
                "../../etc/passwd",
                "a\u0007b.pdf",
                ".hidden",
                "Rechnung.pdf",
                "Rechnung.pdf",
                "",
            ]),
            ["passwd", "a_b.pdf", "hidden", "Rechnung.pdf", "Rechnung-2.pdf", "download"],
        );
    });

    it("handles windows-style paths", () => {
        assert.deepEqual(uniqueNames(["C:\\Users\\x\\invoice.pdf"]), ["invoice.pdf"]);
    });
});
