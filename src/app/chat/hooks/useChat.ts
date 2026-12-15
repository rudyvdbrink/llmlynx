"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { readNdjson } from "@/lib/ndjson";
import { parseSelection } from "@/lib/selection";
import type { FileCard } from "@/lib/files";
import type { Checkpoint, ContextFill, DisplayMessage, JobInfo, QueueItem, ReplyStatus } from "@/lib/types";
import { traceText } from "@/lib/trace";
import { endReply, isFileList, isToolLine, NEW_REPLY, readReplyLine, type StreamedReply } from "./streamedReply";
import { readConversation, type OpenedConversation } from "./useConversations";
import type { EffortValue } from "@/lib/effort";

// The chat of one conversation, as it happens on the server: the replies run
// there as jobs, apart from the requests that start them (see
// server/chat/jobs.ts), and the chat follows them over one stream per tab,
// /api/live, which it opens again whenever it breaks. So a reply goes on when
// the user opens another chat or loses the connection, shows on each of their
// devices, and shows from where it is when they come back. A message sent
// while a reply runs waits on the server until it ends (see
// server/chat/queue.ts); one that cannot reach the server waits here, and is
// sent when the connection is back.

const isReplyStatus = (value: unknown): value is ReplyStatus =>
  value === "reading" || value === "loading" || value === "thinking" || value === "compacting";

// A { context } line: how full the model's context window is after a request
const isContextFill = (value: unknown): value is ContextFill =>
  !!value && typeof (value as ContextFill).used === "number" && typeof (value as ContextFill).full === "number";

const isCheckpoint = (value: unknown): value is Checkpoint =>
  !!value && typeof (value as Checkpoint).id === "string" && typeof (value as Checkpoint).summary === "string";

// The marker of a compaction that is still being made
const PENDING_CHECKPOINT = "pending";
const PENDING_MARKER: DisplayMessage = { role: "system", content: "", checkpoint: { id: PENDING_CHECKPOINT, summary: "", by: "user" } };

/** True for the marker of a compaction the server has not answered yet. */
export const isPendingCheckpoint = (checkpoint: Checkpoint) => checkpoint.id === PENDING_CHECKPOINT;

const isPendingMarker = (m: DisplayMessage) => !!m.checkpoint && isPendingCheckpoint(m.checkpoint);

// A note after the messages, such as why a compaction failed: the next message takes it away
const withoutNotes = (list: DisplayMessage[]) => list.filter((m) => !(m.role === "system" && !m.checkpoint));

/**
 * A file of a message that is being sent: the browser's copy, and the id of
 * the draft the server stored when it was attached (see POST /api/uploads).
 */
export type SentFile = { id: string; file: File };

/** What the composer gets back of a message the user took back: its text, and its files, which are still drafts. */
export type Returned = { content: string; files: (FileCard & { file?: File })[] };

/** A message that waits for the reply, as the chat shows it; `local` while this tab has not got it to the server. */
export type ShownQueueItem = QueueItem & { local?: boolean };

/** Cards for files that are still being sent, which show from the browser's copy. */
const localCards = (files: SentFile[]): FileCard[] =>
  files.map(({ file }, i) => ({
    id: `local-${i}`,
    name: file.name,
    mimeType: file.type,
    size: file.size,
    url: URL.createObjectURL(file),
  }));

// The browser's copies of the files this tab sent, by draft id: the composer shows them again when a message comes back
const sentFiles = new Map<string, File>();

/** The cards of the drafts `files`, with the browser's copy where this tab has it. */
const returnedFiles = (files: FileCard[]): Returned["files"] =>
  files.map((f) => {
    const file = sentFiles.get(f.id);
    return file ? { ...f, file } : f;
  });

const draftCards = (files: SentFile[]): FileCard[] =>
  files.map(({ id, file }) => ({ id, name: file.name, mimeType: file.type, size: file.size }));

const RUNNING = "A reply is running. Compact the conversation when it is done.";

// crypto.randomUUID only exists on HTTPS and localhost, and the app is also used over plain HTTP
const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

// /api/live sends a line every 15 seconds: longer without one, the connection is gone
const SILENCE_MS = 40_000;
// After a phone wakes, or the tab shows again, a connection this long without a line is opened anew
const STALE_MS = 20_000;
// The waits before the stream is opened again, and before messages that could not be sent are tried again
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;
const MAX_OUTBOX_MS = 30_000;
// The list of chats loads again this long after the last change it was told of
const LIST_DELAY_MS = 400;

