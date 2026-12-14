import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import sharp from "sharp";
import { IMAGE_DATA_URL_PATTERN } from "../store/Automation.js";
import { THUMBNAIL_SIZE, thumbnailDataUrl } from "./Thumbnail.js";

describe("thumbnailDataUrl", () => {
    it("shrinks a frame into the preview box and keeps the aspect ratio", async () => {
        const frame = await sharp({
            create: { width: 1440, height: 900, channels: 3, background: "#3366cc" },
        })
            .jpeg()
            .toBuffer();
        const url = await thumbnailDataUrl(frame);
        assert.match(url, IMAGE_DATA_URL_PATTERN);
        const meta = await sharp(Buffer.from(url.split(",")[1] ?? "", "base64")).metadata();
        assert.equal(meta.format, "jpeg");
        assert.equal(meta.width, THUMBNAIL_SIZE.width);
        assert.equal(meta.height, 200);
    });

    it("refuses a frame that is no image", async () => {
        await assert.rejects(thumbnailDataUrl(Buffer.from("not an image")));
    });
});
