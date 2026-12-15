import assert from "node:assert/strict";
import { test } from "node:test";
import {
    describeNamespaceRefusal,
    effectiveOriginTopic,
    isToolVisibleInTopic,
    isTopicInNamespace,
    resolveMcpToolNamespaces,
    validateNamespace,
} from "./ToolNamespaces.js";

test("isTopicInNamespace matches the namespace itself and its sub-topics only", () => {
    assert.equal(isTopicInNamespace("mail", "mail"), true);
    assert.equal(isTopicInNamespace("mail:analyze", "mail"), true);
    assert.equal(isTopicInNamespace("mail:new:ms365", "mail:new"), true);
    assert.equal(isTopicInNamespace("mailbox", "mail"), false);
    assert.equal(isTopicInNamespace("mail", "mail:new"), false);
    assert.equal(isTopicInNamespace("chat:telegram", "mail"), false);
});

test("isToolVisibleInTopic: unrestricted tools are visible everywhere", () => {
    assert.equal(isToolVisibleInTopic([], "chat:web", "chat:web"), true);
});

test("isToolVisibleInTopic requires handler and origin inside the namespaces", () => {
    assert.equal(isToolVisibleInTopic(["mail"], "mail:send", "mail"), true);
    assert.equal(isToolVisibleInTopic(["mail"], "chat:web", "chat:web"), false);
    // A chat run that spawned a mail subagent must not reach mail tools.
    assert.equal(isToolVisibleInTopic(["mail"], "mail:send", "chat:web"), false);
    // Handler and origin may lie in different listed namespaces.
    assert.equal(isToolVisibleInTopic(["mail", "research"], "research:run", "mail"), true);
});

test("effectiveOriginTopic falls back to the handler topic", () => {
    assert.equal(effectiveOriginTopic(null, "mail:analyze"), "mail:analyze");
    assert.equal(effectiveOriginTopic("chat:web", "mail:analyze"), "chat:web");
});

test("validateNamespace accepts topic prefixes and rejects anything else", () => {
    validateNamespace("mail");
    validateNamespace("chat:telegram");
    assert.throws(() => validateNamespace(""), /not a valid topic prefix/);
    assert.throws(() => validateNamespace("mail/send"), /not a valid topic prefix/);
    assert.throws(() => validateNamespace("mail:"), /not a valid topic prefix/);
});

test("resolveMcpToolNamespaces unions every matching glob", () => {
    const map = { "send_*": ["mail"], search_threads: ["mail", "research"], "*_threads": ["chat"] };
    assert.deepEqual(resolveMcpToolNamespaces("send_message", map), ["mail"]);
    assert.deepEqual(resolveMcpToolNamespaces("search_threads", map), ["chat", "mail", "research"]);
    assert.deepEqual(resolveMcpToolNamespaces("get_profile", map), []);
});

test("describeNamespaceRefusal names tool, namespaces, handler and origin", () => {
    assert.match(
        describeNamespaceRefusal("gmail_send", ["mail"], "chat:web", "chat:web"),
        /gmail_send is only available to handlers in namespace\(s\) mail; this run's handler is chat:web/,
    );
    assert.match(
        describeNamespaceRefusal("gmail_send", ["mail"], "mail:send", "chat:web"),
        /handler is mail:send, its lineage originates at chat:web/,
    );
});