/** A send that the server has not taken yet: being sent, or waiting for the connection (`offline`). */
type LocalSend = {
  requestId: string;
  conversationId: string;
  content: string;
  files: SentFile[];
  selection: string;
  effort: EffortValue | null | undefined; // the chat's effort when it was sent (see lib/effort.ts); null: the model's default, undefined: not known
  offline: boolean;
  // A request of it may have reached the server, whose answer did not arrive
  tried: boolean;
  // The user took it back while it was on its way: once it is queued there, it is taken out again
  cancelled?: boolean;
};

// The sends of this tab that wait for the connection, kept while the chat page is not open
const outbox: LocalSend[] = [];

// The request ids of sends the user took back while they were on their way, which the chat does not show
const takenBack = new Set<string>();

/** What a send again retries, after its reply failed: the same request id, so the message is not stored twice. */
type Resend = { content: string; files: string; requestId: string };

/** The job the chat follows: the lines it had, up to `seq`, and the reply they made. */
type Following = {
  job: JobInfo;
  conversationId: string;
  seq: number;
  reply: StreamedReply;
  ended: boolean;
  resend: Resend | null; // when this tab sent its message
};

/** A send of this tab whose answer has not come: the reply it starts shows at once. */
type Starting = { conversationId: string; kind: JobInfo["kind"]; requestId?: string; resend?: Resend };

