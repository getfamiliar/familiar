import * as React from "react";
import type {
    ChatApprovalDto,
    ChatFileDto,
    ChatHandlersDto,
    ChatHistoryDto,
    ChatMessageDto,
    ChatSecretRequestDto,
    ChatSecretResultDto,
    ChatSendResultDto,
    ChatServerEvent,
    ChatTurnDto,
} from "@/host/ChatProtocol";

/** History page size of the initial load and of "load earlier". */
const PAGE_SIZE = 50;

/** State and actions of the web chat. */
export interface ChatState {
    /** Visible messages, oldest first (hidden ones after `/clear` left out). */
    readonly messages: readonly ChatMessageDto[];
    /** Turns sent from this browser session or still in flight, by event id. */
    readonly turns: ReadonlyMap<string, ChatTurnDto>;
    /** Files of the loaded events (attachments and produced files), by event id. */
    readonly files: ReadonlyMap<string, readonly ChatFileDto[]>;
    /** Whether the initial history is loaded. */
    readonly isLoaded: boolean;
    /** Whether older messages exist on the server. */
    readonly hasMore: boolean;
    /** Whether the live connection is up. */
    readonly isConnected: boolean;
    /**
     * Whether a turn of this chat is running and no approval request is
     * open (while one is open, the next message is its answer).
     */
    readonly isBusy: boolean;
    /** Open approval requests on this chat, oldest first. */
    readonly approvals: readonly ChatApprovalDto[];
    /**
     * Allow or deny an approval request.
     *
     * @returns Whether the decision was recorded.
     */
    decideApproval(id: string, decision: "allow" | "deny", feedback?: string): Promise<boolean>;
    /** Open secret requests (`ask_secret`) on this chat, oldest first. */
    readonly secretRequests: readonly ChatSecretRequestDto[];
    /**
     * Enter a requested secret. The value goes to the host's secret store
     * and is not kept in the page.
     *
     * @returns The host's answer (a mismatch keeps the request open).
     */
    submitSecret(id: string, value: string): Promise<ChatSecretResultDto>;
    /** Decline a secret request. */
    cancelSecret(id: string): Promise<ChatSecretResultDto>;
    /** Last error to show (send refused, network), or null. */
    readonly error: string | null;
    /** Handler slash paths and builtins for autocompletion. */
    readonly commands: ChatHandlersDto;
    /** Your own earlier messages, oldest first (for ↑ / ↓ in the input). */
    readonly inputHistory: readonly string[];
    send(text: string, attachments?: readonly File[]): Promise<boolean>;
    loadOlder(): Promise<void>;
    clear(): void;
    dismissError(): void;
}

/**
 * Compare two message ids (bigint strings).
 *
 * @param a First id.
 * @param b Second id.
 * @returns Negative, zero or positive.
 */
function compareIds(a: string, b: string): number {
    const difference = BigInt(a) - BigInt(b);
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/**
 * Merge messages into a map keyed by id.
 *
 * @param current Current map.
 * @param incoming Messages to add.
 * @returns A new map.
 */
function mergeMessages(
    current: ReadonlyMap<string, ChatMessageDto>,
    incoming: readonly ChatMessageDto[],
): Map<string, ChatMessageDto> {
    const next = new Map(current);
    for (const message of incoming) {
        next.set(message.id, message);
    }
    return next;
}

/**
 * Fetch JSON from the chat API.
 *
 * @param url Request URL.
 * @param init Fetch options.
 * @returns The parsed body and status.
 * @throws {Error} On network errors and non-JSON answers; a 401 sends the
 *   browser to the login page.
 */
async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
    const res = await fetch(url, {
        ...init,
        headers: { accept: "application/json", ...init?.headers },
    });
    if (res.status === 401) {
        window.location.assign("/login");
    }
    const body = (await res.json()) as T;
    return { status: res.status, body };
}

/**
 * The web chat's data: history (paged), live messages and turn progress
 * from the server-sent events, sending, and the client-side `/clear`.
 *
 * @param apiBase Base URL of the chat API (`/plugins/web-chat/api`).
 * @returns The chat state and actions.
 */
