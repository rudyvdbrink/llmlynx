"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import styles from "../Chat.module.css";
import { isNarrowViewport, scrollRoom } from "@/lib/viewport";
import { PaperclipIcon, XIcon } from "@/components/icons";
import { acceptAttribute, fileKind, fileProblem, formatSize, MAX_FILES_PER_MESSAGE, type AttachAccept } from "@/lib/files";
import { splitCommand, type SlashCommand } from "@/lib/skills";
import type { ContextFill } from "@/lib/types";
import type { Returned, SentFile } from "../hooks/useChat";
import { composerDrop } from "../hooks/useAutoScroll";
import ContextIndicator from "./ContextIndicator";
import { TypeIcon } from "./FileCards";

// /compact, alone or with what to keep after it: not a message, but the request to summarise the
// conversation for the model (see server/chat/checkpoint.ts)
const COMPACT = /^\/compact(?:\s+([\s\S]*))?$/i;
// /clear: starts a new chat
const CLEAR = /^\/clear$/i;
// A command being typed: a word after a slash, and nothing after it yet
const TYPED_COMMAND = /^\/(\S*)$/;

/** The commands the text could be, for the bubble above the composer: those that start with the word being typed. */
function commandMatches(text: string, commands: SlashCommand[]): { matches: SlashCommand[]; word: string } {
  const match = TYPED_COMMAND.exec(text);
  if (!match) return { matches: [], word: "" };
  const word = match[1].toLowerCase();
  return { matches: commands.filter((c) => c.command.startsWith(word)), word };
}

// How long a note about a file that cannot be attached stays
const NOTE_MS = 5000;

const NOT_CHECKED = "The file could not be checked; try again in a moment";

// The textarea's greatest height, with its padding
const MAX_HEIGHT = 240;
// The least room between the text on the last line and the first button
const BUTTON_GAP = 8;
// Between a command's chip and the text after it
const CHIP_GAP = 8;
// With less room than this beside the chip, where words would break, the text starts on the line below it
const CHIP_ROOM = 120;
// The icons in the buttons
const ICON_SIZE = 20;

/**
 * A file in the composer, with a preview of an image. It goes to the server
 * as soon as it is attached and is checked there while the user types (POST
 * /api/uploads): "checking" until the outcome is in, then "ready" (stored as
 * the draft `id`) or "failed" (not stored: `message` says why, such as a
 * virus).
 */
type Attached = {
  key: number;
  file: File;
  size?: number; // of a draft that came back without the browser's copy (`file` then holds no data)
  preview: string | null;
  status: "checking" | "ready" | "failed";
  id?: string;
  message?: string;
  check: AbortController; // stops the check
};

/** Deletes a draft that will not be sent. Drafts the server still has after a day are deleted there. */
function deleteDraft(id: string) {
  fetch(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => {});
}

