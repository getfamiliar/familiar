import type { EmittedEventDescriptor } from "@getfamiliar/shared";
import {
    APPROVAL_ANSWER_TOPIC,
    APPROVAL_NOTICE_TOPIC,
    APPROVAL_REQUEST_TOPIC,
    APPROVAL_SUMMARY_TOPIC,
} from "../approvals/ApprovalService.js";
import { CHAT_COMPACTION_TOPIC } from "../chat/ChatCompactor.js";
import {
    WORKSPACE_APPLY_NOTE_TOPIC,
    WORKSPACE_MERGE_FILE_TOPIC,
} from "../workspace/WorkspaceMergeCoordinator.js";

/**
 * Event topics the host itself emits, independent of any plugin. Listed
 * by `familiar events list-topics` next to the plugins' `getEmittedEvents`
 * declarations. Cron and deferred `schedule_subagent` events are not
 * here: their topics come from the workspace / the agent, not the host.
 */
export const CORE_EMITTED_EVENTS: readonly EmittedEventDescriptor[] = [
    {
        topic: CHAT_COMPACTION_TOPIC,
        isExactTopic: true,
        description:
            "The chat history grew past the compaction threshold and should be summarized.",
    },
    {
        topic: WORKSPACE_MERGE_FILE_TOPIC,
        isExactTopic: true,
        description:
            "After a daemon start: one workspace file that both its template and the user changed needs merging (one event per file).",
    },
    {
        topic: WORKSPACE_APPLY_NOTE_TOPIC,
        isExactTopic: true,
        description:
            "After a daemon start: one new workspace update note needs applying (one event per note).",
    },
    {
        topic: APPROVAL_SUMMARY_TOPIC,
        isExactTopic: true,
        description:
            "A tool call waits for the user's approval; summarize it in two or three sentences for the request.",
    },
    {
        topic: APPROVAL_REQUEST_TOPIC,
        isExactTopic: true,
        description:
            "Record only (no run): an approval request shown to the user, kept in the chat history.",
    },
    {
        topic: APPROVAL_ANSWER_TOPIC,
        isExactTopic: true,
        description:
            "Record only (no run): the user's chat answer to an approval request, kept in the chat history.",
    },
    {
        topic: APPROVAL_NOTICE_TOPIC,
        isExactTopic: true,
        description:
            "Record only (no run): a host notice about an approval answer (stale request, usage).",
    },
];
