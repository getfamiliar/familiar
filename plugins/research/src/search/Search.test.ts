import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { SecretValue } from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { parseDuckDuckGoResults, resolveDuckDuckGoLink } from "./DuckDuckGo.js";
import { FallbackSearch } from "./FallbackSearch.js";
import { type SearchEngine, SearchEngineError } from "./SearchEngine.js";

const FIXTURE = readFileSync(
    path.join(import.meta.dirname, "fixtures", "duckduckgo-results.html"),
    "utf8",
);

describe("DuckDuckGo parser", () => {
    it("parses the result page", () => {
        const results = parseDuckDuckGoResults(FIXTURE, 10);
        assert.equal(results.length, 10);
        for (const result of results) {
            assert.match(result.url, /^https?:\/\//);
            assert.ok(result.title.length > 0);
            assert.doesNotMatch(result.title + result.snippet, /<|>/);
        }
        assert.equal(parseDuckDuckGoResults(FIXTURE, 3).length, 3);
    });

    it("resolves redirect links and drops internal ones", () => {
        assert.equal(
            resolveDuckDuckGoLink("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&rut=x"),
            "https://example.com/a",
        );
        assert.equal(resolveDuckDuckGoLink("https://duckduckgo.com/y.js?ad=1"), null);
    });

    it("recognizes the bot challenge", () => {
        assert.throws(
            () =>
                parseDuckDuckGoResults(
                    "<html><body><form id='challenge-form'></form></body></html>",
                    5,
                ),
            SearchEngineError,
        );
    });

    it("skips ads", () => {
        const html =
            '<div class="result result--ad"><a class="result__a" href="https://ads.example/">Ad</a></div>' +
            '<div class="result"><a class="result__a" href="https://example.com/">Real</a><a class="result__snippet">s</a></div>';
        assert.deepEqual(parseDuckDuckGoResults(html, 5), [
            { title: "Real", url: "https://example.com/", snippet: "s" },
        ]);
    });
});

describe("FallbackSearch", () => {
    /** A fixed engine. */
    function engine(id: string, behavior: "ok" | "fail"): SearchEngine {
        return {
            id,
            search: async () => {
                if (behavior === "fail") {
                    throw new SearchEngineError(id, `${id} is down`);
                }
                return [{ title: id, url: `https://${id}.example/`, snippet: "" }];
            },
        };
    }

    /** Secrets with or without the Tavily key. */
    function secrets(hasKey: boolean) {
        return {
            get: async (name: string) => {
                if (!hasKey) {
                    throw new Error(`secret ${name} not found`);
                }
                return new SecretValue("key");
            },
        };
    }

    const signal = new AbortController().signal;

    it("uses the configured provider when its key is there", async () => {
        const search = new FallbackSearch({
            secrets: secrets(true),
            log: new MockLogger(),
            engines: {
                tavily: () => engine("tavily", "ok"),
                duckduckgo: engine("duckduckgo", "ok"),
            },
        });
        const outcome = await search.search("tavily", "q", 5, signal);
        assert.equal(outcome.engine, "tavily");
        assert.equal(outcome.fallbackReason, undefined);
    });

    it("falls back to DuckDuckGo without a key, naming the secret in the log", async () => {
        const log = new MockLogger();
        const search = new FallbackSearch({
            secrets: secrets(false),
            log,
            engines: {
                tavily: () => engine("tavily", "ok"),
                duckduckgo: engine("duckduckgo", "ok"),
            },
        });
        const outcome = await search.search("tavily", "q", 5, signal);
        assert.equal(outcome.engine, "duckduckgo");
        assert.match(outcome.fallbackReason ?? "", /no usable API key for tavily/);
        assert.ok(
            log.entries.some((e) => e.msg.includes("familiar secrets set research/tavily-api-key")),
        );
    });

    it("falls back to DuckDuckGo when the provider fails", async () => {
        const search = new FallbackSearch({
            secrets: secrets(true),
            log: new MockLogger(),
            engines: {
                firecrawl: () => engine("firecrawl", "fail"),
                duckduckgo: engine("duckduckgo", "ok"),
            },
        });
        const outcome = await search.search("firecrawl", "q", 5, signal);
        assert.equal(outcome.engine, "duckduckgo");
        assert.match(outcome.fallbackReason ?? "", /firecrawl is down/);
    });
});
