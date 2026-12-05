import OpenAI, { toFile } from "openai";

/** Secret holding the OpenAI API key (the core inference key convention). */
export const OPENAI_KEY_SECRET = "inference/keys/openai";

/**
 * Module-private source of the OpenAI key, installed by the plugin's
 * `prepare(ctx)` hook (see `index.ts`) and asked on every
 * {@link transcribeAudio} call, so a key changed with `familiar secrets
 * set` applies at once. Resolves to `undefined` when no key is stored.
 *
 * Module-level rather than parameter-passed so callers in other
 * plugins don't have to know about — or read — Whisper's
 * authentication: `transcribeAudio(audio, name)` is the entire
 * surface they see.
 */
let apiKeyProvider: (() => Promise<string | undefined>) | undefined;

/**
 * Install the source of the OpenAI API key. Idempotent; a later call
 * replaces the earlier provider (plugin restart).
 *
 * @param provider Returns the key, or `undefined` when none is stored.
 */
export function setApiKeyProvider(provider: () => Promise<string | undefined>): void {
    apiKeyProvider = provider;
}

/** Forget the key source (plugin stop); transcription then fails with "not initialized". */
export function clearApiKeyProvider(): void {
    apiKeyProvider = undefined;
}

/**
 * Transcribe a buffered audio file using OpenAI's Whisper API
 * (model `whisper-1`).
 *
 * `filename` is used only so OpenAI can infer the audio format from
 * the extension (e.g. `.ogg`, `.m4a`, `.mp3`, `.wav`, `.webm`,
 * `.flac`); the `audio` Buffer holds the actual bytes. Whisper
 * auto-detects the spoken language, so no language hint is needed.
 *
 * Errors propagate to the caller as plain `Error`s — the SDK throws
 * `OpenAI.APIError` for HTTP failures, which carries enough context
 * (`status`, `message`) for the caller to handle. Whisper's per-
 * request limit is 25 MB; we don't pre-validate, so an oversize file
 * surfaces as a clear API error.
 *
 * @param audio The raw audio bytes.
 * @param filename The original filename (only the extension matters).
 * @returns The transcribed text.
 * @throws If the plugin is not initialized, no key is stored, or the API call fails.
 */
export async function transcribeAudio(audio: Buffer, filename: string): Promise<string> {
    if (apiKeyProvider === undefined) {
        throw new Error(
            "transcribe-whisper is not initialized: run inside the host daemon (or a familiar CLI command) so the plugin's prepare(ctx) hook fires.",
        );
    }
    const apiKey = await apiKeyProvider();
    if (apiKey === undefined || apiKey === "") {
        throw new Error(
            `transcribe-whisper has no OpenAI API key — store it with "familiar secrets set ${OPENAI_KEY_SECRET}".`,
        );
    }
    const client = new OpenAI({ apiKey });
    const file = await toFile(audio, filename);
    const result = await client.audio.transcriptions.create({
        file,
        model: "whisper-1",
    });
    return result.text;
}
