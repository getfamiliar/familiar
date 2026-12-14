import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { isHostAllowed, isPrivateAddress, parseAllowlist } from "./EgressProxy.js";

describe("egress policy", () => {
    it("refuses private, loopback, link-local, CGNAT and reserved addresses", () => {
        for (const address of [
            "10.0.0.1",
            "172.16.5.4",
            "172.31.255.255",
            "192.168.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:192.168.1.1",
        ]) {
            assert.equal(isPrivateAddress(address), true, address);
        }
    });

    it("lets public addresses through", () => {
        for (const address of [
            "1.1.1.1",
            "172.32.0.1",
            "8.8.8.8",
            "2606:4700::1111",
            "::ffff:8.8.8.8",
        ]) {
            assert.equal(isPrivateAddress(address), false, address);
        }
    });

    it("parses and applies the allowlist", () => {
        const allowed = parseAllowlist(" Books.toscrape.com, *.toscrape.com ,,");
        assert.deepEqual(allowed, ["books.toscrape.com", "*.toscrape.com"]);
        assert.equal(isHostAllowed("quotes.toscrape.com", allowed), true);
        assert.equal(isHostAllowed("toscrape.com", allowed), false);
        assert.equal(isHostAllowed("example.com", allowed), false);
        assert.equal(isHostAllowed("example.com", ["*"]), true);
    });
});
