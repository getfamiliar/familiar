import type { AccessKind, ResearchRequest, ResearchStore } from "../store/ResearchStore.js";

/** One recorded access. */
interface MemoryAccess {
    readonly requestId: string;
    readonly kind: AccessKind;
    readonly target: string;
    readonly engine?: string;
    readonly outcome: string;
}

/**
 * In-memory stand-in for {@link ResearchStore} in tests: same methods,
 * same state rules, no postgres.
 */
export class MemoryResearchStore {
    readonly requests = new Map<string, ResearchRequest>();
    readonly accesses: MemoryAccess[] = [];
    private nextId = 1;

    /** @returns This store typed as the real one. */
    asStore(): ResearchStore {
        return this as unknown as ResearchStore;
    }

    async open(): Promise<void> {}

    async findActive(
        callerAgentrunId: string,
        queryHash: string,
    ): Promise<ResearchRequest | undefined> {
        return [...this.requests.values()].find(
            (r) =>
                r.callerAgentrunId === callerAgentrunId &&
                r.queryHash === queryHash &&
                r.state !== "failed",
        );
    }

    async create(input: {
        callerEventId: string;
        callerAgentrunId: string;
        query: string;
        queryHash: string;
        waitId: string;
        maxPageViews: number;
        maxSearches: number;
    }): Promise<ResearchRequest> {
        const request: ResearchRequest = {
            id: String(this.nextId++),
            ...input,
            researchEventId: null,
            state: "running",
            pageViews: 0,
            searches: 0,
            report: null,
            error: null,
            warnings: [],
        };
        this.requests.set(request.id, request);
        return request;
    }

    /** Insert a request in a given state (test setup). */
    seed(partial: Partial<ResearchRequest> & { researchEventId: string }): ResearchRequest {
        const request: ResearchRequest = {
            id: String(this.nextId++),
            callerEventId: "1",
            callerAgentrunId: "1",
            query: "q",
            queryHash: "h",
            waitId: "w",
            state: "running",
            pageViews: 0,
            searches: 0,
            maxPageViews: 2,
            maxSearches: 2,
            report: null,
            error: null,
            warnings: [],
            ...partial,
        };
        this.requests.set(request.id, request);
        return request;
    }

    private update(id: string, patch: Partial<ResearchRequest>): void {
        const current = this.requests.get(id);
        if (current) {
            this.requests.set(id, { ...current, ...patch });
        }
    }

    async setResearchEvent(requestId: string, eventId: string): Promise<void> {
        this.update(requestId, { researchEventId: eventId });
    }

    async setWait(requestId: string, waitId: string): Promise<void> {
        this.update(requestId, { waitId });
    }

    async get(requestId: string): Promise<ResearchRequest | undefined> {
        return this.requests.get(requestId);
    }

    async byWait(waitId: string): Promise<ResearchRequest | undefined> {
        return [...this.requests.values()].find((r) => r.waitId === waitId);
    }

    async runningByResearchEvent(eventId: string): Promise<ResearchRequest | undefined> {
        return [...this.requests.values()].find(
            (r) => r.researchEventId === eventId && r.state === "running",
        );
    }

    async listRunning(): Promise<ResearchRequest[]> {
        return [...this.requests.values()].filter((r) => r.state === "running");
    }

    async takeBudget(requestId: string, kind: AccessKind): Promise<number | null> {
        const r = this.requests.get(requestId);
        if (!r || r.state !== "running") {
            return null;
        }
        if (kind === "fetch") {
            if (r.pageViews >= r.maxPageViews) {
                return null;
            }
            this.update(requestId, { pageViews: r.pageViews + 1 });
            return r.maxPageViews - r.pageViews - 1;
        }
        if (r.searches >= r.maxSearches) {
            return null;
        }
        this.update(requestId, { searches: r.searches + 1 });
        return r.maxSearches - r.searches - 1;
    }

    async recordAccess(
        requestId: string,
        access: { kind: AccessKind; target: string; engine?: string; outcome: string },
    ): Promise<void> {
        this.accesses.push({ requestId, ...access });
    }

    async listFetchedUrls(requestId: string): Promise<string[]> {
        return [
            ...new Set(
                this.accesses
                    .filter(
                        (a) =>
                            a.requestId === requestId && a.kind === "fetch" && a.outcome === "ok",
                    )
                    .map((a) => a.target),
            ),
        ];
    }

    async listEngines(requestId: string): Promise<string[]> {
        return [
            ...new Set(
                this.accesses
                    .filter((a) => a.requestId === requestId && a.kind === "search" && a.engine)
                    .map((a) => a.engine as string),
            ),
        ];
    }

    async complete(
        requestId: string,
        report: string,
        warnings: readonly string[],
    ): Promise<boolean> {
        if (this.requests.get(requestId)?.state !== "running") {
            return false;
        }
        this.update(requestId, { state: "done", report, warnings });
        return true;
    }

    async fail(requestId: string, error: string): Promise<boolean> {
        if (this.requests.get(requestId)?.state !== "running") {
            return false;
        }
        this.update(requestId, { state: "failed", error });
        return true;
    }
}