// The draft lives here rather than in the page, so typing does not re-render
// the message list or the sidebar. `accept` says which files the chat takes
// (an agent's, `agentId`); null hides the attach button. `context` is how full
// the model's context window is; null, when that is not known, hides its indicator.
// While a reply streams (`isStreaming`), a message the user sends waits for it
// to end (see useChat.ts), and the button stops the reply while nothing is typed.
// `returned` are messages the user took back from waiting, which come back
// here, before what is typed. While a word after a slash is typed, a bubble
// above the composer says what the `commands` it could be do. The command that
// will be applied is a chip before the text, not part of what the textarea holds.
export default function Composer({
  isStreaming,
  agentId,
  accept,
  context,
  returned,
  commands,
  onSend,
  onCompact,
  onClear,
  onCancel,
}: {
  isStreaming: boolean;
  agentId: string | null;
  accept: AttachAccept | null;
  context: ContextFill | null;
  returned: { key: number; items: Returned[] } | null;
  commands: SlashCommand[];
  onSend: (text: string, files: SentFile[]) => void;
  onCompact: (keep: string) => void; // /compact was sent, with what to keep after it
  onClear: () => void; // /clear was sent
  onCancel: () => void;
}) {
  const [input, setInput] = useState("");
  // The command the arrow keys picked in the bubble, and the text at which Escape closed it
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const typedCommand = commandMatches(input, commands);
  const bubble = dismissed === input ? [] : typedCommand.matches;
  // `input` is the whole text; the textarea has what comes after the chip's command
  const { command: chip, rest: shown } = splitCommand(input, commands);
  const chipText = chip ? `/${chip.command} ` : "";
  const chipRef = useRef<HTMLSpanElement | null>(null);
  // Where the cursor goes when typing made a chip of the start of the text, or text of a chip
  const caret = useRef<number | null>(null);
  const active = Math.min(picked, bubble.length - 1);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const [attached, setAttached] = useState<Attached[]>([]);
  // The files as they are now, for what runs after a check, when `attached` is a render behind
  const filesRef = useRef<Attached[]>([]);
  const nextKey = useRef(0);
  // The user sent while a file was still being checked: the message goes by itself once the outcome is in
  const [waiting, setWaiting] = useState(false);
  const waitingRef = useRef(false);
  const [note, setNote] = useState<string | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  // The textarea's box, the hidden copy of its text, and the buttons at its bottom right (see fit)
  const inputRef = useRef<HTMLDivElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  // The text when the textarea was last fitted to it
  const typed = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const canAttach = !!accept && !!agentId && (accept.documents || accept.images);

  // The chip scrolls along with the text it is on the first line of
  const placeChip = useCallback(() => {
    if (chipRef.current && textAreaRef.current) chipRef.current.style.transform = `translateY(${-textAreaRef.current.scrollTop}px)`;
  }, []);

  /**
   * Fits the textarea to its text: one line at least, up to MAX_HEIGHT (or 40%
   * of the viewport), and then it scrolls. The buttons sit at the bottom right,
   * beside the last line; when the text on that line would run under them, a
   * line of room goes below it (as padding, which also scrolls), so the end of
   * the text never goes under them. Scrolled back, lines pass behind them (see
   * Chat.module.css). A copy of the text in a hidden element (the mirror) says
   * where the last line ends.
   */
  const fit = useCallback(() => {
    const ta = textAreaRef.current;
    const box = inputRef.current;
    const mirror = mirrorRef.current;
    const actions = actionsRef.current;
    if (!ta || !box || !mirror || !actions) return;
    const style = getComputedStyle(ta);
    const line = parseFloat(style.lineHeight);
    for (const key of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "tabSize", "paddingLeft", "paddingRight"] as const) {
      mirror.style[key] = style[key];
    }
    // The first line starts after the chip, or below it
    const chip = chipRef.current;
    const chipEnd = chip ? chip.offsetLeft + chip.offsetWidth : 0;
    const beside = chip && ta.clientWidth - chipEnd - CHIP_GAP >= CHIP_ROOM;
    ta.style.textIndent = mirror.style.textIndent = beside ? `${chipEnd + CHIP_GAP - parseFloat(style.paddingLeft)}px` : "";
    ta.style.paddingTop = chip && !beside ? `${chip.offsetTop + chip.offsetHeight + BUTTON_GAP / 2}px` : "";
    // Without the scrollbar, where the text wraps
    mirror.style.width = `${ta.clientWidth}px`;
    mirror.textContent = ta.value;
    const end = document.createElement("span");
    end.textContent = "\u200b";
    mirror.append(end);
    const text = mirror.offsetHeight;
    const runsUnder = end.offsetLeft > actions.offsetLeft - BUTTON_GAP;
    // The padding below the text (see Chat.module.css), and a line more when it runs under the buttons
    const above = Math.max(line, text) + parseFloat(style.paddingTop);
    let below = parseFloat(style.getPropertyValue("--padding-below")) + (runsUnder ? line : 0);
    // A long chip reaches as far as the buttons, and is a little higher than its line: it stays clear of them too
    if (chip && chipEnd > actions.offsetLeft - BUTTON_GAP) {
      const buttons = box.clientHeight - actions.offsetTop;
      below = Math.max(below, chip.offsetTop + chip.offsetHeight + BUTTON_GAP / 2 + buttons - above);
    }
    const content = above + below;
    const max = Math.min(MAX_HEIGHT, window.innerHeight * 0.4);
    const scrolls = content > max;

    // Above where it can drop to (see Chat.module.css), the composer would grow
    // downward with the page; the page scrolls along, so it grows upward.
    const fromEnd = scrollRoom() - window.scrollY;
    ta.style.paddingBottom = `${below}px`;
    ta.style.height = `${Math.min(content, max)}px`;
    box.toggleAttribute("data-scrolls", scrolls);
    // Typing at the end: the end shows in full, with the room below it
    if (scrolls && ta.value !== typed.current && ta.selectionEnd === ta.value.length) ta.scrollTop = ta.scrollHeight;
    typed.current = ta.value;
    placeChip();
    if (fromEnd < composerDrop(ta)) window.scrollTo(0, scrollRoom() - fromEnd);
  }, [placeChip]);

  // Again when the text or its chip changes, and when the buttons beside it do
  useLayoutEffect(fit, [fit, input, chipText, context, canAttach, isStreaming, waiting]);

  // The command the arrow keys are at stays in view
  useEffect(() => {
    bubbleRef.current?.children[picked]?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  useLayoutEffect(() => {
    if (caret.current !== null) textAreaRef.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [input]);

  // And when the box gets narrower or wider
  useEffect(() => {
    const box = inputRef.current;
    if (!box) return;
    let width = box.clientWidth;
    const observer = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      fit();
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [fit]);

  // The on-screen keyboard shortens the viewport (see the chat layout). While the
  // textarea has focus, scroll down by the same amount, so the messages just above
  // the composer stay in view instead of sliding under it. When the keyboard
  // closes, the browser itself keeps the page end in place. The textarea's
  // greatest height goes with the viewport's.
  useEffect(() => {
    let height = window.innerHeight;
    function onResize() {
      const shrunk = height - window.innerHeight;
      height = window.innerHeight;
      fit();
      if (shrunk > 0 && document.activeElement === textAreaRef.current) window.scrollBy(0, shrunk);
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fit]);

  // Sending takes the focus away (to close the on-screen keyboard). Give it back
  // when the reply completes (not on mobile, where focus opens the keyboard).
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    const ta = textAreaRef.current;
    if (wasStreaming.current && !isStreaming && ta && !isNarrowViewport()) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    wasStreaming.current = isStreaming;
  }, [isStreaming]);

  // Messages taken back from waiting: their text goes before what is typed, and their files are attached again
  const restored = useRef(returned?.key ?? 0);
  useEffect(() => {
    if (!returned || returned.key === restored.current) return;
    restored.current = returned.key;
    const content = returned.items.map((item) => item.content.trim()).filter(Boolean).join("\n\n");
    // A command alone lost the space after it, which makes it a chip
    const text = TYPED_COMMAND.test(content) ? `${content} ` : content;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the messages come back from the server, outside the composer
    if (text) setInput((typed) => (typed.trim() ? `${text}\n\n${typed}` : text));
    const files = returned.items.flatMap((item) => item.files);
    if (files.length) {
      setFiles([
        ...filesRef.current,
        ...files.map(
          (f): Attached => ({
            key: nextKey.current++,
            file: f.file ?? new File([], f.name, { type: f.mimeType }),
            ...(f.file ? {} : { size: f.size }),
            preview: f.file && fileKind(f.name) === "image" ? URL.createObjectURL(f.file) : null,
            status: "ready",
            id: f.id,
            check: new AbortController(),
          })
        ),
      ]);
    }
    const ta = textAreaRef.current;
    if (ta && !isNarrowViewport()) {
      ta.focus();
      requestAnimationFrame(() => ta.setSelectionRange(ta.value.length, ta.value.length));
    }
  }, [returned]);

  // When the composer goes: free the previews, which are the browser's own copies
  // of the images, stop the checks, and delete the drafts that were not sent
  useEffect(
    () => () => {
      clearTimeout(noteTimer.current);
      for (const a of filesRef.current) {
        a.check.abort();
        if (a.preview) URL.revokeObjectURL(a.preview);
        if (a.id) deleteDraft(a.id);
      }
    },
    []
  );

  function setFiles(files: Attached[]) {
    filesRef.current = files;
    setAttached(files);
  }

  function showNote(text: string) {
    setNote(text);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), NOTE_MS);
  }

  /** Sends the file to the server, which checks it, and shows the outcome on its chip. */
  async function checkFile(item: Attached) {
    let outcome: Partial<Attached>;
    try {
      const form = new FormData();
      form.append("file", item.file, item.file.name);
      form.append("agentId", agentId ?? "");
      const res = await fetch("/api/uploads", { method: "POST", body: form, signal: item.check.signal });
      const data = (await res.json().catch(() => null)) as { outcome?: string; id?: string; message?: string } | null;
      if (res.ok && data?.outcome === "clean" && data.id) outcome = { status: "ready", id: data.id };
      else outcome = { status: "failed", message: data?.message || NOT_CHECKED };
    } catch {
      outcome = { status: "failed", message: NOT_CHECKED };
    }
    // Removed while it was checked: its draft goes too
    if (!filesRef.current.some((a) => a.key === item.key)) {
      if (outcome.id) deleteDraft(outcome.id);
      return;
    }
    setFiles(filesRef.current.map((a) => (a.key === item.key ? { ...a, ...outcome } : a)));
    sendIfWaiting();
  }

  /** Adds the files the chat takes, and starts their checks; says why the first other one cannot be added. */
  function addFiles(files: File[]) {
    if (!accept || !files.length) return;
    const room = MAX_FILES_PER_MESSAGE - filesRef.current.length;
    const problems: string[] = [];
    const added: Attached[] = [];
    for (const file of files) {
      const problem = fileProblem(accept, file);
      if (problem) problems.push(problem);
      else if (added.length < room) {
        added.push({
          key: nextKey.current++,
          file,
          preview: fileKind(file.name) === "image" ? URL.createObjectURL(file) : null,
          status: "checking",
          check: new AbortController(),
        });
      } else problems.push(`At most ${MAX_FILES_PER_MESSAGE} files per message`);
    }
    if (added.length) setFiles([...filesRef.current, ...added]);
    for (const item of added) void checkFile(item);
    if (problems.length) showNote(problems[0]);
  }

  function removeFile(key: number) {
    const gone = filesRef.current.find((a) => a.key === key);
    if (!gone) return;
    gone.check.abort();
    if (gone.preview) URL.revokeObjectURL(gone.preview);
    if (gone.id) deleteDraft(gone.id);
    setFiles(filesRef.current.filter((a) => a.key !== key));
    sendIfWaiting();
  }

  /** The message goes with the files that are stored; one that failed its check stays behind. */
  function sendNow() {
    // As they are now: after a check, `input` is a render behind
    const ta = textAreaRef.current;
    const text = ta ? `${ta.dataset.command ?? ""}${ta.value}`.trim() : "";
    const files = filesRef.current;
    const sent: SentFile[] = files.flatMap((a) => (a.status === "ready" && a.id ? [{ id: a.id, file: a.file }] : []));
    if (!text && !sent.length) return;
    setInput("");
    // The sent message shows its files from copies of its own
    for (const a of files) if (a.preview) URL.revokeObjectURL(a.preview);
    setFiles([]);
    setNote(null);
    // Close the on-screen keyboard now, so the viewport does not resize while the reply streams in
    textAreaRef.current?.blur();
    onSend(text, sent);
  }

  /** After a check: sends the message the user already sent, unless an error needs them first. */
  function sendIfWaiting() {
    if (!waitingRef.current || filesRef.current.some((a) => a.status === "checking")) return;
    waitingRef.current = false;
    setWaiting(false);
    if (!filesRef.current.some((a) => a.status === "failed")) sendNow();
  }

  function submit() {
    const files = filesRef.current;
    if (waiting) return;
    // A command, not a message: files that are attached stay for the next message
    const command = COMPACT.exec(input.trim());
    if (command) {
      setInput("");
      textAreaRef.current?.blur();
      onCompact((command[1] ?? "").trim());
      return;
    }
    if (CLEAR.test(input.trim())) {
      setInput("");
      onClear();
      return;
    }
    if (!input.trim() && !files.some((a) => a.status === "ready" || a.status === "checking")) return;
    if (files.some((a) => a.status === "checking")) {
      waitingRef.current = true;
      setWaiting(true);
      return;
    }
    sendNow();
  }

  const sendable = !!input.trim() || attached.some((a) => a.status === "ready" || a.status === "checking");

  /** Puts the command in place of the word typed for it, with a space after it, which makes it a chip. */
  function completeCommand(command: SlashCommand) {
    setInput(`/${command.command} `);
    setPicked(0);
    textAreaRef.current?.focus();
  }

  function removeChip() {
    setInput(shown);
    // Not on mobile, where focus opens the keyboard
    if (!isNarrowViewport()) textAreaRef.current?.focus();
  }

  /** What the textarea holds changed: with the chip before it, that is the text, which can make a chip or end one. */
  function onType(ta: HTMLTextAreaElement) {
    const text = chipText + ta.value;
    const { rest } = splitCommand(text, commands);
    if (rest !== ta.value) caret.current = Math.max(0, chipText.length + ta.selectionStart - (text.length - rest.length));
    setInput(text);
    setPicked(0);
  }

  /** The bubble's keys: arrows pick a command, Tab (and Enter, for a word that is not a command yet) puts it in, Escape closes it. */
  function onCommandKey(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!bubble.length) return false;
    if (e.key === "Escape") {
      setDismissed(input);
      return true;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && bubble.length > 1) {
      setPicked((active + (e.key === "ArrowDown" ? 1 : bubble.length - 1)) % bubble.length);
      return true;
    }
    const whole = bubble.some((c) => c.command === typedCommand.word);
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !whole && !e.nativeEvent.isComposing)) {
      completeCommand(bubble[active]);
      return true;
    }
    return false;
  }

  return (
    <>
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
              onClick={() => completeCommand(c)}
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
                    <span className={styles.spinner} aria-hidden="true" />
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
          {chip && (
            // Over the start of the first line, which makes room for it (see fit)
            <div className={styles.commandChipLayer}>
              <span ref={chipRef} className={styles.commandChip}>
                <span className={styles.commandChipName}>/{chip.command}</span>
                <button
                  type="button"
                  className={styles.commandChipRemove}
                  aria-label={`Remove /${chip.command}`}
                  // Keeps the focus in the textarea
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={removeChip}
                >
                  <XIcon size={13} />
                </button>
              </span>
            </div>
          )}
          <textarea
            ref={textAreaRef}
            value={shown}
            data-command={chipText || undefined}
            onChange={(e) => onType(e.target)}
            onScroll={placeChip}
            onKeyDown={(e) => {
              if (onCommandKey(e)) {
                e.preventDefault();
                return;
              }
              // Backspace at the start of the text takes the chip away
              if (chip && e.key === "Backspace" && e.currentTarget.selectionEnd === 0) {
                e.preventDefault();
                removeChip();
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
            placeholder={chip ? "" : isStreaming ? "Answering..." : "Ask the llynx..."}
            aria-label="Message"
            rows={1}
          />
          <div ref={mirrorRef} className={styles.composerMirror} aria-hidden="true" />
          <div ref={actionsRef} className={styles.composerActions}>
            {/* To the left of the attach button, or in its place when the chat takes no files */}
            {context && <ContextIndicator used={context.used} full={context.full} />}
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
                <span className={styles.spinner} aria-hidden="true" />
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
