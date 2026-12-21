"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { parseSelection } from "@/lib/selection";
import type { Checkpoint, ContextFill, JobInfo, QueueItem, ReplyStatus } from "@/lib/types";
import { endReply, isFileList, isToolLine, NEW_REPLY, readReplyLine, type StreamedReply } from "./streamedReply";
import { readConversation, type OpenedConversation } from "./useConversations";
import type { EffortValue } from "@/lib/effort";
import { useLiveConnection } from "./useLiveConnection";
import { useChatMessages } from "./useChatMessages";
import { useOutbox, type Delivery, type LocalSend, type Resend, type Returned, type SentFile } from "./useOutbox";

export { isPendingCheckpoint } from "./useChatMessages";
export type { Returned, SentFile, ShownQueueItem } from "./useOutbox";

// The chat of one conversation, as it happens on the server: the replies run
// there as jobs, apart from the requests that start them (see
// server/chat/runtime/jobs.ts), and the chat follows them over one stream per tab,
// /api/live, which it opens again whenever it breaks. So a reply goes on when
// the user opens another chat or loses the connection, shows on each of their
// devices, and shows from where it is when they come back. A message sent
// while a reply runs waits for a tool batch or the reply to end (see
// server/chat/runtime/queue.ts); one that cannot reach the server waits here, and is
// sent when the connection is back.

const isReplyStatus = (value: unknown): value is ReplyStatus =>
  value === "reading" || value === "loading" || value === "thinking" || value === "compacting";

// A { context } line: how full the model's context window is after a request
const isContextFill = (value: unknown): value is ContextFill =>
  !!value && typeof (value as ContextFill).used === "number" && typeof (value as ContextFill).full === "number";

const isCheckpoint = (value: unknown): value is Checkpoint =>
  !!value && typeof (value as Checkpoint).id === "string" && typeof (value as Checkpoint).summary === "string";

const RUNNING = "A reply is running. Compact the conversation when it is done.";

// crypto.randomUUID only exists on HTTPS and localhost, and the app is also used over plain HTTP
const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

// The list of chats loads again this long after the last change it was told of
const LIST_DELAY_MS = 400;