export function useChat({
  conversationId,
  selection,
  effort,
  ensureConversation,
  refreshConversations,
  setLiveCost,
  onReturned,
  onRemoved,
}: {
  conversationId: string | null; // the conversation the chat shows; null for a new chat
  selection: string;
  effort: EffortValue | null | undefined; // the chat's effort (see lib/effort.ts); null: the model's default, undefined: not known, so the server decides
  ensureConversation: () => Promise<string>;
  refreshConversations: () => Promise<void>;
  // Shows what the conversation cost so far while the reply streams, until the list has it (null)
  setLiveCost: (live: { id: string; cost: number } | null) => void;
  // Messages the user took back (or stopped), for the composer
  onReturned: (returned: Returned[]) => void;
  // The conversation the chat shows was deleted, such as on another device
  onRemoved: () => void;
}) {
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  // What the model is doing until its reply starts; null until the server says
  const [replyStatus, setReplyStatus] = useState<ReplyStatus | null>(null);
  // Goes up each time a tool call of a reply ends, so the sandbox panel loads again
  const [toolsDone, setToolsDone] = useState(0);
  // How full the model's context window is, as the last request said; null while that is not known
  const [context, setContext] = useState<ContextFill | null>(null);
  // The messages that wait on the server
  const [queue, setQueue] = useState<QueueItem[]>([]);
  // Goes up when the outbox changes
  const [, setOutboxTick] = useState(0);

  const conv = useRef<string | null>(null);
  const following = useRef<Following | null>(null);
  const starting = useRef<Starting | null>(null);
  // The lines of jobs of the conversation that the chat does not follow yet, such as one another device started
  const buffered = useRef(new Map<string, Record<string, unknown>[]>());
  const queueRef = useRef<QueueItem[]>([]);
  // The send that failed, if the last one did. Sending the same text (and
  // files) again retries it under its request id, so the server does not store it twice.
  const failedSendRef = useRef<Resend | null>(null);
  // Which load of the conversation is the latest: an earlier one that finishes after it shows nothing
  const loads = useRef(0);
  // A load asked for while a send was on its way, made when its answer is in
  const loadAfterSend = useRef(false);

  // The connection to /api/live
  const live = useRef<{ abort: AbortController; lastLine: number } | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const retryDelay = useRef(FIRST_RETRY_MS);
  // It broke: what happened meanwhile is loaded when it is back
  const dropped = useRef(false);
  const outboxTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const outboxDelay = useRef(FIRST_RETRY_MS);
  const flushing = useRef(false);
  const listTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // The latest props, for the stream's handlers, which live longer than one render
  const props = useRef({ selection, effort, ensureConversation, refreshConversations, setLiveCost, onReturned, onRemoved });
  useEffect(() => {
    props.current = { selection, effort, ensureConversation, refreshConversations, setLiveCost, onReturned, onRemoved };
  });

  const bumpOutbox = useCallback(() => setOutboxTick((n) => n + 1), []);

  const showQueue = useCallback((items: QueueItem[]) => {
    queueRef.current = items;
    setQueue(items);
  }, []);

  const scheduleListRefresh = useCallback(() => {
    clearTimeout(listTimer.current);
    listTimer.current = setTimeout(() => void props.current.refreshConversations(), LIST_DELAY_MS);
  }, []);

  // Patch the assistant reply that is being streamed (always the last message).
  const updateReply = useCallback((patch: Partial<DisplayMessage>) => {
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last?.role !== "assistant") return prev;
      // Nothing that shows changed, such as while text is held back
      if (Object.entries(patch).every(([key, value]) => last[key as keyof DisplayMessage] === value)) return prev;
      return [...prev.slice(0, -1), { ...last, ...patch }];
    });
  }, []);

  // Patch the user message of the reply that is being streamed (the one before it).
  const updateUserMessage = useCallback((patch: Partial<DisplayMessage>) => {
    setMessages((prev) => {
      const user = prev[prev.length - 2];
      if (user?.role !== "user") return prev;
      return [...prev.slice(0, -2), { ...user, ...patch }, prev[prev.length - 1]];
    });
  }, []);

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

  /** Shows why something could not be done, such as opening a conversation, in a note after the messages. The next message takes it away. */
  const noteFailure = useCallback((message: string) => {
    setMessages((prev) => [...withoutNotes(prev), { role: "system", content: "", error: message }]);
  }, []);

  /** The marker of the compaction that is being made gives way to the made one, or to nothing. */
  const settleCompaction = useCallback((made: Checkpoint | null) => {
    setMessages((prev) => {
      const rest = prev.filter((m) => !isPendingMarker(m));
      if (!made) return rest;
      // An earlier compaction can no longer be taken back: this one is the last step now
      return [
        ...rest.map((m) => (m.checkpoint?.canUndo ? { ...m, checkpoint: { ...m.checkpoint, canUndo: false } } : m)),
        { role: "system", content: "", checkpoint: made },
      ];
    });
  }, []);

  // ===== The stream =====

  // Set below: (re)opens /api/live
  const connectRef = useRef<() => void>(() => {});

  /** The job is over: what it did stays, and the chat is free. */
  const endJob = useCallback(
    (f: Following) => {
      f.ended = true;
      if (f.job.kind === "reply") {
        if (f.reply.error && f.resend) failedSendRef.current = f.resend;
        f.reply = endReply(f.reply);
        showReply(f.reply);
      } else {
        // A compaction that was stopped, or whose outcome never came
        setMessages((prev) => prev.filter((m) => !isPendingMarker(m)));
      }
      if (following.current === f) following.current = null;
      setIsStreaming(!!starting.current);
      setReplyStatus(null);
      // Also after a stop: the steps the model finished cost what they cost
      void props.current.refreshConversations().then(() => props.current.setLiveCost(null));
    },
    [showReply]
  );

  /** Takes a line of the followed job in: the reply, or compaction, as it goes on. */
  const applyLine = useCallback(
    (f: Following, line: Record<string, unknown>) => {
      if (f.ended) return;
      if (typeof line.s === "number") {
        // Lines it had already, from before the connection broke
        if (line.s <= f.seq) return;
        f.seq = line.s;
      }
      if (f.job.kind === "compact") {
        if (isCheckpoint(line.compacted)) {
          settleCompaction(line.compacted);
          if (isContextFill(line.context)) setContext(line.context);
        }
        if (typeof line.error === "string" && line.error) {
          settleCompaction(null);
          noteFailure(line.error);
        }
        if (line.end === true) endJob(f);
        return;
      }
      if (isReplyStatus(line.status)) setReplyStatus(line.status);
      if (typeof line.cost === "number") props.current.setLiveCost({ id: f.conversationId, cost: line.cost });
      if (isContextFill(line.context)) setContext(line.context);
      // The stored copies of the files the user sent replace the browser's
      if (isFileList(line.userFiles)) {
        const files = line.userFiles;
        setMessages((prev) => {
          for (const card of prev[prev.length - 2]?.files ?? []) if (card.url) URL.revokeObjectURL(card.url);
          return prev;
        });
        updateUserMessage({ files });
      }
      const next = readReplyLine(f.reply, line);
      if (next !== f.reply) {
        f.reply = next;
        showReply(next);
      }
      if (isToolLine(line.tool) && (line.tool.state === "done" || line.tool.state === "error")) setToolsDone((n) => n + 1);
      if (line.end === true) endJob(f);
    },
    [endJob, noteFailure, settleCompaction, showReply, updateUserMessage]
  );

  /**
   * Follows the job `job` of the conversation the chat shows: the messages
   * end with its place (the reply's, or the compaction's marker). With
   * `replay`, the stream sends it again from its start; otherwise the lines
   * that came before are taken in.
   */
  const follow = useCallback(
    (job: JobInfo, resend: Resend | null, replay: boolean) => {
      const f: Following = { job, conversationId: conv.current ?? "", seq: 0, reply: NEW_REPLY, ended: false, resend };
      following.current = f;
      setIsStreaming(true);
      setReplyStatus(null);
      const lines = buffered.current.get(job.id) ?? [];
      buffered.current.delete(job.id);
      if (replay) connectRef.current();
      else for (const line of lines) applyLine(f, line);
    },
    [applyLine]
  );

  /** Shows the conversation as the server has it, and follows the job that runs for it. */
  const show = useCallback(
    (opened: OpenedConversation) => {
      const same = conv.current === opened.id;
      if (!same) {
        conv.current = opened.id;
        buffered.current.clear();
      }
      setContext(opened.context);
      showQueue(opened.queue);
      const f = following.current;
      if (opened.job && f && same && f.job.id === opened.job.id && !f.ended) {
        // Still following it: the reply as it streamed so far stays
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          const place = opened.job!.kind === "reply" ? (last?.role === "assistant" ? last : { role: "assistant" as const, content: "" }) : PENDING_MARKER;
          return [...opened.messages, place];
        });
        return;
      }
      following.current = null;
      if (!opened.job) {
        setMessages(opened.messages);
        setIsStreaming(!!starting.current && starting.current.conversationId === opened.id);
        setReplyStatus(null);
        if (!same) connectRef.current();
        return;
      }
      const place: DisplayMessage = opened.job.kind === "reply" ? { role: "assistant", content: "" } : PENDING_MARKER;
      setMessages([...opened.messages, place]);
      follow(opened.job, null, true);
    },
    [follow, showQueue]
  );

  /** Loads the conversation again from the server, such as after a job that another device started. */
  const load = useCallback(async () => {
    const id = conv.current;
    if (!id) return;
    // The reply a send starts shows at once; the load waits for its answer
    if (starting.current) {
      loadAfterSend.current = true;
      return;
    }
    const count = ++loads.current;
    try {
      const opened = await readConversation(id);
      if (count === loads.current && conv.current === id) show(opened);
    } catch {
      // What shows stays; the next change tries again
    }
  }, [show]);

  /** The send's answer came: a load asked for meanwhile is made now. */
  const settleSend = useCallback(() => {
    starting.current = null;
    if (!following.current) {
      setIsStreaming(false);
      setReplyStatus(null);
    }
    if (loadAfterSend.current) {
      loadAfterSend.current = false;
      void load();
    }
  }, [load]);

  /** Drops the message and reply a send showed at once, when the message waits after all. */
  const dropShownSend = useCallback(() => {
    setMessages((prev) => {
      const [user, reply] = prev.slice(-2);
      return user?.role === "user" && reply?.role === "assistant" && !reply.trace?.length && !reply.content ? prev.slice(0, -2) : prev;
    });
  }, []);

  // Set below: sends the outbox again
  const flushOutboxRef = useRef<() => void>(() => {});

  /** Takes a line of /api/live in. */
  const onLine = useCallback(
    (obj: unknown) => {
      if (!obj || typeof obj !== "object") return;
      const line = obj as Record<string, unknown>;
      // A line of a job of the conversation the chat shows
      if (typeof line.j === "string") {
        const f = following.current;
        if (f && f.job.id === line.j) applyLine(f, line);
        else {
          const lines = buffered.current.get(line.j) ?? [];
          lines.push(line);
          buffered.current.set(line.j, lines);
        }
        return;
      }
      const hello = line.hello as { job?: JobInfo | null; queue?: QueueItem[] } | undefined;
      if (hello) {
        retryDelay.current = FIRST_RETRY_MS;
        const wasDropped = dropped.current;
        dropped.current = false;
        if (Array.isArray(hello.queue)) showQueue(hello.queue);
        flushOutboxRef.current();
        const f = following.current;
        const job = hello.job ?? null;
        if (job && f?.job.id === job.id) return;
        const s = starting.current;
        if (job && s && s.conversationId === conv.current && s.kind === job.kind && (job.kind === "compact" || s.requestId === job.requestId)) {
          follow(job, s.resend ?? null, false);
          return;
        }
        // A job runs that the chat does not show, or what happened while the connection was gone
        if (job || (wasDropped && !f)) void load();
        return;
      }
      if (typeof line.gone === "string") {
        const f = following.current;
        if (f?.job.id === line.gone) {
          following.current = null;
          void load();
        }
        return;
      }
      const started = line.started as { conversationId: string; job: JobInfo } | undefined;
      if (started) {
        scheduleListRefresh();
        if (started.conversationId !== conv.current) return;
        const { job } = started;
        if (following.current?.job.id === job.id) return;
        const s = starting.current;
        if (s && s.conversationId === started.conversationId && s.kind === job.kind && (job.kind === "compact" || s.requestId === job.requestId)) {
          follow(job, s.resend ?? null, false);
          return;
        }
        // A message of this tab that waited, whose answer has not come, shows from the server now
        const waiting = outbox.findIndex((item) => item.requestId === job.requestId);
        if (waiting >= 0) {
          outbox.splice(waiting, 1);
          bumpOutbox();
        }
        void load();
        return;
      }
      if (line.ended) {
        scheduleListRefresh();
        return;
      }
      const queued = line.queue as { conversationId: string; items: QueueItem[] } | undefined;
      if (queued) {
        if (queued.conversationId === conv.current) showQueue(queued.items);
        return;
      }
      const changed = line.changed as { conversationId: string; removed?: boolean } | undefined;
      if (changed) {
        scheduleListRefresh();
        if (changed.removed && changed.conversationId === conv.current) props.current.onRemoved();
      }
    },
    [applyLine, bumpOutbox, follow, load, scheduleListRefresh, showQueue]
  );

  const onLineRef = useRef(onLine);
  useEffect(() => {
    onLineRef.current = onLine;
  }, [onLine]);

  /** (Re)opens /api/live for the conversation the chat shows, coming back to the job it follows. */
  const connect = useCallback(() => {
    live.current?.abort.abort();
    clearTimeout(retryTimer.current);
    const abort = new AbortController();
    const state = { abort, lastLine: Date.now() };
    live.current = state;
    const params = new URLSearchParams();
    if (conv.current) params.set("c", conv.current);
    const f = following.current;
    if (conv.current && f && !f.ended && f.conversationId === conv.current) {
      params.set("job", f.job.id);
      params.set("after", String(f.seq));
    }
    void (async () => {
      try {
        const res = await fetch(`/api/live?${params}`, { signal: abort.signal, cache: "no-store" });
        if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
        await readNdjson(res.body, (obj) => {
          if (live.current !== state) return;
          state.lastLine = Date.now();
          onLineRef.current(obj);
        });
      } catch {
        // Stopped on purpose, or broke
      }
      if (live.current !== state) return;
      dropped.current = true;
      const delay = retryDelay.current;
      retryDelay.current = Math.min(delay * 2, MAX_RETRY_MS);
      retryTimer.current = setTimeout(() => connectRef.current(), delay);
    })();
  }, []);

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  // The stream stays open while the chat page is; it is opened anew when it goes quiet, the
  // connection comes back, or a phone wakes
  useEffect(() => {
    connectRef.current();
    const reopen = () => {
      dropped.current = true;
      connectRef.current();
    };
    const watchdog = setInterval(() => {
      if (live.current && Date.now() - live.current.lastLine > SILENCE_MS) reopen();
    }, 5_000);
    const onVisible = () => {
      if (document.visibilityState === "visible" && live.current && Date.now() - live.current.lastLine > STALE_MS) reopen();
    };
    const onOnline = () => {
      reopen();
      flushOutboxRef.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", onVisible);
    return () => {
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", onVisible);
      clearTimeout(retryTimer.current);
      clearTimeout(outboxTimer.current);
      clearTimeout(listTimer.current);
      const state = live.current;
      live.current = null;
      state?.abort.abort();
    };
  }, []);

  // Another conversation, or a new chat: the stream follows it
  useEffect(() => {
    if (conv.current === conversationId) return;
    conv.current = conversationId;
    buffered.current.clear();
    if (following.current?.conversationId !== conversationId) following.current = null;
    connectRef.current();
  }, [conversationId]);

  // ===== Sending =====

  /** Tries the messages that wait for the connection again in a while, waiting longer each time. */
  const scheduleOutbox = useCallback(() => {
    clearTimeout(outboxTimer.current);
    const delay = outboxDelay.current;
    outboxDelay.current = Math.min(delay * 2, MAX_OUTBOX_MS);
    outboxTimer.current = setTimeout(() => flushOutboxRef.current(), delay);
  }, []);

  /**
   * Sends `item` to the server. `shownAsReply`: the message shows as the
   * next one, with its reply under it; otherwise it shows as waiting. One
   * that cannot reach the server waits in the outbox.
   */
  const deliver = useCallback(
    async (item: LocalSend, shownAsReply: boolean, resend: Resend) => {
      const { kind, value } = parseSelection(item.selection);
      let res: Response;
      try {
        res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: item.content,
            conversationId: item.conversationId,
            requestId: item.requestId,
            ...(item.files.length ? { uploads: item.files.map((f) => f.id) } : {}),
            ...(kind === "agent" ? { agentId: value } : { model: item.selection }),
            effort: item.effort,
            ...(item.tried ? { retry: true } : {}),
          }),
        });
      } catch {
        if (item.cancelled) {
          const at = outbox.indexOf(item);
          if (at >= 0) outbox.splice(at, 1);
          bumpOutbox();
          return;
        }
        // It waits for the connection, shown as waiting
        item.tried = true;
        item.offline = true;
        if (!outbox.includes(item)) outbox.push(item);
        if (shownAsReply) dropShownSend();
        bumpOutbox();
        if (shownAsReply) settleSend();
        scheduleOutbox();
        return;
      }
      const here = conv.current === item.conversationId;
      const at = outbox.indexOf(item);
      if (at >= 0) outbox.splice(at, 1);
      bumpOutbox();

      if (!res.ok) {
        const message = (await res.text().catch(() => "")) || `Request failed (status ${res.status})`;
        if (shownAsReply) {
          updateReply({ error: message });
          failedSendRef.current = resend;
        } else if (!item.cancelled) {
          if (here) noteFailure(message);
          props.current.onReturned([{ content: item.content, files: returnedFiles(draftCards(item.files)) }]);
        }
        if (shownAsReply) settleSend();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { job?: JobInfo; queued?: QueueItem; delivered?: boolean };
      if (item.cancelled && !data.queued) setTimeout(() => takenBack.delete(item.requestId), 5_000);
      if (data.job && here) {
        if (following.current?.job.id !== data.job.id) {
          if (!shownAsReply) {
            setMessages((prev) => [...withoutNotes(prev), { role: "user", content: item.content, ...(item.files.length ? { files: localCards(item.files) } : {}) }, { role: "assistant", content: "" }]);
          }
          follow(data.job, resend, false);
        }
      } else if (data.queued && item.cancelled) {
        // Taken back on its way: out of the queue again, quietly
        takenBack.add(item.requestId);
        const remove = () => fetch(`/api/conversations/${item.conversationId}/queue/${encodeURIComponent(data.queued!.id)}`, { method: "DELETE" });
        void remove()
          .catch(() => remove())
          .catch(() => {})
          .finally(() => setTimeout(() => takenBack.delete(item.requestId), 5_000));
      } else if (data.queued) {
        if (shownAsReply) dropShownSend();
        if (here && !queueRef.current.some((q) => q.id === data.queued!.id)) showQueue([...queueRef.current, data.queued]);
      } else if (data.delivered && here) {
        loadAfterSend.current = true;
      }
      if (shownAsReply) settleSend();
      else if (loadAfterSend.current && !starting.current) {
        loadAfterSend.current = false;
        void load();
      }
    },
    [bumpOutbox, dropShownSend, follow, load, noteFailure, scheduleOutbox, settleSend, showQueue, updateReply]
  );

  /** Sends the messages that waited for the connection again, in order. */
  const flushOutbox = useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true;
    clearTimeout(outboxTimer.current);
    try {
      for (const item of [...outbox]) {
        if (!item.offline || !outbox.includes(item)) continue;
        item.offline = false;
        bumpOutbox();
        await deliver(item, false, { content: item.content, files: "", requestId: item.requestId });
        if (item.offline) break;
      }
    } finally {
      flushing.current = false;
    }
    if (outbox.some((item) => item.offline)) scheduleOutbox();
    else outboxDelay.current = FIRST_RETRY_MS;
  }, [bumpOutbox, deliver, scheduleOutbox]);

  useEffect(() => {
    flushOutboxRef.current = () => void flushOutbox();
  }, [flushOutbox]);


  // Messages that waited for the connection while the chat page was not open
  useEffect(() => {
    if (outbox.some((item) => item.offline)) flushOutboxRef.current();
  }, []);

  const send = useCallback(
    async (text: string, files: SentFile[] = []) => {
      const content = text.trim();
      if (!content && !files.length) return;
      for (const f of files) sentFiles.set(f.id, f.file);
      const { selection, effort, ensureConversation } = props.current;

      let conversationId: string;
      try {
        conversationId = await ensureConversation();
      } catch {
        noteFailure("Could not reach the server. Check your connection and send your message again.");
        props.current.onReturned([{ content, files: returnedFiles(draftCards(files)) }]);
        return;
      }
      // A new chat: the stream follows it from now on
      if (conv.current !== conversationId) {
        conv.current = conversationId;
        buffered.current.clear();
        following.current = null;
        connectRef.current();
      }

      const fileKey = files.map(({ file }) => `${file.name}:${file.size}:${file.lastModified}`).join("|");
      const failedSend = failedSendRef.current;
      const requestId = failedSend?.content === content && failedSend.files === fileKey ? failedSend.requestId : newRequestId();
      failedSendRef.current = null;
      const resend: Resend = { content, files: fileKey, requestId };
      const item: LocalSend = { requestId, conversationId, content, files, selection, effort, offline: false, tried: false };

      // While a reply runs, or messages wait before it, it waits too
      const waits =
        !!following.current ||
        !!starting.current ||
        queueRef.current.length > 0 ||
        outbox.some((o) => o.conversationId === conversationId);
      if (waits) {
        outbox.push(item);
        bumpOutbox();
        await deliver(item, false, resend);
        return;
      }

      // The next message, with its reply under it
      setMessages((prev) => [
        // The note of a compaction that failed goes; one that was made can no longer be taken back
        ...withoutNotes(prev).map((m) => (m.checkpoint?.canUndo ? { ...m, checkpoint: { ...m.checkpoint, canUndo: false } } : m)),
        { role: "user", content, ...(files.length ? { files: localCards(files) } : {}) },
        { role: "assistant", content: "" },
      ]);
      setIsStreaming(true);
      setReplyStatus(null);
      starting.current = { conversationId, kind: "reply", requestId, resend };
      await deliver(item, true, resend);
    },
    [bumpOutbox, deliver, noteFailure]
  );

  /**
   * What /compact does: the model writes a summary of the conversation so far,
   * and gets it from then on in place of the steps before it. `keep` is what
   * the user asked to keep. A marker shows in the chat, in place of a message.
   */
  const compact = useCallback(
    async (keep: string) => {
      if (following.current || starting.current) {
        noteFailure(RUNNING);
        return;
      }
      setMessages((prev) => [...withoutNotes(prev), PENDING_MARKER]);
      setIsStreaming(true);
      try {
        const conversationId = await props.current.ensureConversation();
        if (conv.current !== conversationId) {
          conv.current = conversationId;
          buffered.current.clear();
          connectRef.current();
        }
        starting.current = { conversationId, kind: "compact" };
        const { kind, value } = parseSelection(props.current.selection);
        const res = await fetch(`/api/conversations/${conversationId}/compact`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keep, ...(kind === "agent" ? { agentId: value } : { model: props.current.selection }) }),
        });
        const data = (await res.json().catch(() => null)) as { job?: JobInfo; message?: string } | null;
        if (!res.ok || !data?.job) throw new Error(data?.message || `Request failed (status ${res.status})`);
        // The stream may have told of it first
        const now = following.current as Following | null;
        if (now?.job.id !== data.job.id) follow(data.job, null, false);
      } catch (err) {
        settleCompaction(null);
        noteFailure(
          err instanceof TypeError
            ? "Could not reach the server. Check your connection and try again."
            : (err as Error)?.message || "The conversation could not be compacted."
        );
      } finally {
        settleSend();
      }
    },
    [follow, noteFailure, settleCompaction, settleSend]
  );

  /** Takes the user's last compaction back, while nothing was said since. Returns whether it is gone. */
  const undoCompact = useCallback(async (conversationId: string): Promise<boolean> => {
    const res = await fetch(`/api/conversations/${conversationId}/compact`, { method: "DELETE" }).catch(() => null);
    return !!res?.ok;
  }, []);

  /**
   * The stop button: stops the reply (or compaction) of the conversation on
   * the server, whichever device started it. The messages that waited for it
   * come back to the composer.
   */
  const cancel = useCallback(async () => {
    const id = conv.current;
    if (!id) return;
    const local = outbox.filter((item) => item.conversationId === id && item.offline);
    for (const item of local) outbox.splice(outbox.indexOf(item), 1);
    if (local.length) bumpOutbox();
    const res = await fetch(`/api/conversations/${id}/stop`, { method: "POST" }).catch(() => null);
    const data = res?.ok ? ((await res.json().catch(() => null)) as { returned?: Returned[] } | null) : null;
    const returned = [
      ...(data?.returned ?? []).map((r) => ({ content: r.content, files: returnedFiles(r.files) })),
      ...local.map((item) => ({ content: item.content, files: returnedFiles(draftCards(item.files)) })),
    ];
    if (data && conv.current === id) showQueue([]);
    if (returned.length) props.current.onReturned(returned);
  }, [bumpOutbox, showQueue]);

  /** "Cancel send" on a message that waits: it comes back to the composer. */
  const cancelQueued = useCallback(
    async (item: ShownQueueItem) => {
      if (item.local) {
        const at = outbox.findIndex((o) => o.requestId === item.id);
        if (at < 0) return;
        const taken = outbox[at];
        // Waiting for the connection: it goes no further. On its way: it is taken out of the queue when it gets there
        if (taken.offline) outbox.splice(at, 1);
        else {
          taken.cancelled = true;
          takenBack.add(taken.requestId);
        }
        bumpOutbox();
        props.current.onReturned([{ content: taken.content, files: returnedFiles(draftCards(taken.files)) }]);
        return;
      }
      const id = conv.current;
      if (!id) return;
      const before = queueRef.current;
      showQueue(before.filter((q) => q.id !== item.id));
      const res = await fetch(`/api/conversations/${id}/queue/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => null);
      if (res?.ok) {
        const taken = (await res.json().catch(() => null)) as Returned | null;
        if (taken) props.current.onReturned([{ content: taken.content, files: returnedFiles(taken.files ?? []) }]);
        return;
      }
      // Not taken back: it shows again, unless its turn came (404), which the stream tells
      if (res?.status !== 404 && conv.current === id && queueRef.current.length === before.length - 1) showQueue(before);
    },
    [bumpOutbox, showQueue]
  );

  const loadHistory = useCallback((opened: OpenedConversation) => show(opened), [show]);

  const reset = useCallback(() => {
    conv.current = null;
    following.current = null;
    starting.current = null;
    buffered.current.clear();
    setMessages([]);
    setContext(null);
    showQueue([]);
    setIsStreaming(false);
    setReplyStatus(null);
    connectRef.current();
  }, [showQueue]);

  // The messages that wait: those on the server, then those this tab has not got there yet
  const shownQueue: ShownQueueItem[] = [
    ...queue.filter((q) => !q.requestId || !takenBack.has(q.requestId)),
    ...outbox
      .filter((item) => item.conversationId === conversationId && !item.cancelled && !queue.some((q) => q.requestId === item.requestId))
      .map((item) => ({ id: item.requestId, content: item.content, ...(item.files.length ? { files: draftCards(item.files) } : {}), local: true })),
  ];

  return {
    messages,
    queue: shownQueue,
    isStreaming,
    replyStatus,
    toolsDone,
    context,
    send,
    compact,
    undoCompact,
    cancel,
    cancelQueued,
    loadHistory,
    noteFailure,
    reset,
  };
}
