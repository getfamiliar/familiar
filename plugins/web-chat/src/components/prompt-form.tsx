import { ArrowUpIcon, PaperclipIcon, SlashIcon } from "lucide-react";
import * as React from "react";
import { PendingFileChip } from "@/components/file-chip";
import {
    InputGroup,
    InputGroupAddon,
    InputGroupButton,
    InputGroupTextarea,
} from "@/components/ui/input-group";
import { suggestCommands } from "@/lib/commands";

/**
 * The message input (from the chatbot template's prompt form): Enter
 * sends, Shift+Enter breaks the line. Typing `/` suggests builtins and
 * handler paths (↑/↓ to pick, Tab or Enter to complete, Esc to close),
 * like cli-chat's tab completion; ↑ / ↓ on a single-line input walk
 * through your earlier messages. Attached files show as removable
 * thumbnails above the text; add them with the paperclip, by pasting, or
 * by dropping them anywhere on the chat.
 *
 * @param props.commands Builtins and handler slash paths.
 * @param props.history Your earlier messages, oldest first.
 * @param props.attachments Files attached to the next message.
 * @param props.onAddFiles Attach files.
 * @param props.onRemoveAttachment Detach the file at an index.
 * @param props.isBusy Whether a reply is running: sending waits for it (typing does not; `/clear` still works).
 * @param props.onSubmit Called with the trimmed text; resolves false to keep the input.
 * @returns The form.
 */
export function PromptForm({
    commands,
    history,
    attachments,
    onAddFiles,
    onRemoveAttachment,
    isBusy,
    onSubmit,
}: {
    readonly commands: readonly string[];
    readonly isBusy: boolean;
    readonly history: readonly string[];
    readonly attachments: readonly File[];
    readonly onAddFiles: (files: readonly File[]) => void;
    readonly onRemoveAttachment: (index: number) => void;
    readonly onSubmit: (text: string) => Promise<boolean>;
}) {
    const [input, setInput] = React.useState("");
    const [selected, setSelected] = React.useState(0);
    const [isDismissed, setIsDismissed] = React.useState(false);
    const [isSending, setIsSending] = React.useState(false);
    /** Position in `history` while browsing it, null otherwise. */
    const [historyIndex, setHistoryIndex] = React.useState<number | null>(null);
    const draft = React.useRef("");
    const textareaRef = React.useRef<HTMLTextAreaElement>(null);
    const fileInputRef = React.useRef<HTMLInputElement>(null);

    const suggestions = isDismissed ? [] : suggestCommands(input, commands);
    const activeSuggestion = suggestions[Math.min(selected, suggestions.length - 1)];

    const updateInput = (value: string) => {
        setInput(value);
        setSelected(0);
        setIsDismissed(false);
        setHistoryIndex(null);
    };

    const isEmpty = input.trim() === "" && attachments.length === 0;
    /** `/clear` only acts in this view, so it is allowed while a reply runs. */
    const isBlockedByBusy = isBusy && input.trim() !== "/clear";

    const submit = async () => {
        const text = input.trim();
        if (isEmpty || isSending || isBlockedByBusy) {
            return;
        }
        setIsSending(true);
        try {
            if (await onSubmit(text)) {
                updateInput("");
            }
        } finally {
            setIsSending(false);
            textareaRef.current?.focus();
        }
    };

    /**
     * Walk through the earlier messages.
     *
     * @param direction -1 for older, +1 for newer.
     */
    const browseHistory = (direction: -1 | 1) => {
        if (history.length === 0) {
            return;
        }
        if (historyIndex === null) {
            if (direction === 1) {
                return;
            }
            draft.current = input;
            setHistoryIndex(history.length - 1);
            setInput(history[history.length - 1] ?? "");
            return;
        }
        const next = historyIndex + direction;
        if (next >= history.length) {
            setHistoryIndex(null);
            setInput(draft.current);
            return;
        }
        const clamped = Math.max(0, next);
        setHistoryIndex(clamped);
        setInput(history[clamped] ?? "");
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (suggestions.length > 0) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const delta = event.key === "ArrowDown" ? 1 : -1;
                setSelected((index) => (index + delta + suggestions.length) % suggestions.length);
                return;
            }
            if ((event.key === "Tab" || event.key === "Enter") && activeSuggestion !== undefined) {
                event.preventDefault();
                updateInput(`${activeSuggestion} `);
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                setIsDismissed(true);
                return;
            }
        }
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            void submit();
            return;
        }
        if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !input.includes("\n")) {
            event.preventDefault();
            browseHistory(event.key === "ArrowUp" ? -1 : 1);
        }
    };

    return (
        <form
            className="relative"
            onSubmit={(event) => {
                event.preventDefault();
                void submit();
            }}
        >
            {suggestions.length > 0 && (
                <div
                    role="listbox"
                    aria-label="Commands"
                    className="absolute bottom-full left-0 z-10 mb-2 w-full max-w-sm overflow-hidden rounded-xl border bg-popover p-1 text-sm text-popover-foreground shadow-md"
                >
                    {suggestions.map((suggestion) => (
                        <button
                            key={suggestion}
                            type="button"
                            role="option"
                            aria-selected={suggestion === activeSuggestion}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-xs aria-selected:bg-accent aria-selected:text-accent-foreground"
                            onMouseDown={(event) => {
                                event.preventDefault();
                                updateInput(`${suggestion} `);
                                textareaRef.current?.focus();
                            }}
                        >
                            <SlashIcon className="size-3 text-muted-foreground" />
                            {suggestion.slice(1)}
                        </button>
                    ))}
                </div>
            )}
            <InputGroup>
                {attachments.length > 0 && (
                    <InputGroupAddon align="block-start" className="flex-wrap gap-2">
                        {attachments.map((file, index) => (
                            <PendingFileChip
                                // biome-ignore lint/suspicious/noArrayIndexKey: two attachments may share name and size; the position identifies them
                                key={`${index}:${file.name}:${file.size}`}
                                file={file}
                                onRemove={() => onRemoveAttachment(index)}
                            />
                        ))}
                    </InputGroupAddon>
                )}
                <InputGroupTextarea
                    ref={textareaRef}
                    autoFocus
                    placeholder="Send a message… (type / for handlers)"
                    className="max-h-48 p-3.5 text-base md:text-base"
                    value={input}
                    onChange={(event) => updateInput(event.target.value)}
                    onKeyDown={onKeyDown}
                    onPaste={(event) => {
                        const pasted = [...event.clipboardData.files];
                        if (pasted.length > 0) {
                            event.preventDefault();
                            onAddFiles(pasted);
                        }
                    }}
                />
                <InputGroupAddon align="block-end">
                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(event) => {
                            onAddFiles([...(event.target.files ?? [])]);
                            event.target.value = "";
                        }}
                    />
                    <InputGroupButton
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label="Attach files"
                        onClick={() => fileInputRef.current?.click()}
                    >
                        <PaperclipIcon />
                    </InputGroupButton>
                    <span className="text-xs text-muted-foreground">
                        Enter to send · Shift+Enter for a new line
                    </span>
                    <InputGroupButton
                        type="submit"
                        size="icon-sm"
                        variant="default"
                        aria-label="Send message"
                        className="ml-auto disabled:pointer-events-auto disabled:cursor-not-allowed disabled:hover:bg-primary"
                        disabled={isEmpty || isSending || isBlockedByBusy}
                    >
                        <ArrowUpIcon />
                    </InputGroupButton>
                </InputGroupAddon>
            </InputGroup>
        </form>
    );
}
