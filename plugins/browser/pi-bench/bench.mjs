// Browser benchmark helper for the Raspberry Pi (Familiar browser spike, E7).
// Runs inside a node:24-slim sidecar that shares the browser container's
// network namespace, so Chromium's loopback-only CDP port is reachable.
// Usage: node bench.mjs page-bench <cdpPort>
// Prints one JSON object to stdout.

const [, , mode, portArg] = process.argv;
const port = Number(portArg ?? 9222);

/** Minimal CDP client over Node's built-in WebSocket. */
async function connect(wsUrl) {
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
        socket.addEventListener("open", resolve, { once: true });
        socket.addEventListener("error", () => reject(new Error(`cannot open ${wsUrl}`)), { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    const listeners = new Set();
    socket.addEventListener("message", (message) => {
        const data = JSON.parse(String(message.data));
        if (data.id !== undefined) {
            const waiter = pending.get(data.id);
            pending.delete(data.id);
            if (data.error) waiter?.reject(new Error(data.error.message));
            else waiter?.resolve(data.result);
            return;
        }
        for (const listener of listeners) listener(data);
    });
    return {
        send(method, params = {}, sessionId) {
            const id = nextId++;
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
            });
        },
        on(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        close() {
            socket.close();
        },
    };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Navigate and time until the load event (or timeout). */
async function timedNavigate(cdp, sessionId, url, timeoutMs = 45000) {
    const started = Date.now();
    const loaded = new Promise((resolve) => {
        const timer = setTimeout(() => {
            off();
            resolve(false);
        }, timeoutMs);
        const off = cdp.on((event) => {
            if (event.method === "Page.loadEventFired" && event.sessionId === sessionId) {
                clearTimeout(timer);
                off();
                resolve(true);
            }
        });
    });
    const result = await cdp.send("Page.navigate", { url }, sessionId);
    const ok = result.errorText ? false : await loaded;
    return { url, ok, ms: Date.now() - started, errorText: result.errorText ?? null };
}

async function pageBench() {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const cdp = await connect(version.webSocketDebuggerUrl);
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    const loads = [];
    for (const url of [
        "https://books.toscrape.com/",
        "https://books.toscrape.com/catalogue/category/books/travel_2/index.html",
        "https://www.spiegel.de/",
        "https://www.heise.de/",
    ]) {
        loads.push(await timedNavigate(cdp, sessionId, url));
        await sleep(1500);
    }
    // Screencast: 5 s of smooth scrolling on a long page.
    await timedNavigate(cdp, sessionId, "https://books.toscrape.com/");
    let frames = 0;
    cdp.on((event) => {
        if (event.method === "Page.screencastFrame" && event.sessionId === sessionId) {
            frames++;
            cdp.send("Page.screencastFrameAck", { sessionId: event.params.sessionId }, sessionId).catch(() => {});
        }
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1440, maxHeight: 900 }, sessionId);
    await cdp.send(
        "Runtime.evaluate",
        {
            expression:
                "new Promise((resolve) => { const end = Date.now() + 5000; const step = () => { window.scrollBy(0, 4); if (Date.now() < end) requestAnimationFrame(step); else resolve(true); }; step(); })",
            awaitPromise: true,
        },
        sessionId,
    );
    await cdp.send("Page.stopScreencast", {}, sessionId);
    // Cost of one CDP round trip and of a real mouse click (what a replayed act() does).
    const rtt = [];
    for (let i = 0; i < 20; i++) {
        const t = performance.now();
        await cdp.send("Runtime.evaluate", { expression: "1" }, sessionId);
        rtt.push(Math.round((performance.now() - t) * 10) / 10);
    }
    rtt.sort((a, b) => a - b);
    const clickStart = performance.now();
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await cdp.send(
            "Input.dispatchMouseEvent",
            { type, x: 200, y: 200, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 },
            sessionId,
        );
    }
    const clickMs = Math.round((performance.now() - clickStart) * 10) / 10;
    cdp.close();
    return {
        browser: version.Browser,
        loads,
        screencast: { seconds: 5, frames, fps: Math.round((frames / 5) * 10) / 10 },
        cdpRoundTripMs: { p50: rtt[10], max: rtt[19] },
        dispatchedClickMs: clickMs,
    };
}

if (mode === "page-bench") {
    pageBench()
        .then((result) => {
            process.stdout.write(`${JSON.stringify(result)}\n`);
            process.exit(0);
        })
        .catch((error) => {
            process.stdout.write(`${JSON.stringify({ error: String(error?.message ?? error) })}\n`);
            process.exit(1);
        });
} else {
    process.stderr.write("usage: node bench.mjs page-bench <cdpPort>\n");
    process.exit(2);
}
