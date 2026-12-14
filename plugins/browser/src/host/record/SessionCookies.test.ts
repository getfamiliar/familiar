import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    PERSISTED_COOKIE_LIFETIME_SECONDS,
    persistedCookieParams,
    sessionCookieKeys,
} from "./SessionCookies.js";

const COOKIES = [
    {
        name: "sid",
        value: "abc",
        domain: "portal.example",
        path: "/",
        expires: -1,
        session: true,
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
        size: 6,
    },
    {
        name: "remember",
        value: "1",
        domain: ".portal.example",
        path: "/",
        expires: 1_900_000_000,
        session: false,
    },
    { name: "csrf", value: "x", domain: "auth.example", path: "/login", session: true },
];

describe("session cookies", () => {
    it("lists only session cookies, by domain, without values", () => {
        assert.deepEqual(sessionCookieKeys(COOKIES), [
            { domain: "auth.example", name: "csrf", path: "/login" },
            { domain: "portal.example", name: "sid", path: "/" },
        ]);
    });

    it("turns the chosen ones into persistent cookies with all attributes", () => {
        const now = 1_800_000_000;
        assert.deepEqual(
            persistedCookieParams(
                COOKIES,
                [
                    { domain: "portal.example", name: "sid", path: "/" },
                    // A persistent cookie is not touched even when named.
                    { domain: ".portal.example", name: "remember", path: "/" },
                ],
                now,
            ),
            [
                {
                    name: "sid",
                    value: "abc",
                    domain: "portal.example",
                    path: "/",
                    secure: true,
                    httpOnly: true,
                    sameSite: "Lax",
                    expires: now + PERSISTED_COOKIE_LIFETIME_SECONDS,
                },
            ],
        );
    });
});
