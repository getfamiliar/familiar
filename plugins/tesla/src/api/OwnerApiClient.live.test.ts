import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SecretValue } from "@getfamiliar/shared";
import { TeslaAuth } from "../auth/TeslaAuth.js";
import { TESLA_AUTH_SECRET, TokenStore } from "../auth/TokenStore.js";
import { OwnerApiClient } from "./OwnerApiClient.js";

/**
 * Live smoke test against the real Owner API. The login lives in the
 * secret store, which a unit test can't open, so the test runs only when
 * `FAMILIAR_TESLA_AUTH_JSON` holds the login JSON (e.g. from
 * `familiar secrets show tesla/auth`); on CI and on a fresh clone it
 * skips, so `npm test` stays hermetic.
 *
 * Assertions are structural and about durable properties of the
 * account (a VIN is 17 characters, ids are non-empty), never about a
 * specific car, because the fixture is whatever the developer's
 * account happens to hold today.
 *
 * Only the vehicle *list* is touched: it answers for sleeping cars,
 * so running the suite never wakes anything or costs battery.
 */
describe("OwnerApiClient (live)", () => {
    it("lists the account's vehicles", async (t) => {
        const authJson = process.env.FAMILIAR_TESLA_AUTH_JSON;
        if (authJson === undefined || authJson === "") {
            t.skip("set FAMILIAR_TESLA_AUTH_JSON to the tesla/auth secret to run this test");
            return;
        }
        let stored = authJson;
        const secrets = {
            get: async () => new SecretValue(stored),
            set: async (_name: string, value: string) => {
                stored = value;
            },
            delete: async () => {},
            list: async () => [{ name: TESLA_AUTH_SECRET, approval: "never" as const }],
        };
        const auth = new TeslaAuth(new TokenStore(secrets));
        if ((await auth.load()) === null) {
            t.skip("FAMILIAR_TESLA_AUTH_JSON is malformed");
            return;
        }

        const client = new OwnerApiClient(() => auth.getAccessToken());
        const vehicles = await client.listVehicles();
        assert.ok(Array.isArray(vehicles));
        for (const vehicle of vehicles) {
            assert.ok(vehicle.id.length > 0, "every vehicle must carry a usable id");
            assert.equal(vehicle.vin.length, 17, `VIN should be 17 chars, got "${vehicle.vin}"`);
            assert.ok(vehicle.state.length > 0);
        }
    });
});
