import { definePlugin, SecretNotFoundError } from "@getfamiliar/shared";
import { buildCommands } from "./Commands.js";
import { clearApiKeyProvider, OPENAI_KEY_SECRET, setApiKeyProvider } from "./Whisper.js";

/**
 * Re-export the plugin's public library API. Sibling plugins
 * consume it as `import { transcribeAudio } from "@getfamiliar/plugin-transcribe-whisper"`.
 *
 * Cross-plugin imports are wired the same way as the existing
 * `@getfamiliar/shared` package: the consuming plugin adds
 * `"@getfamiliar/plugin-transcribe-whisper": "*"` to its `dependencies`, and npm's
 * workspace resolution does the rest.
 *
 * Note: `setApiKeyProvider` is intentionally **not** re-exported.
 * Callers never see Whisper's auth — the plugin reads its own key from
 * the secret store, wired up here in `prepare(ctx)`.
 */
export { formatTranscribedVoiceMessage, TRANSCRIPTION_HINT } from "./TranscribedMessage.js";
export { transcribeAudio } from "./Whisper.js";

/**
 * `transcribe-whisper` plugin manifest.
 *
 * "Library plugin": no event subscription, no workspace template;
 * its purpose is to expose {@link transcribeAudio} to other plugins.
 * The CLI subcommand (`familiar transcribe-whisper test <path>`) is
 * a smoke test for the OpenAI API key.
 *
 * The `prepare(ctx)` hook installs a key source that reads the OpenAI
 * key from the secret store (`inference/keys/openai`) on every call, so
 * sibling plugins can transcribe without thinking about authentication
 * and a changed key applies at once. `prepare` runs before any plugin's
 * `start` and before any plugin one-shot CLI command.
 *
 * A missing key is **not** fatal at boot — the host stays up and
 * `transcribeAudio` throws a clear error naming the secret at the first
 * call site. This lets users run the daemon for text-only flows (e.g.
 * telegram without voice) without an OpenAI key.
 */
export default definePlugin({
    id: "transcribe-whisper",
    host: {
        secrets: [OPENAI_KEY_SECRET],
        prepare: (ctx) => {
            setApiKeyProvider(async () => {
                try {
                    return (await ctx.secrets.get(OPENAI_KEY_SECRET)).reveal();
                } catch (error) {
                    if (error instanceof SecretNotFoundError) {
                        return undefined;
                    }
                    throw error;
                }
            });
        },
        stop: async () => {
            clearApiKeyProvider();
        },
        commands: (ctx) => buildCommands(ctx),
    },
});
