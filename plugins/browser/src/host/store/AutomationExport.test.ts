import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { Automation } from "./Automation.js";
import {
    draftFromExport,
    EXPORT_FORMAT,
    EXPORT_FORMAT_VERSION,
    ImportInvalidError,
    parseExport,
    toExport,
} from "./AutomationExport.js";

/** A stored automation with everything an export must drop. */
const STORED: Automation = {
    id: "portal",
    version: 7,
    description: "Downloads the newest invoice",
    thumbnail: "data:image/jpeg;base64,AAAA",
    startUrl: "https://portal.example.com/login",
    domains: ["portal.example.com", "*.cdn.example.com"],
    parameters: [{ name: "month", description: "billing month", example: "2026-10" }],
    secrets: [
        {
            variable: "password",
            kind: "password",
            secret: "browser/portal/password",
            description: "portal password",
        },
    ],
    requiresPrivileged: true,
    result: { check: "an invoice was downloaded" },
    steps: [
        {
            id: "s1",
            intent: "open the invoices",
            type: "goto",
            url: "https://portal.example.com/invoices",
            accessGate: true,
            healedAt: "2026-11-01T10:00:00.000Z",
        },
        {
            id: "s2",
            intent: "download each invoice",
            type: "forEach",
            forEach: {
                source: "invoices",
                as: "invoice",
                steps: [
                    {
                        id: "s3",
                        intent: "download %invoice.number%",
                        type: "download",
                        healedAt: "2026-11-02T10:00:00.000Z",
                    },
                ],
            },
        },
    ],
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-11-02T10:00:00.000Z",
    changeReason: "healed",
};

describe("exporting an automation", () => {
    it("drops instance data and keeps the plan", () => {
        const exported = toExport(STORED);
        const json = JSON.stringify(exported);

        assert.equal(exported.format, EXPORT_FORMAT);
        assert.equal(exported.formatVersion, EXPORT_FORMAT_VERSION);
        assert.equal(exported.suggestedId, "portal");
        for (const dropped of [
            "thumbnail",
            "healedAt",
            "2026-10",
            "browser/portal/password",
            "createdAt",
            "changeReason",
            '"version"',
        ]) {
            assert.equal(json.includes(dropped), false, `${dropped} must not be exported`);
        }
        assert.deepEqual(exported.secrets, [
            { variable: "password", kind: "password", description: "portal password" },
        ]);
        assert.equal(exported.steps[0]?.accessGate, true);
        assert.equal(exported.steps[1]?.forEach?.steps[0]?.intent, "download %invoice.number%");
    });

    it("round-trips into a draft under a new id with its own secret names", () => {
        const file = JSON.parse(JSON.stringify(toExport(STORED))) as unknown;

        const draft = draftFromExport(parseExport(file), "invoices");

        assert.equal(draft.id, "invoices");
        assert.deepEqual(draft.secrets, [
            {
                variable: "password",
                kind: "password",
                description: "portal password",
                secret: "browser/invoices/password",
            },
        ]);
        assert.deepEqual(draft.parameters, [{ name: "month", description: "billing month" }]);
        assert.equal(draft.requiresPrivileged, true);
        assert.equal(draft.steps.length, 2);
    });
});

describe("reading an exported file", () => {
    const valid = (): Record<string, unknown> =>
        JSON.parse(JSON.stringify(toExport(STORED))) as Record<string, unknown>;

    it("ignores unknown fields of other versions", () => {
        const file = { ...valid(), futureField: 1, formatVersion: EXPORT_FORMAT_VERSION };
        assert.equal("futureField" in parseExport(file), false);
    });

    it("refuses something that is no export", () => {
        assert.throws(() => parseExport({ ...STORED }), ImportInvalidError);
        assert.throws(() => parseExport(null), ImportInvalidError);
        assert.throws(() => parseExport([1, 2]), ImportInvalidError);
    });

    it("refuses a newer format version", () => {
        assert.throws(
            () => parseExport({ ...valid(), formatVersion: EXPORT_FORMAT_VERSION + 1 }),
            /format version/,
        );
    });

    it("refuses invalid content", () => {
        assert.throws(() => parseExport({ ...valid(), steps: "none" }), ImportInvalidError);
        assert.throws(
            () => parseExport({ ...valid(), suggestedId: "Not Valid" }),
            ImportInvalidError,
        );
        assert.throws(
            () => parseExport({ ...valid(), startUrl: "file:///etc/passwd" }),
            /http or https/,
        );
        assert.throws(() => parseExport({ ...valid(), domains: ["not a host"] }), /Invalid domain/);
    });
});