export function useChat(apiBase: string): ChatState {
    const [messages, setMessages] = React.useState<ReadonlyMap<string, ChatMessageDto>>(new Map());
    const [turns, setTurns] = React.useState<ReadonlyMap<string, ChatTurnDto>>(new Map());
    const [files, setFiles] = React.useState<ReadonlyMap<string, readonly ChatFileDto[]>>(
        new Map(),
    );
    /** Merge the per-event files of a history page. */
    const mergeFiles = React.useCallback((page: ChatHistoryDto) => {
        setFiles((current) => {
            const next = new Map(current);
            for (const [eventId, eventFiles] of Object.entries(page.files)) {
                next.set(eventId, eventFiles);
            }
            return next;
        });
    }, []);
    const [isLoaded, setIsLoaded] = React.useState(false);
    const [hasMore, setHasMore] = React.useState(false);
    const [isConnected, setIsConnected] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [clearedThrough, setClearedThrough] = React.useState<string | null>(null);
    const [commands, setCommands] = React.useState<ChatHandlersDto>({ handlers: [], builtins: [] });
    const [approvals, setApprovals] = React.useState<ReadonlyMap<string, ChatApprovalDto>>(
        new Map(),
    );
    const [secretRequests, setSecretRequests] = React.useState<
        ReadonlyMap<string, ChatSecretRequestDto>
    >(new Map());

    /** Fetch the newest page; only the initial load decides `hasMore`. */
    const loadLatest = React.useCallback(
        async (isInitial: boolean) => {
            const { body } = await fetchJson<ChatHistoryDto>(
                `${apiBase}/messages?limit=${PAGE_SIZE}`,
            );
            setMessages((current) => mergeMessages(current, body.messages));
            mergeFiles(body);
            if (isInitial) {
                setHasMore(body.hasMore);
                setIsLoaded(true);
            }
        },
        [apiBase, mergeFiles],
    );

    React.useEffect(() => {
        loadLatest(true).catch((err: unknown) =>
            setError(`Could not load the chat: ${String(err)}`),
        );
        fetchJson<ChatHandlersDto>(`${apiBase}/handlers`)
            .then(({ body }) => setCommands(body))
            .catch(() => {});
    }, [apiBase, loadLatest]);

    React.useEffect(() => {
        const source = new EventSource(`${apiBase}/events`);
        let hasOpened = false;
        source.onopen = () => {
            setIsConnected(true);
            if (hasOpened) {
                // Reconnected: fetch what arrived while the stream was down.
                loadLatest(false).catch(() => {});
            }
            hasOpened = true;
        };
        source.onerror = () => setIsConnected(false);
        const onEvent = (raw: MessageEvent<string>) => {
            const event = JSON.parse(raw.data) as ChatServerEvent;
            if (event.type === "snapshot") {
                setApprovals(new Map(event.approvals.map((approval) => [approval.id, approval])));
                setSecretRequests(
                    new Map(event.secretRequests.map((request) => [request.id, request])),
                );
                setTurns((current) => {
                    const next = new Map(current);
                    // The snapshot holds every running turn of the hub: a turn
                    // still running here but missing there ended while the
                    // stream was down (or the daemon restarted). Settle it so
                    // it does not block the send button forever.
                    const snapshotIds = new Set(event.turns.map((turn) => turn.eventId));
                    for (const [eventId, turn] of current) {
                        if (turn.state === "running" && !snapshotIds.has(eventId)) {
                            next.set(eventId, { ...turn, state: "done" });
                        }
                    }
                    for (const turn of event.turns) {
                        next.set(turn.eventId, turn);
                    }
                    return next;
                });
            } else if (event.type === "approval") {
                setApprovals((current) => {
                    const next = new Map(current);
                    if (event.approval.status === "pending") {
                        next.set(event.approval.id, event.approval);
                    } else {
                        next.delete(event.approval.id);
                    }
                    return next;
                });
            } else if (event.type === "secretRequest") {
                setSecretRequests((current) => {
                    const next = new Map(current);
                    if (event.secretRequest.status === "pending") {
                        next.set(event.secretRequest.id, event.secretRequest);
                    } else {
                        next.delete(event.secretRequest.id);
                    }
                    return next;
                });
            } else if (event.type === "turn") {
                setTurns((current) => new Map(current).set(event.turn.eventId, event.turn));
            } else if (event.type === "files") {
                setFiles((current) => new Map(current).set(event.eventId, event.files));
            } else {
                setMessages((current) => mergeMessages(current, [event.message]));
            }
        };
        for (const type of ["snapshot", "turn", "message", "files", "approval", "secretRequest"]) {
            source.addEventListener(type, onEvent as EventListener);
        }
        return () => source.close();
    }, [apiBase, loadLatest]);

    const sorted = React.useMemo(
        () => [...messages.values()].sort((a, b) => compareIds(a.id, b.id)),
        [messages],
    );
    const visible = React.useMemo(
        () =>
            clearedThrough === null
                ? sorted
                : sorted.filter((message) => compareIds(message.id, clearedThrough) > 0),
        [sorted, clearedThrough],
    );
    const inputHistory = React.useMemo(
        () => sorted.filter((message) => message.role === "user").map((message) => message.text),
        [sorted],
    );
    const openApprovals = React.useMemo(
        () =>
            [...approvals.values()].sort((a, b) =>
                a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
            ),
        [approvals],
    );
    const isBusy = React.useMemo(
        () =>
            openApprovals.length === 0 &&
            [...turns.values()].some((turn) => turn.state === "running"),
        [turns, openApprovals],
    );

    const decideApproval = React.useCallback(
        async (id: string, decision: "allow" | "deny", feedback?: string): Promise<boolean> => {
            try {
                const { status, body } = await fetchJson<{ message?: string; error?: string }>(
                    `${apiBase}/approvals/${encodeURIComponent(id)}`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ decision, feedback }),
                    },
                );
                if (status >= 400) {
                    setError(body.error ?? body.message ?? `Decision failed (HTTP ${status})`);
                    return false;
                }
                return true;
            } catch (err) {
                setError(`Decision failed: ${err instanceof Error ? err.message : String(err)}`);
                return false;
            }
        },
        [apiBase],
    );

    const openSecretRequests = React.useMemo(
        () =>
            [...secretRequests.values()].sort((a, b) =>
                a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
            ),
        [secretRequests],
    );

    const postSecret = React.useCallback(
        async (url: string, body: object | undefined): Promise<ChatSecretResultDto> => {
            try {
                const { body: answer } = await fetchJson<
                    Partial<ChatSecretResultDto> & { error?: string }
                >(url, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: body === undefined ? undefined : JSON.stringify(body),
                });
                return {
                    isAccepted: answer.isAccepted === true,
                    message: answer.message ?? answer.error ?? "Unexpected answer.",
                };
            } catch (err) {
                return {
                    isAccepted: false,
                    message: `Sending failed: ${err instanceof Error ? err.message : String(err)}`,
                };
            }
        },
        [],
    );

    const submitSecret = React.useCallback(
        (id: string, value: string) =>
            postSecret(`${apiBase}/secret-requests/${encodeURIComponent(id)}`, { value }),
        [apiBase, postSecret],
    );

    const cancelSecret = React.useCallback(
        (id: string) =>
            postSecret(`${apiBase}/secret-requests/${encodeURIComponent(id)}/cancel`, undefined),
        [apiBase, postSecret],
    );

    const send = React.useCallback(
        async (text: string, attachments: readonly File[] = []): Promise<boolean> => {
            try {
                let init: RequestInit;
                if (attachments.length > 0) {
                    const form = new FormData();
                    form.append("text", text);
                    for (const file of attachments) {
                        form.append("files", file, file.name);
                    }
                    init = { method: "POST", body: form };
                } else {
                    init = {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ text }),
                    };
                }
                const { status, body } = await fetchJson<ChatSendResultDto>(
                    `${apiBase}/messages`,
                    init,
                );
                if ("error" in body) {
                    setError(body.error);
                    return false;
                }
                if (status >= 400) {
                    setError(`Sending failed (HTTP ${status})`);
                    return false;
                }
                setError(null);
                setTurns((current) =>
                    current.has(body.eventId)
                        ? current
                        : new Map(current).set(body.eventId, {
                              eventId: body.eventId,
                              state: "running",
                              runs: [],
                              steps: [],
                              error: null,
                          }),
                );
                return true;
            } catch (err) {
                setError(`Sending failed: ${err instanceof Error ? err.message : String(err)}`);
                return false;
            }
        },
        [apiBase],
    );

    const loadOlder = React.useCallback(async () => {
        const oldest = sorted[0];
        if (oldest === undefined) {
            return;
        }
        try {
            const { body } = await fetchJson<ChatHistoryDto>(
                `${apiBase}/messages?limit=${PAGE_SIZE}&before=${oldest.id}`,
            );
            setMessages((current) => mergeMessages(current, body.messages));
            mergeFiles(body);
            setHasMore(body.hasMore);
        } catch (err) {
            setError(`Could not load earlier messages: ${String(err)}`);
        }
    }, [apiBase, sorted, mergeFiles]);

    const clear = React.useCallback(() => {
        const newest = sorted.at(-1);
        setClearedThrough(newest?.id ?? null);
        setTurns((current) => new Map([...current].filter(([, turn]) => turn.state === "running")));
        setHasMore(false);
    }, [sorted]);

    return {
        messages: visible,
        turns,
        files,
        isLoaded,
        hasMore: hasMore && clearedThrough === null,
        isConnected,
        isBusy,
        approvals: openApprovals,
        decideApproval,
        secretRequests: openSecretRequests,
        submitSecret,
        cancelSecret,
        error,
        commands,
        inputHistory,
        send,
        loadOlder,
        clear,
        dismissError: () => setError(null),
    };
}