const fileIdentity = (files: File[]) => files.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join("|");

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
  maxToolCalls,
  ensureConversation,
  refreshConversations,
  setLiveCost,
  onReturned,
  onRemoved,
}: {
  conversationId: string | null; // the conversation the chat shows; null for a new chat
  selection: string;
  effort: EffortValue | null | undefined; // the chat's effort (see lib/effort.ts); null: the model's default, undefined: not known, so the server decides
  maxToolCalls?: number;
  ensureConversation: () => Promise<string>;
  refreshConversations: () => Promise<void>;
  // Shows what the conversation cost so far while the reply streams, until the list has it (null)
  setLiveCost: (live: { id: string; cost: number } | null) => void;
  // Messages the user took back (or stopped), for the composer
  onReturned: (returned: Returned[]) => void;
  // The conversation the chat shows was deleted, such as on another device
  onRemoved: () => void;
}) {
  const { messages, dispatch, showSend, showReply, updateReply, noteFailure, settleCompaction } = useChatMessages();
  const [isStreaming, setIsStreaming] = useState(false);
  // What the model is doing until its reply starts; null until the server says
  const [replyStatus, setReplyStatus] = useState<ReplyStatus | null>(null);
  // Goes up each time a tool call of a reply ends, so the sandbox panel loads again
  const [toolsDone, setToolsDone] = useState(0);
  // How full the model's context window is, as the last request said; null while that is not known
  const [context, setContext] = useState<ContextFill | null>(null);

  const conv = useRef<string | null>(null);
  const following = useRef<Following | null>(null);
  const starting = useRef<Starting | null>(null);
  // The lines of jobs of the conversation that the chat does not follow yet, such as one another device started
  const buffered = useRef(new Map<string, Record<string, unknown>[]>());
  // The send that failed, if the last one did. Sending the same text (and
  // files) again retries it under its request id, so the server does not store it twice.
  const failedSendRef = useRef<Resend | null>(null);
  // Which load of the conversation is the latest: an earlier one that finishes after it shows nothing
  const loads = useRef(0);
  // A load asked for while a send was on its way, made when its answer is in
  const loadAfterSend = useRef(false);

  const listTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // The latest props, for the stream's handlers, which live longer than one render
  const props = useRef({ selection, effort, maxToolCalls, ensureConversation, refreshConversations, setLiveCost, onReturned, onRemoved });
  useEffect(() => {
    props.current = { selection, effort, maxToolCalls, ensureConversation, refreshConversations, setLiveCost, onReturned, onRemoved };
  });

  const scheduleListRefresh = useCallback(() => {
    clearTimeout(listTimer.current);
    listTimer.current = setTimeout(() => void props.current.refreshConversations(), LIST_DELAY_MS);
  }, []);

  useEffect(() => () => clearTimeout(listTimer.current), []);

  // ===== The stream =====

  // Set below: (re)opens /api/live
  const connectRef = useRef<() => void>(() => {});

  const delivery = useRef<(result: Delivery) => void>(() => {});
  const { queue, submit, showQueue, hasWaiting, onStarted, flushOutbox, cancel, cancelQueued } =
    useOutbox(conversationId, conv, onReturned, (result) => delivery.current(result));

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
        settleCompaction(null);
      }
      if (following.current === f) following.current = null;
      setIsStreaming(!!starting.current);
      setReplyStatus(null);
      // Also after a stop: the steps the model finished cost what they cost
      void props.current.refreshConversations().then(() => props.current.setLiveCost(null));
    },
    [settleCompaction, showReply]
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
        dispatch({ type: "user", patch: { files: line.userFiles } });
      }
      const next = readReplyLine(f.reply, line);
      if (next !== f.reply) {
        const last = next.trace.at(-1);
        if (next.trace !== f.reply.trace && last?.kind === "user") {
          const { requestId, id, content, files } = last.message;
          const originals = onStarted(requestId, id);
          // A retry belongs to the newest user message. Other tabs may lack its browser files.
          f.resend = requestId && originals.length === (files?.length ?? 0)
            ? { requestId, content, files: fileIdentity(originals) } : null;
          if (files?.length) setToolsDone((n) => n + 1);
        }
        f.reply = next;
        showReply(next);
      }
      if (isToolLine(line.tool) && (line.tool.state === "done" || line.tool.state === "error")) setToolsDone((n) => n + 1);
      if (line.end === true) endJob(f);
    },
    [endJob, noteFailure, settleCompaction, showReply, dispatch, onStarted]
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
        dispatch({ type: "load", messages: opened.messages, ongoing: opened.job.kind });
        return;
      }
      following.current = null;
      dispatch({ type: "load", messages: opened.messages, ongoing: opened.job?.kind, fresh: true });
      if (!opened.job) {
        setIsStreaming(!!starting.current && starting.current.conversationId === opened.id);
        setReplyStatus(null);
        if (!same) connectRef.current();
        return;
      }
      follow(opened.job, null, true);
    },
    [dispatch, follow, showQueue]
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

  useEffect(() => {
    delivery.current = ({ item, shownAsReply, resend, job, queued, delivered, error }) => {
      const here = conv.current === item.conversationId;
      if (here && error) {
        if (shownAsReply) {
          updateReply({ error });
          failedSendRef.current = resend;
        } else noteFailure(error);
      } else if (here && job) {
        if (following.current?.job.id !== job.id) {
          if (!shownAsReply) showSend(item.content, item.files);
          follow(job, resend, false);
        }
      } else if (here && delivered) {
        loadAfterSend.current = true;
      } else if (here && shownAsReply && (queued || item.offline)) {
        dispatch({ type: "withdraw" });
      }
      if (shownAsReply) settleSend();
      else if (loadAfterSend.current && !starting.current) {
        loadAfterSend.current = false;
        void load();
      }
    };
  });

  /** Takes a line of /api/live in. */
  const onLine = useCallback(
    (obj: unknown, wasDropped: boolean) => {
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
        if (Array.isArray(hello.queue)) showQueue(hello.queue);
        void flushOutbox();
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
        onStarted(job.requestId);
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
    [applyLine, flushOutbox, follow, load, onStarted, scheduleListRefresh, showQueue]
  );

  const connect = useLiveConnection({
    onLine, onOnline: flushOutbox,
    cursor: () => {
      const f = following.current;
      const active = f && !f.ended && f.conversationId === conv.current;
      return { conversationId: conv.current, ...(active ? { job: f.job.id, after: f.seq } : {}) };
    },
  });

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  // Another conversation, or a new chat: the stream follows it
  useEffect(() => {
    if (conv.current === conversationId) return;
    conv.current = conversationId;
    buffered.current.clear();
    if (following.current?.conversationId !== conversationId) following.current = null;
    connectRef.current();
  }, [conversationId]);

  // ===== Sending =====

  const send = useCallback(
    async (text: string, files: SentFile[] = []) => {
      const content = text.trim();
      if (!content && !files.length) return;
      const { selection, effort, maxToolCalls, ensureConversation } = props.current;

      let conversationId: string;
      try {
        conversationId = await ensureConversation();
      } catch {
        noteFailure("Could not reach the server. Check your connection and send your message again.");
        props.current.onReturned([{ content, files: files.map(({ id, file }) => ({ id, file, name: file.name, size: file.size, mimeType: file.type })) }]);
        return;
      }
      // A new chat: the stream follows it from now on
      if (conv.current !== conversationId) {
        conv.current = conversationId;
        buffered.current.clear();
        following.current = null;
        connectRef.current();
      }

      const fileKey = fileIdentity(files.map(({ file }) => file));
      const failedSend = failedSendRef.current;
      const requestId = failedSend?.content === content && failedSend.files === fileKey ? failedSend.requestId : newRequestId();
      failedSendRef.current = null;
      const resend: Resend = { content, files: fileKey, requestId };
      const item: LocalSend = { requestId, conversationId, content, files, selection, effort, maxToolCalls, offline: false, tried: false };

      // While a reply runs, or messages wait before it, it waits too
      const waits = !!following.current || !!starting.current || hasWaiting(conversationId);
      if (!waits) {
        showSend(content, files);
        setIsStreaming(true);
        setReplyStatus(null);
        starting.current = { conversationId, kind: "reply", requestId, resend };
      }
      await submit(item, waits, resend);
    },
    [hasWaiting, noteFailure, showSend, submit]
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
      dispatch({ type: "compact" });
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
    [dispatch, follow, noteFailure, settleCompaction, settleSend]
  );

  /** Takes the user's last compaction back, while nothing was said since. Returns whether it is gone. */
  const undoCompact = useCallback(async (conversationId: string): Promise<boolean> => {
    const res = await fetch(`/api/conversations/${conversationId}/compact`, { method: "DELETE" }).catch(() => null);
    return !!res?.ok;
  }, []);

  const loadHistory = useCallback((opened: OpenedConversation) => show(opened), [show]);

  const reset = useCallback(() => {
    conv.current = null;
    following.current = null;
    starting.current = null;
    buffered.current.clear();
    dispatch({ type: "load", messages: [] });
    setContext(null);
    showQueue([]);
    setIsStreaming(false);
    setReplyStatus(null);
    connectRef.current();
  }, [dispatch, showQueue]);

  return {
    messages,
    queue,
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
