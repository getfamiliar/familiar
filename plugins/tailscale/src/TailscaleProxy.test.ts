import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { PROXY_SECRET_HEADER } from "@getfamiliar/shared";
import {
    buildCaddyfile,
    buildProxyRunArgs,
    CADDY_IMAGE,
    generateProxySecret,
    PROXY_CONTAINER_NAME,
    PROXY_LISTEN_PORT,
    PROXY_SECRET_ENV,
} from "./TailscaleProxy.js";
import { TAILSCALE_CONTAINER_NAME } from "./TailscaleSidecar.js";

describe("buildCaddyfile", () => {
    it("listens on loopback only and injects the secret from the environment", () => {
        const text = buildCaddyfile(8080);
        assert.match(text, new RegExp(`^:${PROXY_LISTEN_PORT} \\{$`, "m"));
        assert.match(text, /^\tbind 127\.0\.0\.1$/m);
        assert.match(text, /reverse_proxy host\.docker\.internal:8080 \{/);
        assert.match(
            text,
            new RegExp(`header_up ${PROXY_SECRET_HEADER} "\\{env\\.${PROXY_SECRET_ENV}\\}"`),
        );
        assert.match(text, /admin off/);
        assert.match(text, /auto_https off/);
    });
});

describe("buildProxyRunArgs", () => {
    it("joins the sidecar's network namespace instead of familiar-net", () => {
        const args = buildProxyRunArgs({ caddyfilePath: "/d/Caddyfile", uid: 1000, gid: 1000 });
        assert.equal(args[args.indexOf("--name") + 1], PROXY_CONTAINER_NAME);
        assert.equal(args[args.indexOf("--network") + 1], `container:${TAILSCALE_CONTAINER_NAME}`);
        assert.ok(args.includes("1000:1000"));
        assert.ok(args.includes("/d/Caddyfile:/etc/caddy/Caddyfile:ro"));
        assert.ok(args.includes(CADDY_IMAGE));
        assert.equal(args[args.indexOf("-e") + 1], PROXY_SECRET_ENV, "name only, no value");
        assert.doesNotMatch(args.join(" "), /-p |--publish|--add-host/);
    });
});

describe("generateProxySecret", () => {
    it("creates a long, fresh secret every time", () => {
        const first = generateProxySecret();
        assert.ok(first.length >= 32);
        assert.notEqual(generateProxySecret(), first);
    });
});
