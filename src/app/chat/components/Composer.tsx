"use client";

import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import styles from "../Composer.module.css";
import chatStyles from "../Chat.module.css";
import { isNarrowViewport } from "@/lib/viewport";
import { PaperclipIcon, XIcon } from "@/components/icons";
import { acceptAttribute, formatSize, type AttachAccept } from "@/lib/files";
import { findCommands, withoutCommand, type SlashCommand } from "@/lib/skills";
import type { ContextFill } from "@/lib/types";
import type { Returned, SentFile } from "../hooks/useChat";
import { useAttachments } from "../hooks/useAttachments";
import { useComposerCommands } from "../hooks/useComposerCommands";
import { useComposerLayout } from "../hooks/useComposerLayout";
import { AFTER, plainText } from "./commandText";
import { EffortButton, EffortPanel, type EffortProps, type ToolLimitProps } from "./EffortPopover";
import { TypeIcon } from "./FileCards";

// The icons in the buttons
const ICON_SIZE = 20;

// The draft lives here rather than in the page, so typing does not re-render
// the message list or the sidebar. `accept` says which files the chat takes
// (an agent's, `agentId`); null hides the attach button. `context` is how full
// the model's context window is; null, when that is not known, hides its indicator.
// While a reply streams (`isStreaming`), a message the user sends waits for it
// to end (see useChat.ts), and the button stops the reply while nothing is typed.
// `returned` are messages the user took back from waiting, which come back
// here, before what is typed, and `draft` is what the composer starts with.
// While a command is typed, anywhere in the text, a bubble above the composer
// says what the `commands` it could be do. Those that will be applied are
// chips in the text (see commandText.ts).
export default function Composer({
  isStreaming,
  agentId,
  asked,
  accept,
  context,
  effort,
  toolLimit,
  canCompact,
  returned,
  draft,
  commands,
  onSend,
  onCompact,
  onClear,
  onCancel,
}: {
  isStreaming: boolean;
  agentId: string | null;
  asked?: string; // whom the empty composer says to ask
  accept: AttachAccept | null;
  context: ContextFill | null;
  effort: EffortProps; // the chat's effort, set in the pop-over of the context ring (see EffortPopover.tsx)
  toolLimit: ToolLimitProps;
  canCompact: boolean;
  returned: { key: number; items: Returned[] } | null;
  draft: string;
  commands: SlashCommand[];
  onSend: (text: string, files: SentFile[]) => void;
  // /compact was sent: not a message, but the request to summarise the conversation for the model (see
  // server/chat/context/checkpoint.ts), with the rest of the text as what to keep
  onCompact: (keep: string) => void;
  onClear: (rest: string) => void; // /clear was sent, which starts a new chat, with the rest of the text
  onCancel: () => void;
}) {
  // The pop-over of the context ring (see EffortPopover.tsx): open or not, and the ring's button, whose presses do not close it
  const [effortOpen, setEffortOpen] = useState(false);
  const effortPanelId = useId();
  const effortButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeEffort = useCallback(() => setEffortOpen(false), []);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const {
    textAreaRef, input, setInput, known, shown, setCursor, onSelect, onChange,
    bubbleRef, bubble, active, pick, removeChip, onCommandKey,
  } = useComposerCommands(draft, commands);
  const { attached, note, waiting, canAttach, addFiles, removeFile, restoreFiles, sendWhenReady } = useAttachments(agentId, accept);
  const { inputRef, mirrorRef, endRef, actionsRef, placeChips } = useComposerLayout(
    textAreaRef, shown, context, canAttach, isStreaming, waiting
  );

  // Messages taken back from waiting: their text goes before what is typed, and their files are attached again
  const restored = useRef(returned?.key ?? 0);
  useEffect(() => {
    if (!returned || returned.key === restored.current) return;
    restored.current = returned.key;
    const content = returned.items.map((item) => item.content.trim()).filter(Boolean).join("\n\n");
    // A command at the end lost the space after it, which makes it a chip
    const text = /(?<!\S)\/\S+$/.test(content) ? `${content} ` : content;
    if (text) {
      setInput((typed) => (typed.trim() ? `${text}\n\n${typed}` : text));
      setCursor(null);
    }
    restoreFiles(returned.items);
    const ta = textAreaRef.current;
    if (ta && !isNarrowViewport()) {
      ta.focus();
      requestAnimationFrame(() => ta.setSelectionRange(ta.value.length, ta.value.length));
    }
  }, [returned, restoreFiles, textAreaRef, setInput, setCursor]);

  const hint = isStreaming ? "Answering..." : asked ? `Ask ${asked}...` : "Ask...";
  const sendable = !!input.trim() || attached.some((a) => a.status === "ready" || a.status === "checking");

  function submit() {
    if (waiting) return;
    // A command of the chat itself, not a message: files that are attached stay for the next message
    const sentCommands = findCommands(input, known).map((c) => c.command);
    if (sentCommands.includes("compact")) {
      setInput("");
      textAreaRef.current?.blur();
      onCompact(withoutCommand(input, "compact"));
      return;
    }
    if (sentCommands.includes("clear")) {
      setInput("");
      onClear(withoutCommand(input, "clear"));
      return;
    }
    if (!sendable) return;
    sendWhenReady((sent) => {
      // As it is now: after a check, `input` is a render behind
      const text = plainText(textAreaRef.current?.value ?? "").trim();
      if (!text && !sent.length) return;
      setInput("");
      // Close the on-screen keyboard now, so the viewport does not resize while the reply streams in
      textAreaRef.current?.blur();
      onSend(text, sent);
    });
  }

  return (
    <>
      {/* Over the chat, above the composer: the context ring's pop-over, as the composer's box clips what it holds */}
      {effortOpen && (
        <EffortPanel
          id={effortPanelId}
          context={context}
          effort={effort}
          toolLimit={toolLimit}
          canCompact={canCompact}
          buttonRef={effortButtonRef}
          onClose={closeEffort}
          onCompact={() => {
            closeEffort();
            effortButtonRef.current?.focus();
            onCompact("");
          }}
        />
      )}
      {bubble.length > 0 && (
        // Over the chat, above the composer: what the commands the text could be do
        <div ref={bubbleRef} className={styles.commandBubble} role="listbox" aria-label="Commands">
          {bubble.map((c, i) => (
            <div
              key={c.command}
              role="option"
              aria-selected={i === active}
              className={`${styles.commandOption} ${i === active && bubble.length > 1 ? styles.commandOptionActive : ""}`}
              // Keeps the focus in the textarea
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(c)}
            >
              <span className={styles.commandName}>/{c.command}</span>
              <span className={styles.commandHelp}>{c.description}</span>
            </div>
          ))}
        </div>
      )}
      <form
        className={styles.composer}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onDragOver={(e) => {
          if (canAttach && e.dataTransfer.types.includes("Files")) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!canAttach || !e.dataTransfer.files.length) return;
          e.preventDefault();
          addFiles([...e.dataTransfer.files]);
        }}
      >
        {(attached.length > 0 || note) && (
          <div className={styles.attachedFiles}>
            {attached.map((a) => (
              <span
                key={a.key}
                className={`${styles.attachedFile} ${a.status === "failed" ? styles.attachedFailed : ""}`}
                title={a.status === "failed" ? `${a.file.name}: ${a.message}` : a.file.name}
              >
                {a.preview ? (
                  // eslint-disable-next-line @next/next/no-img-element -- the browser's copy of the user's image
                  <img src={a.preview} alt="" className={styles.attachedThumb} />
                ) : (
                  <TypeIcon name={a.file.name} className={styles.attachedIcon} />
                )}
                <span className={styles.attachedName}>{a.file.name}</span>
                {a.status === "checking" ? (
                  <span className={styles.attachedChecking} role="status">
                    <span className={`${chatStyles.spinner} ${styles.uploadSpinner}`} aria-hidden="true" />
                    Checking…
                  </span>
                ) : a.status === "failed" ? (
                  <span className={styles.attachedError} role="alert">
                    {a.message}
                  </span>
                ) : (
                  <span className={styles.attachedSize}>{formatSize(a.size ?? a.file.size)}</span>
                )}
                <button
                  type="button"
                  className={styles.attachedRemove}
                  aria-label={`Remove ${a.file.name}`}
                  onClick={() => removeFile(a.key)}
                >
                  <XIcon size={14} />
                </button>
              </span>
            ))}
            {note && (
              <span className={styles.attachNote} role="status">
                {note}
              </span>
            )}
          </div>
        )}
        <div ref={inputRef} className={styles.composerInput}>
          <textarea
            ref={textAreaRef}
            value={shown.text}
            onChange={onChange}
            onSelect={onSelect}
            onScroll={placeChips}
            onKeyDown={(e) => {
              if (onCommandKey(e)) {
                e.preventDefault();
                return;
              }
              // Enter sends, Shift+Enter adds a newline. Ignore Enter while an IME is composing.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            onPaste={(e) => {
              // Pasted files, such as a screenshot, are attached
              if (!canAttach || !e.clipboardData.files.length) return;
              e.preventDefault();
              addFiles([...e.clipboardData.files]);
            }}
            aria-label="Message"
            aria-placeholder={hint}
            rows={1}
          />
          {/* Not the textarea's own placeholder: most browsers do not cut off a long one, which runs under the buttons */}
          {!shown.text && (
            <div className={styles.composerHint} aria-hidden="true">
              {hint}
            </div>
          )}
          <div className={styles.commandChipLayer} aria-hidden="true">
            <div ref={mirrorRef} className={styles.composerMirror}>
              {shown.chips.map((chip, i) => (
                <Fragment key={i}>
                  {shown.text.slice(shown.chips[i - 1]?.shownEnd ?? 0, chip.shownStart)}
                  <span className={styles.commandChip}>
                    {shown.text.slice(chip.shownStart, chip.shownEnd - AFTER.length)}
                    <span className={styles.commandChipEnd}>
                      {AFTER}
                      <button
                        type="button"
                        className={styles.commandChipRemove}
                        aria-label={`Remove /${chip.command}`}
                        // With the keyboard, Backspace removes it
                        tabIndex={-1}
                        // Keeps the focus in the textarea
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => removeChip(chip)}
                      >
                        <XIcon size={13} />
                      </button>
                    </span>
                  </span>
                </Fragment>
              ))}
              {shown.text.slice(shown.chips.at(-1)?.shownEnd ?? 0)}
              <span ref={endRef}>{"\u200b"}</span>
            </div>
          </div>
          <div ref={actionsRef} className={styles.composerActions}>
            {/* The context ring, which opens the effort pop-over: to the left of the attach button, or in its place when the chat takes no files */}
            <EffortButton
              buttonRef={effortButtonRef}
              context={context}
              open={effortOpen}
              panelId={effortPanelId}
              onToggle={() => setEffortOpen((open) => !open)}
            />
            {canAttach && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  accept={acceptAttribute(accept!)}
                  onChange={(e) => {
                    addFiles([...(e.target.files ?? [])]);
                    // So that picking the same file again also counts
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  aria-label="Attach files"
                  title="Attach files"
                  className={styles.composerButton}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <PaperclipIcon size={ICON_SIZE} />
                </button>
              </>
            )}
            {isStreaming && !sendable && !waiting ? (
              <button
                type="button"
                aria-label="Stop response"
                className={`${styles.stopButton} ${styles.composerButton}`}
                onClick={onCancel}
              >
                <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" />
                </svg>
              </button>
            ) : waiting ? (
              // Sent while a file was still being checked: it goes by itself when the check is done
              <button
                type="button"
                aria-label="Sending when the file is checked"
                title="Sending when the file is checked"
                disabled
                className={styles.composerButton}
              >
                <span className={`${chatStyles.spinner} ${styles.uploadSpinner}`} aria-hidden="true" />
              </button>
            ) : (
              <button type="submit" aria-label="Send" disabled={!sendable} className={styles.composerButton}>
                <svg width={ICON_SIZE} height={ICON_SIZE} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M4 12L20 4L12 20L11 13L4 12Z" transform="translate(-0.5 0)" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </form>
    </>
  );
}
