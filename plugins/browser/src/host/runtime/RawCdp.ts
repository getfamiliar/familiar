/** A CDP event as delivered to {@link RawCdp.on} listeners. */
export interface CdpEvent {
    readonly method: string;
    readonly params: Record<string, unknown>;
    readonly sessionId?: string;
}

/**
 * Minimal browser-level CDP client over Node's built-in WebSocket, for the
 * experiments' own checks (screencast, downloads, request interception)
 * next to Stagehand's connection.
 */
export class RawCdp {
    private nextId = 1;
    private readonly pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    private readonly listeners = new Set<(event: CdpEvent) => void>();

    private constructor(private readonly socket: WebSocket) {
        socket.addEventListener("message", (message) => {
            const data = JSON.parse(String(message.data)) as {
                id?: number;
                result?: unknown;
                error?: { message: string };
                method?: string;
                params?: Record<string, unknown>;
                sessionId?: string;
            };
            if (data.id !== undefined) {
                const waiter = this.pending.get(data.id);
                this.pending.delete(data.id);
                if (data.error) {
                    waiter?.reject(new Error(data.error.message));
                } else {
                    waiter?.resolve(data.result);
                }
                return;
            }
            if (data.method !== undefined) {
                const event: CdpEvent = {
                    method: data.method,
                    params: data.params ?? {},
                    ...(data.sessionId === undefined ? {} : { sessionId: data.sessionId }),
                };
                for (const listener of this.listeners) {
                    listener(event);
                }
            }
        });
    }

    /**
     * Open a connection.
     *
     * @param wsUrl Browser WebSocket URL (through the gateway).
     * @param headers Handshake headers (the gateway token).
     * @returns The connected client.
     */
    static async connect(wsUrl: string, headers: Record<string, string>): Promise<RawCdp> {
        // Node's (undici) WebSocket accepts a non-standard `{ headers }` init.
        const socket = new WebSocket(wsUrl, { headers } as unknown as string[]);
        await new Promise<void>((resolve, reject) => {
            socket.addEventListener("open", () => resolve(), { once: true });
            socket.addEventListener(
                "error",
                () => reject(new Error(`WebSocket to ${wsUrl} failed`)),
                {
                    once: true,
                },
            );
        });
        return new RawCdp(socket);
    }

    /**
     * Send a command and await its result.
     *
     * @param method CDP method.
     * @param params Parameters.
     * @param sessionId Flattened target session, if any.
     * @returns The command result.
     */
    send<T = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
    ): Promise<T> {
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            this.pending.set(id, {
                resolve: resolve as (v: unknown) => void,
                // CDP errors ("Internal error") do not say which command failed.
                reject: (error) => reject(new Error(`CDP ${method}: ${error.message}`)),
            });
            this.socket.send(
                JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
            );
        });
    }

    /**
     * Subscribe to events.
     *
     * @param listener Callback per event.
     * @returns Unsubscribe function.
     */
    on(listener: (event: CdpEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * Wait for the first event matching a predicate.
     *
     * @param predicate Match function.
     * @param timeoutMs Give up after this long.
     * @returns The event.
     */
    waitFor(predicate: (event: CdpEvent) => boolean, timeoutMs = 15_000): Promise<CdpEvent> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                off();
                reject(new Error(`Timed out after ${timeoutMs} ms waiting for a CDP event`));
            }, timeoutMs);
            const off = this.on((event) => {
                if (predicate(event)) {
                    clearTimeout(timer);
                    off();
                    resolve(event);
                }
            });
        });
    }

    /**
     * Open a new page target and attach to it (flattened session).
     *
     * @param url Initial URL.
     * @returns Target id and session id.
     */
    async openPage(url = "about:blank"): Promise<{ targetId: string; sessionId: string }> {
        const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url });
        const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
        });
        await this.send("Page.enable", {}, sessionId);
        await this.send("Runtime.enable", {}, sessionId);
        return { targetId, sessionId };
    }

    /**
     * Navigate a page and wait for its load event.
     *
     * @param sessionId Page session.
     * @param url Target URL.
     * @param timeoutMs Load timeout.
     * @returns The navigate result (may carry `errorText`).
     */
    async navigate(
        sessionId: string,
        url: string,
        timeoutMs = 30_000,
    ): Promise<{ errorText?: string }> {
        const loaded = this.waitFor(
            (e) => e.method === "Page.loadEventFired" && e.sessionId === sessionId,
            timeoutMs,
        ).catch(() => undefined);
        const result = await this.send<{ errorText?: string }>("Page.navigate", { url }, sessionId);
        if (result.errorText === undefined) {
            await loaded;
        }
        return result;
    }

    /**
     * Evaluate an expression in a page and return its value.
     *
     * @param sessionId Page session.
     * @param expression JavaScript expression (awaited, returned by value).
     * @returns The value.
     */
    async evaluate<T>(sessionId: string, expression: string): Promise<T> {
        const { result, exceptionDetails } = await this.send<{
            result: { value: T };
            exceptionDetails?: { text: string };
        }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) {
            throw new Error(`evaluate failed: ${exceptionDetails.text}`);
        }
        return result.value;
    }

    /** Close the socket. */
    close(): void {
        this.socket.close();
    }
}
