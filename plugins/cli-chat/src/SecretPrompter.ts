import {
    type HostContext,
    isSecretInputMatch,
    renderMarkdown,
    type SecretInputView,
} from "@getfamiliar/shared";
import { password } from "@inquirer/prompts";
import chalk from "chalk";

/** Asks the user for one value; `null` means "cancel". */
export type SecretAsker = (view: SecretInputView, signal: AbortSignal) => Promise<string | null>;

/** Hooks the REPL lends the prompter while it owns the terminal. */
export interface TerminalLease {
    /** Take the spinner off the screen. */
    pause(): void;
    /** Put it back. */
    resume(): void;
}

/** Options of {@link SecretPrompter}. */
export interface SecretPrompterOptions {
    /** Chat channel id (`cli`). */
    readonly channelId: string;
    /** Called when a new request arrives (the REPL interrupts its idle prompt or drains). */
    readonly onArrival: () => void;
    /** Asks for the value; defaults to a masked inquirer prompt. */
    readonly ask?: SecretAsker;
    /** Output sink; defaults to stdout. */
    readonly write?: (text: string) => void;
}

/**
 * The cli-chat side of secret input (`ask_secret`). cli-chat runs in its
 * own process, so the daemon can't call it: requests for the `cli`
 * channel are watched through the database, the user types the value
 * into a masked prompt, and it goes to the daemon through the
 * admin-token gateway (`ctx.secretInput.submit`). The value is never
 * echoed, logged or kept.
 */
export class SecretPrompter {
    private readonly ctx: HostContext;
    private readonly options: SecretPrompterOptions;
    private readonly ask: SecretAsker;
    private readonly write: (text: string) => void;
    /** Open requests not asked yet, by id (insertion order = arrival order). */
    private readonly queue = new Map<string, SecretInputView>();
    /** Aborts the prompt of a request that was settled elsewhere (expired, superseded). */
    private readonly running = new Map<string, AbortController>();
    private unsubscribe: (() => void) | undefined;
    private drainChain: Promise<void> = Promise.resolve();

    /**
     * @param ctx Host context of the cli-chat process.
     * @param options Channel, arrival hook, optional asker and output sink.
     */
    constructor(ctx: HostContext, options: SecretPrompterOptions) {
        this.ctx = ctx;
        this.options = options;
        this.ask = options.ask ?? askWithInquirer;
        this.write = options.write ?? ((text) => process.stdout.write(text));
    }

    /** Watch the channel and queue the requests already open. */
    async start(): Promise<void> {
        this.unsubscribe = await this.ctx.secretInput.subscribe(this.options.channelId, (view) =>
            this.onChange(view),
        );
        for (const view of await this.ctx.secretInput.listPending(this.options.channelId)) {
            this.onChange(view);
        }
    }

    /** Stop watching and abort a running prompt. */
    stop(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        for (const controller of this.running.values()) {
            controller.abort();
        }
        this.queue.clear();
    }

    /** @returns Whether a request waits to be asked. */
    hasPending(): boolean {
        return this.queue.size > 0;
    }

    /**
     * Ask every queued request, one at a time. Concurrent calls chain.
     *
     * @param lease Spinner hooks while a turn owns the screen, if any.
     */
    drain(lease?: TerminalLease): Promise<void> {
        const run = this.drainChain.then(() => this.drainNow(lease));
        this.drainChain = run.catch(() => undefined);
        return run;
    }

    /** A request was inserted or changed. */
    private onChange(view: SecretInputView): void {
        if (view.status !== "pending") {
            this.queue.delete(view.id);
            this.running.get(view.id)?.abort();
            return;
        }
        if (this.queue.has(view.id) || this.running.has(view.id)) {
            return;
        }
        this.queue.set(view.id, view);
        this.options.onArrival();
    }

    /** Worker of {@link drain}. */
    private async drainNow(lease: TerminalLease | undefined): Promise<void> {
        if (this.queue.size === 0) {
            return;
        }
        lease?.pause();
        try {
            for (const view of this.queue.values()) {
                this.queue.delete(view.id);
                await this.askOne(view);
            }
        } finally {
            lease?.resume();
        }
    }

    /** Ask for one value until the host takes it, the user cancels or the request closes. */
    private async askOne(view: SecretInputView): Promise<void> {
        const controller = new AbortController();
        this.running.set(view.id, controller);
        try {
            this.write(`\n${describeRequest(view)}\n`);
            for (;;) {
                let value: string | null;
                try {
                    value = await this.ask(view, controller.signal);
                } catch (err) {
                    if (controller.signal.aborted) {
                        this.write(chalk.gray("The secret request was closed.\n\n"));
                        return;
                    }
                    if (isPromptExit(err)) {
                        value = null;
                    } else {
                        throw err;
                    }
                }
                const result =
                    value === null
                        ? await this.ctx.secretInput.cancel({
                              id: view.id,
                              channelId: this.options.channelId,
                              cancelledBy: "cli",
                          })
                        : await this.ctx.secretInput.submit({
                              id: view.id,
                              channelId: this.options.channelId,
                              value,
                              submittedBy: "cli",
                          });
                if (result.isAccepted) {
                    this.write(`${chalk.green(result.message)}\n\n`);
                    return;
                }
                this.write(`${chalk.red(result.message)}\n`);
                const isStillOpen = (
                    await this.ctx.secretInput.listPending(this.options.channelId)
                ).some((pending) => pending.id === view.id);
                if (!isStillOpen) {
                    this.write("\n");
                    return;
                }
            }
        } finally {
            this.running.delete(view.id);
        }
    }
}

/**
 * The text shown above the prompt.
 *
 * @param view The request.
 * @returns Rendered lines.
 */
export function describeRequest(view: SecretInputView): string {
    const lines = [
        chalk.cyan.bold(
            `🔑 ${view.isOneTime ? "A code is needed" : "The assistant needs a secret"}: ${view.title}`,
        ),
    ];
    if (view.description !== null) {
        lines.push(renderMarkdown(view.description).trimEnd());
    }
    lines.push(
        chalk.gray(
            view.isOneTime
                ? "Used once and not stored; the assistant never sees it. Leave empty to cancel."
                : `Stored encrypted as ${view.secretName}${view.isOverwrite ? " (replaces the existing secret)" : ""}; the assistant never sees it. Leave empty to cancel.`,
        ),
    );
    return lines.join("\n");
}

/** The default asker: a masked inquirer prompt checking the pattern. */
async function askWithInquirer(view: SecretInputView, signal: AbortSignal): Promise<string | null> {
    const value = await password(
        {
            message: view.title,
            mask: "*",
            validate: (input) =>
                input.length === 0 ||
                isSecretInputMatch(view.pattern, input) ||
                "The value does not have the expected format.",
        },
        { signal },
    );
    return value.length === 0 ? null : value;
}

/** Whether inquirer ended the prompt because the user pressed Ctrl-C. */
function isPromptExit(err: unknown): boolean {
    return err instanceof Error && err.name === "ExitPromptError";
}
