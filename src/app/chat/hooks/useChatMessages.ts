import { useCallback, useEffect, useReducer, useRef } from "react";
import type { Checkpoint, DisplayMessage } from "@/lib/types";
import { traceText } from "@/lib/trace";
import type { StreamedReply } from "./streamedReply";
import type { SentFile } from "./useOutbox";

// The marker of a compaction that is still being made
const PENDING_CHECKPOINT = "pending";
const PENDING_MARKER: DisplayMessage = { role: "system", content: "", checkpoint: { id: PENDING_CHECKPOINT, summary: "", by: "user" } };

/** True for the marker of a compaction the server has not answered yet. */
export const isPendingCheckpoint = (checkpoint: Checkpoint) => checkpoint.id === PENDING_CHECKPOINT;

const isPendingMarker = (m: DisplayMessage) => !!m.checkpoint && isPendingCheckpoint(m.checkpoint);

// A note after the messages, such as why a compaction failed: the next message takes it away
const withoutNotes = (list: DisplayMessage[]) => list.filter((m) => !(m.role === "system" && !m.checkpoint));

type Action =
  | { type: "load"; messages: DisplayMessage[]; ongoing?: "reply" | "compact"; fresh?: boolean }
  | { type: "send"; user: DisplayMessage }
  | { type: "withdraw" }
  | { type: "reply" | "user"; patch: Partial<DisplayMessage> }
  | { type: "note"; error: string }
  | { type: "compact" }
  | { type: "settle"; checkpoint: Checkpoint | null };

const emptyReply: DisplayMessage = { role: "assistant", content: "" };
const lockCheckpoints = (messages: DisplayMessage[]) =>
  messages.map((m) => m.checkpoint?.canUndo ? { ...m, checkpoint: { ...m.checkpoint, canUndo: false } } : m);

function reduceMessages(messages: DisplayMessage[], action: Action): DisplayMessage[] {
  const last = messages.at(-1);
  switch (action.type) {
    case "load":
      if (!action.ongoing) return action.messages;
      return [...action.messages, action.ongoing === "compact" ? PENDING_MARKER : !action.fresh && last?.role === "assistant" ? last : emptyReply];
    case "send":
      return [...lockCheckpoints(withoutNotes(messages)), action.user, emptyReply];
    case "withdraw":
      return messages.at(-2)?.role === "user" && last?.role === "assistant" && !last.trace?.length && !last.content
        ? messages.slice(0, -2) : messages;
    case "user":
    case "reply": {
      const index = messages.length - (action.type === "user" ? 2 : 1);
      const current = messages[index];
      if (current?.role !== (action.type === "user" ? "user" : "assistant")) return messages;
      if (Object.entries(action.patch).every(([key, value]) => current[key as keyof DisplayMessage] === value)) return messages;
      const next = messages.slice();
      next[index] = { ...current, ...action.patch };
      return next;
    }
    case "note":
      return [...withoutNotes(messages), { role: "system", content: "", error: action.error }];
    case "compact":
      return [...withoutNotes(messages), PENDING_MARKER];
    case "settle": {
      const rest = messages.filter((m) => !isPendingMarker(m));
      return action.checkpoint
        ? [...lockCheckpoints(rest), { role: "system", content: "", checkpoint: action.checkpoint }]
        : rest;
    }
  }
}

export function useChatMessages() {
  const [messages, dispatch] = useReducer(reduceMessages, []);
  // Only the optimistic user message has browser URLs. Revoke them when it
  // disappears or is replaced, including on an offline send or a chat switch.
  const previews = useRef(new Set<string>());
  const userFiles = messages.at(-2)?.files;
  useEffect(() => {
    for (const url of previews.current) {
      if (userFiles?.some((card) => card.url === url)) continue;
      URL.revokeObjectURL(url);
      previews.current.delete(url);
    }
  }, [messages, userFiles]);
  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const showSend = useCallback((content: string, files: SentFile[]) => {
    const cards = files.map(({ file }, i) => {
      const url = URL.createObjectURL(file);
      previews.current.add(url);
      return { id: "local-" + i, name: file.name, mimeType: file.type, size: file.size, url };
    });
    dispatch({ type: "send", user: { role: "user", content, ...(cards.length ? { files: cards } : {}) } });
  }, []);
  const updateReply = useCallback((patch: Partial<DisplayMessage>) => dispatch({ type: "reply", patch }), []);
  const noteFailure = useCallback((error: string) => dispatch({ type: "note", error }), []);
  const settleCompaction = useCallback((checkpoint: Checkpoint | null) => dispatch({ type: "settle", checkpoint }), []);

  /** Shows the reply as the lines so far made it. */
  const showReply = useCallback(
    (reply: StreamedReply) =>
      updateReply({
        content: traceText(reply.trace),
        ...(reply.trace.length ? { trace: reply.trace } : {}),
        ...(reply.files.length ? { files: reply.files } : {}),
        ...(reply.imageFiles.length ? { imageFiles: reply.imageFiles } : {}),
        ...(reply.error ? { error: reply.error } : {}),
      }),
    [updateReply]
  );

  return { messages, dispatch, showSend, showReply, updateReply, noteFailure, settleCompaction };
}
