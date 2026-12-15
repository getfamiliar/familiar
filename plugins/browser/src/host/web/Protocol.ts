/**
 * Wire protocol between the browser plugin's page and its host controller.
 * No node imports: the page bundles this file.
 */

import type { AutomationParameter, AutomationSecret } from "../store/Automation.js";

/** WebSocket path of a recording (below `/plugins/browser`). */
export const RECORDING_SOCKET_PATH = "/recording";

/** Close codes of the recording socket. */
export const RECORDING_CLOSE_CODES = {
    protocolError: 4000,
    unknownRecording: 4004,
    finished: 4010,
} as const;

/** Page → host messages on the recording socket. */
export type RecordingClientMessage =
    | { readonly type: "attach"; readonly recordingId: string }
    | { readonly type: "chat"; readonly text: string }
    /** Stop the assistant's current turn (thinking, tool calls, test runs). */
    | { readonly type: "stop" }
    /** Hand the browser to the user (only before anything was recorded). */
    | { readonly type: "control-start" }
    /** One input of the user while in direct control. */
    | { readonly type: "control-input"; readonly event: ControlInputEvent }
    /** The user is done with direct control ("Stop direct control"). */
    | { readonly type: "control-stop" }
    /** The user's answer to the session cookie dialog after direct control. */
    | { readonly type: "control-finish"; readonly persistCookies: readonly CookieKey[] };

/** Longest text a paste in direct control may insert. */
export const MAX_PASTE_LENGTH = 10_000;

/** Keyboard modifiers as CDP counts them: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export type ControlModifiers = number;

/**
 * One input of the user in direct control. Coordinates are fractions
 * (0..1) of the screencast frame, so the page needs no browser sizes.
 */
export type ControlInputEvent =
    | {
          readonly kind: "mouse";
          readonly action: "move" | "down" | "up";
          readonly x: number;
          readonly y: number;
          readonly button: "none" | "left" | "middle" | "right";
          readonly clickCount: number;
          readonly modifiers: ControlModifiers;
      }
    | {
          readonly kind: "wheel";
          readonly x: number;
          readonly y: number;
          readonly deltaX: number;
          readonly deltaY: number;
          readonly modifiers: ControlModifiers;
      }
    | {
          readonly kind: "key";
          readonly action: "down" | "up";
          /** `KeyboardEvent.key`. */
          readonly key: string;
          /** `KeyboardEvent.code`. */
          readonly code: string;
          /** `KeyboardEvent.keyCode` (Windows virtual key code). */
          readonly keyCode: number;
          readonly modifiers: ControlModifiers;
      }
    /** Text pasted from the user's clipboard. */
    | { readonly kind: "paste"; readonly text: string };

/** Identifies a cookie (its value never leaves the host). */
export interface CookieKey {
    readonly domain: string;
    readonly name: string;
    readonly path: string;
}

/** Direct control of the browser by the user at the start of a recording. */
export interface DirectControlState {
    /** Whether the user may take control now (nothing recorded or asked yet). */
    readonly available: boolean;
    /** Whether the user is in control. */
    readonly active: boolean;
    /** URL of the tab the user sees (while active / finishing). */
    readonly url?: string;
    /**
     * Set after "Stop direct control" when the browser has session cookies:
     * the user decides which ones to keep beyond the browser's restart.
     */
    readonly pendingCookies?: readonly CookieKey[];
}

/** Host → page text messages (binary frames are JPEG screencast frames). */
export type RecordingServerMessage = { readonly type: "state"; readonly state: unknown };

/** WebSocket path of the live view of a run (below `/plugins/browser`). */
export const RUN_SOCKET_PATH = "/run-view";

/** Page → host messages on the run socket. */
export type RunViewClientMessage = { readonly type: "attach"; readonly runId: string };

/**
 * Host → page text messages on the run socket (binary frames are JPEG
 * screencast frames while the run's browser is open).
 */
export type RunViewServerMessage =
    | { readonly type: "run"; readonly run: RunDto }
    /** Log entries in order: the backlog first, then each new one. */
    | { readonly type: "log"; readonly entries: readonly RunLogEntry[] };

/**
 * One line of a run's log (`runs/<run>.jsonl`): `type` says what it is —
 * `run-start`, `parameters`, `browser-ready`, `llm` (a Stagehand model
 * call with prompt and answer), `event` (a runner event: `event` names
 * it), `healed-version`, `heal-not-saved`, `error`, `run-end`. Secret
 * values are replaced by `%variable%`.
 */
export interface RunLogEntry {
    readonly ts: string;
    readonly type: string;
    readonly [field: string]: unknown;
}

/** Row of the automation list. */
export interface AutomationListItem {
    readonly id: string;
    readonly description: string;
    /** Preview of the start page (image data URL); absent → placeholder. */
    readonly thumbnail?: string;
    readonly version: number;
    readonly updatedAt: string;
    readonly changeReason: "recorded" | "edited" | "healed" | "imported" | "copied";
    readonly lineCount: number;
    readonly lastRun?: RunDto;
    /** Set when the newest finished run failed: the automation needs the user. */
    readonly attention?: Attention;
    /** Whether a step depends on access unlocked by hand (it can be renewed). */
    readonly hasAccessGate: boolean;
}

/**
 * Why an automation needs the user: its newest finished run failed — at an
 * access gate (the access unlocked by hand expired) or elsewhere.
 */
export interface Attention {
    readonly kind: "access-expired" | "failed";
    /** When the failed run was started (ISO). */
    readonly since: string;
    readonly runId: string;
    /** The failed step's reason, or the run's error. */
    readonly reason: string;
}

