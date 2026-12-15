"use client";

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import styles from "../Chat.module.css";
import { isNarrowViewport, scrollRoom } from "@/lib/viewport";
import { PaperclipIcon, XIcon } from "@/components/icons";
import { acceptAttribute, fileKind, fileProblem, formatSize, MAX_FILES_PER_MESSAGE, type AttachAccept } from "@/lib/files";
import { cutOut, findCommands, withoutCommand, type SlashCommand } from "@/lib/skills";
import type { ContextFill } from "@/lib/types";
import type { Returned, SentFile } from "../hooks/useChat";
import { composerDrop } from "../hooks/useAutoScroll";
import { AFTER, completeCommand, editText, plainText, showCommands, toPlain, toShown, typedCommand, type Chip } from "./commandText";
import { EffortButton, EffortPanel, type EffortProps } from "./EffortPopover";
import { TypeIcon } from "./FileCards";

// How long a note about a file that cannot be attached stays
const NOTE_MS = 5000;

const NOT_CHECKED = "The file could not be checked; try again in a moment";

// The textarea's greatest height, with its padding
const MAX_HEIGHT = 240;
// The least room between the text on the last line and the first button
const BUTTON_GAP = 8;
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
  returned: { key: number; items: Returned[] } | null;
  draft: string;
  commands: SlashCommand[];
  onSend: (text: string, files: SentFile[]) => void;
  // /compact was sent: not a message, but the request to summarise the conversation for the model (see
  // server/chat/checkpoint.ts), with the rest of the text as what to keep
  onCompact: (keep: string) => void;
  onClear: (rest: string) => void; // /clear was sent, which starts a new chat, with the rest of the text
  onCancel: () => void;
}) {
  const [input, setInput] = useState(draft);
  // Where the cursor is in it; null while text is selected
  const [cursor, setCursor] = useState<number | null>(null);
  const known = useMemo(() => commands.map((c) => c.command), [commands]);
  // What the textarea has: the text with room for the chips
  const shown = useMemo(() => showCommands(input, known), [input, known]);
  // Where the cursor goes in that, after a change that the textarea did not make itself
  const moveTo = useRef<number | null>(null);
  // The command the arrow keys picked in the bubble, and the text at which Escape closed it
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const typing = dismissed === input ? null : typedCommand(input, shown, cursor);
  const bubble = typing ? commands.filter((c) => c.command.startsWith(typing.word)) : [];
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
  // The pop-over of the context ring (see EffortPopover.tsx): open or not, and the ring's button, whose presses do not close it
  const [effortOpen, setEffortOpen] = useState(false);
  const effortPanelId = useId();
  const effortButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeEffort = useCallback(() => setEffortOpen(false), []);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  // The textarea's box, the hidden copy of its text and the end of that, and the buttons at its bottom right (see fit)
  const inputRef = useRef<HTMLDivElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLSpanElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  // The text when the textarea was last fitted to it
  const typed = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const canAttach = !!accept && !!agentId && (accept.documents || accept.images);

  // The chips scroll along with the text
  const placeChips = useCallback(() => {
    if (mirrorRef.current && textAreaRef.current) mirrorRef.current.style.transform = `translateY(${-textAreaRef.current.scrollTop}px)`;
  }, []);

  /**
   * Fits the textarea to its text: one line at least, up to MAX_HEIGHT (or 40%
   * of the viewport), and then it scrolls. The buttons sit at the bottom right,
   * beside the last line; when the text on that line would run under them, a
   * line of room goes below it (as padding, which also scrolls), so the end of
   * the text never goes under them. Scrolled back, lines pass behind them (see
   * Chat.module.css). A copy of the text in a hidden element (the mirror) says
   * where the last line ends. Its chips do show, over the commands in the textarea.
   */
  const fit = useCallback(() => {
    const ta = textAreaRef.current;
    const box = inputRef.current;
    const mirror = mirrorRef.current;
    const end = endRef.current;
    const actions = actionsRef.current;
    if (!ta || !box || !mirror || !end || !actions) return;
    // Where the hint has to stop (see Chat.module.css)
    box.style.setProperty("--actions-room", `${box.clientWidth - actions.offsetLeft + BUTTON_GAP}px`);
    const style = getComputedStyle(ta);
    const line = parseFloat(style.lineHeight);
    for (const key of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "tabSize", "paddingLeft", "paddingRight"] as const) {
      mirror.style[key] = style[key];
    }
    // Without the scrollbar, where the text wraps
    mirror.style.width = `${ta.clientWidth}px`;
    const text = mirror.offsetHeight;
    const runsUnder = end.offsetLeft > actions.offsetLeft - BUTTON_GAP;
    // The padding below the text (see Chat.module.css), and a line more when it runs under the buttons
    const below = parseFloat(style.getPropertyValue("--padding-below")) + (runsUnder ? line : 0);
    const content = Math.max(line, text) + parseFloat(style.paddingTop) + below;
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
    placeChips();
    if (fromEnd < composerDrop(ta)) window.scrollTo(0, scrollRoom() - fromEnd);
  }, [placeChips]);

  // Again when the text or its chips change, and when the buttons beside it do
  useLayoutEffect(fit, [fit, shown, context, canAttach, isStreaming, waiting]);

  // The command the arrow keys are at stays in view
  useEffect(() => {
    bubbleRef.current?.children[picked]?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  useLayoutEffect(() => {
    if (moveTo.current !== null) textAreaRef.current?.setSelectionRange(moveTo.current, moveTo.current);
    moveTo.current = null;
  });

  // With a draft, the user goes on typing after it (not on mobile, where focus opens the keyboard)
  useEffect(() => {
    const ta = textAreaRef.current;
    if (!ta?.value || isNarrowViewport()) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, []);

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
    // A command at the end lost the space after it, which makes it a chip
    const text = /(?<!\S)\/\S+$/.test(content) ? `${content} ` : content;
    if (text) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the messages come back from the server, outside the composer
      setInput((typed) => (typed.trim() ? `${text}\n\n${typed}` : text));
      setCursor(null);
    }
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
    // As it is now: after a check, `input` is a render behind
    const text = plainText(textAreaRef.current?.value ?? "").trim();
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
    if (!input.trim() && !files.some((a) => a.status === "ready" || a.status === "checking")) return;
    if (files.some((a) => a.status === "checking")) {
      waitingRef.current = true;
      setWaiting(true);
      return;
    }
    sendNow();
  }

  const hint = isStreaming ? "Answering..." : asked ? `Ask ${asked}...` : "Ask...";
  const sendable = !!input.trim() || attached.some((a) => a.status === "ready" || a.status === "checking");

  /** Changes the text, with the cursor at `at` in it. */
  function changeText(text: string, at: number) {
    setInput(text);
    setCursor(at);
    setPicked(0);
    const next = showCommands(text, known);
    // Where the textarea already has it, such as while typing, the cursor is there too
    if (next.text !== textAreaRef.current?.value) moveTo.current = toShown(next.chips, at);
  }

  /** Puts the command in place of what was typed for it, which makes it a chip. */
  function pick(command: SlashCommand) {
    if (!typing) return;
    const done = completeCommand(input, typing, command.command);
    changeText(done.text, done.cursor);
    textAreaRef.current?.focus();
  }

  function removeChip(chip: Chip) {
    changeText(cutOut(input, chip.start, chip.end), chip.start);
    // Not on mobile, where focus opens the keyboard
    if (!isNarrowViewport()) textAreaRef.current?.focus();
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
    const whole = bubble.some((c) => c.command === typing?.word);
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !whole && !e.nativeEvent.isComposing)) {
      pick(bubble[active]);
      return true;
    }
    return false;
  }

  return (
    <>
      {/* Over the chat, above the composer: the context ring's pop-over, as the composer's box clips what it holds */}
      {effortOpen && <EffortPanel id={effortPanelId} context={context} effort={effort} buttonRef={effortButtonRef} onClose={closeEffort} />}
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
          <textarea
            ref={textAreaRef}
            value={shown.text}
            onChange={(e) => {
              const edited = editText(input, shown, e.target.value, e.target.selectionStart);
              changeText(edited.text, edited.cursor);
            }}
            onSelect={(e) => {
              const { selectionStart: at, selectionEnd } = e.currentTarget;
              if (at !== selectionEnd) return setCursor(null);
              // The cursor does not stop in a chip: it goes on to the side it did not come from
              const inside = shown.chips.find((c) => c.shownStart < at && at < c.shownEnd);
              const to = !inside ? at : cursor !== null && cursor >= inside.end ? inside.shownStart : inside.shownEnd;
              if (inside) e.currentTarget.setSelectionRange(to, to);
              setCursor(toPlain(shown.chips, to));
            }}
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
