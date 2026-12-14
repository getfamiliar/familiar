import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { controlModifiers, framePoint, heldButton, wheelPixels } from "./control-coordinates.js";

describe("framePoint", () => {
    // A 1440×900 frame in a 1600×900 box: bars of 80 px left and right.
    const box = {
        left: 0,
        top: 0,
        width: 1600,
        height: 900,
        naturalWidth: 1440,
        naturalHeight: 900,
    };

    it("maps points on the picture to fractions of the frame", () => {
        assert.deepEqual(framePoint(80, 0, box), { x: 0, y: 0 });
        assert.deepEqual(framePoint(800, 450, box), { x: 0.5, y: 0.5 });
        assert.deepEqual(framePoint(1520, 900, box), { x: 1, y: 1 });
    });

    it("refuses points on the bars and boxes without a frame", () => {
        assert.equal(framePoint(40, 450, box), undefined);
        assert.equal(framePoint(1560, 450, box), undefined);
        assert.equal(framePoint(10, 10, { ...box, naturalWidth: 0 }), undefined);
    });

    it("accounts for the box offset", () => {
        assert.deepEqual(
            framePoint(110, 60, { ...box, left: 30, top: 60, width: 1440, height: 900 }),
            { x: 80 / 1440, y: 0 },
        );
    });
});

describe("input helpers", () => {
    it("adds modifier bits like CDP", () => {
        assert.equal(
            controlModifiers({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: true }),
            11,
        );
    });

    it("names the held button for drags", () => {
        assert.equal(heldButton(0), "none");
        assert.equal(heldButton(1), "left");
        assert.equal(heldButton(4), "middle");
    });

    it("converts wheel deltas to pixels", () => {
        assert.equal(wheelPixels(3, 1, 900), 120);
        assert.equal(wheelPixels(1, 2, 900), 900);
        assert.equal(wheelPixels(53, 0, 900), 53);
    });
});