/** A run as the UI shows it. */
export interface RunDto {
    readonly id: string;
    readonly automationId: string;
    /** `renewal`: the check after the user renewed the access by hand. */
    readonly origin: "agent" | "ui" | "renewal";
    readonly status: "queued" | "running" | "succeeded" | "failed" | "superseded";
    readonly prompt: string;
    readonly error: string | null;
    readonly healed: boolean;
    readonly versionUsed: number | null;
    readonly createdAt: string;
    readonly finishedAt: string | null;
    /** The script's result text, or why it failed. */
    readonly summary?: string;
    readonly files?: readonly { readonly name: string; readonly bytes: number }[];
    /** Elements the run had to find anew (`<method>:<target>`). */
    readonly healedElements?: readonly string[];
    readonly failure?: {
        /** Script line of the call that failed. */
        readonly line: number;
        readonly reason: string;
        /** A `gate` call failed: the access unlocked by hand expired. */
        readonly accessExpired?: boolean;
    };
    readonly hasFailureScreenshot: boolean;
}

/** Fields the detail page may change (PUT /api/automations/:id). */
export interface AutomationEditDto {
    readonly expectedVersion: number;
    readonly description: string;
    readonly domains: readonly string[];
    readonly requiresPrivileged: boolean;
}

/** POST /api/recordings. */
export interface RecordingStartDto {
    readonly automationId: string;
    readonly startUrl: string;
}

/** POST /api/imports: an exported automation (the file's JSON) and the id it gets here. */
export interface AutomationImportDto {
    readonly automationId: string;
    readonly automation: unknown;
}

/** POST /api/recordings/:id/save. */
export interface RecordingSaveDto {
    readonly description: string;
    readonly domains: readonly string[];
    readonly requiresPrivileged: boolean;
}

/** Lifecycle of a recording. */
export type RecordingStatus =
    | "starting"
    | "ready"
    | "working"
    | "waiting-input"
    | "review"
    | "saved"
    | "closed"
    | "failed";

/** A chat line of the recording. */
export interface RecordingMessage {
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly at: string;
    /** Set on the message announcing a result to review (shown as a preview). */
    readonly result?: RecordingResult;
    /** Files downloaded by the step this message reports. */
    readonly files?: readonly RecordingFile[];
    /** Set on the note that the assistant wrote or changed the script (opens it). */
    readonly scriptChanged?: boolean;
    /** Set on the note that a placeholder or secret was added (opens their tab). */
    readonly addedVariable?: {
        readonly kind: "parameter" | "secret";
        readonly name: string;
        readonly description: string;
    };
    /** Set on the note that the browser reached new domains (opens their tab). */
    readonly addedDomains?: readonly string[];
    /** Set on the notes of a test run the assistant started. */
    readonly testRun?: "started" | "passed" | "failed";
    /**
     * A remark the assistant made between two tool calls (not its answer
     * at the end of the turn): kept, shown quieter than the answer.
     */
    readonly interim?: boolean;
    /** Set on a request to do something outside the browser ("Your turn"). */
    readonly intervention?: {
        /** waiting: not done yet; done: the page shows it; stopped: given up or stopped. */
        readonly status: "waiting" | "done" | "stopped";
    };
}

/** A file the recording browser downloaded, fetchable while the recording lives. */
export interface RecordingFile {
    /** Download id, the file's address in `/api/recordings/:id/files/:fileId`. */
    readonly fileId: string;
    readonly name: string;
    readonly bytes: number;
}

/** Something the recording waits for from the user (never sent to the model). */
export interface PendingInput {
    readonly requestId: string;
    readonly kind: "secret" | "code";
    readonly variable: string;
    readonly label: string;
    /** For secrets: username / password / totp / other. */
    readonly secretKind?: AutomationSecret["kind"];
}

/** What the user reviews before saving. */
export interface RecordingResult {
    readonly description: string;
    /** The script's result text from its last full test run. */
    readonly summary: string;
    readonly files?: readonly RecordingFile[];
}

/** Snapshot sent to the web UI. */
export interface RecordingState {
    readonly recordingId: string;
    readonly automationId: string;
    readonly startUrl: string;
    readonly status: RecordingStatus;
    readonly error?: string;
    /** The automation's script as the assistant last wrote it. */
    readonly script: string;
    readonly parameters: readonly AutomationParameter[];
    readonly secrets: readonly AutomationSecret[];
    readonly visitedHosts: readonly string[];
    readonly suggestedDomains: readonly string[];
    readonly messages: readonly RecordingMessage[];
    /**
     * What the assistant is doing right now (live status, replaced on every
     * update); absent when it waits for the user.
     */
    readonly activity?: string;
    readonly pendingInput?: PendingInput;
    readonly result?: RecordingResult;
    readonly directControl: DirectControlState;
    /** Set when the recording edits a saved automation (saving makes a new version). */
    readonly editing?: RecordingEditing;
    /** `record` a new automation, `edit` one by chat, `renew` its access by hand. */
    readonly purpose: "record" | "edit" | "renew" | "import";
    /** Check of a renewal, once the user stopped direct control. */
    readonly renewal?: RenewalState;
}

/** The check after the user renewed an automation's access by hand. */
export interface RenewalState {
    readonly status: "checking" | "ok" | "failed";
    /** Why it failed. */
    readonly reason?: string;
}

/** The saved automation a recording edits, for the save form. */
export interface RecordingEditing {
    /** Version that was loaded; saving makes the next one. */
    readonly version: number;
    readonly description: string;
    readonly domains: readonly string[];
    readonly requiresPrivileged: boolean;
    /** Whether anything changed that saving would store. */
    readonly hasChanges: boolean;
}
