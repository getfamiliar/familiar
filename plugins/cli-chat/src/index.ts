import path from "node:path";
import { definePlugin, type HostContext } from "@getfamiliar/shared";
import { defineCommand } from "citty";
import { CLI_CHANNEL, CLI_CHAT_TOPIC, runOneShot, runRepl } from "./Repl.js";

/**
 * cli-chat plugin.
 *
 * `familiar cli-chat` (no message) launches an interactive REPL with
 * an inquirer-based prompt, tab-completion for direct handler calls
 * (`/topic/sub/handler …`), and an ora spinner that summarises the
 * active agentrun while permanent `↳` lines accumulate above it.
 *
 * `familiar cli-chat "<message>"` emits one event and renders the
 * same spinner-driven output until the event settles. With
 * `--return`, the command suppresses the spinner and prints only the
 * final assistant text — handy for scripting.
 */
export default definePlugin({
    id: "cli-chat",
    workspaceTemplate: path.join(import.meta.dirname, "..", "workspace-template"),
    host: {
        // In the daemon: tell the host the cli channel takes secret input
        // (`ask_secret`). The REPL runs in its own process and watches the
        // requests through the database, so showing needs no daemon code.
        start: async (ctx) => {
            ctx.secretInput.registerChannel(CLI_CHANNEL, {
                show: async () => null,
                close: async () => {},
            });
        },
        stop: async () => {
            // The host drops the channel registration on restart.
        },
        main: (ctx) => cliChatCommand(ctx),
        getEmittedEvents: () => [
            {
                topic: CLI_CHAT_TOPIC,
                description: "The user typed a chat message in `familiar cli-chat`.",
            },
        ],
    },
});

function cliChatCommand(ctx: HostContext) {
    return defineCommand({
        meta: {
            name: "cli-chat",
            description: "Interactive chat, or one-shot send with a message argument.",
        },
        args: {
            message: {
                type: "positional",
                required: false,
                description: "Optional one-shot message; with this set, no REPL is started.",
            },
            return: {
                type: "boolean",
                default: false,
                description:
                    "One-shot only: print only the final assistant text and exit (for scripting).",
            },
        },
        async run({ args }) {
            const message = typeof args.message === "string" ? args.message : "";
            if (message.length > 0) {
                const code = await runOneShot(ctx, message, { returnOnly: args.return === true });
                process.exit(code);
            }
            if (args.return === true) {
                process.stderr.write("--return requires a message argument\n");
                process.exit(2);
            }
            await runRepl(ctx);
        },
    });
}
