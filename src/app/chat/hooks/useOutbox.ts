import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { FileCard } from "@/lib/files";
import { parseSelection } from "@/lib/selection";
import type { JobInfo, QueueItem } from "@/lib/types";
import type { EffortValue } from "@/lib/effort";

/**
 * A file of a message that is being sent: the browser's copy, and the id of
 * the draft the server stored when it was attached (see POST /api/uploads).
 */
export type SentFile = { id: string; file: File };

/** What the composer gets back of a message the user took back: its text, and its files, which are still drafts. */
export type Returned = { content: string; files: (FileCard & { file?: File })[] };

/** A message that waits for the reply, as the chat shows it; `local` while this tab has not got it to the server. */
export type ShownQueueItem = QueueItem & { local?: boolean };

const draftCards = (files: SentFile[]): FileCard[] =>
  files.map(({ id, file }) => ({ id, name: file.name, mimeType: file.type, size: file.size }));

const FIRST_RETRY_MS = 1_000;
const MAX_OUTBOX_MS = 30_000;

/** A send that the server has not taken yet: being sent, or waiting for the connection (`offline`). */
export type LocalSend = {
  requestId: string;
  conversationId: string;
  content: string;
  files: SentFile[];
  selection: string;
  effort: EffortValue | null | undefined; // the chat's effort when it was sent (see lib/effort.ts); null: the model's default, undefined: not known
  maxToolCalls?: number;
  offline: boolean;
  // A request of it may have reached the server, whose answer did not arrive
  tried: boolean;
  // The user took it back while it was on its way: once it is queued there, it is taken out again
  cancelled?: boolean;
  // The job stream confirmed delivery before the POST completed.
  delivered?: boolean;
};

// The sends of this tab that wait for the connection, kept while the chat page is not open
const outbox: LocalSend[] = [];

// The request ids of sends the user took back while they were on their way, which the chat does not show
const takenBack = new Set<string>();

/** What a send again retries, after its reply failed: the same request id, so the message is not stored twice. */
export type Resend = { content: string; files: string; requestId: string };

export type Delivery = {
  item: LocalSend;
  shownAsReply: boolean;
  resend: Resend;
  job?: JobInfo;
  queued?: QueueItem;
  delivered?: boolean;
  error?: string;
};

const returnedSend = (item: LocalSend): Returned => ({
  content: item.content,
  files: draftCards(item.files).map((card, i) => ({ ...card, file: item.files[i].file })),
});

/** Server queue, local retries and cancellation. Only pending sends own browser files. */
export function useOutbox(
  conversationId: string | null,
  conv: RefObject<string | null>,
  onReturned: (items: Returned[]) => void,
  onDelivery: (delivery: Delivery) => void
) {
  const handlers = useRef({ onReturned, onDelivery });
  useEffect(() => {
    handlers.current = { onReturned, onDelivery };
  });
  // The messages that wait on the server
  const [queue, setQueue] = useState<QueueItem[]>([]);
  // Goes up when the outbox changes
  const [, setOutboxTick] = useState(0);
  const queueRef = useRef<QueueItem[]>([]);
  const outboxTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const outboxDelay = useRef(FIRST_RETRY_MS);
  const flushing = useRef(false);
  const bumpOutbox = useCallback(() => setOutboxTick((n) => n + 1), []);

  // A queued draft can be taken back. A fresh queue snapshot releases files
  // that were sent, withdrawn on another device, or belong to a previous chat.
  const queuedFiles = useRef(new Map<string, File>());
  const showQueue = useCallback((items: QueueItem[]) => {
    const ids = new Set(items.flatMap((item) => item.files?.map((file) => file.id) ?? []));
    for (const id of queuedFiles.current.keys()) if (!ids.has(id)) queuedFiles.current.delete(id);
    queueRef.current = items;
    setQueue(items);
  }, []);

  const onStarted = useCallback((requestId?: string, queueId?: string) => {
    const queued = queueId && queueRef.current.find((item) => item.id === queueId);
    // Capture the original file identities before releasing the browser copies.
    const files = queued ? queued.files?.flatMap((card) => queuedFiles.current.get(card.id) ?? []) : undefined;
    if (queued) {
      showQueue(queueRef.current.filter((item) => item.id !== queueId));
    }
    const waiting = outbox.findIndex((item) => item.requestId === requestId);
    if (waiting >= 0) {
      const [item] = outbox.splice(waiting, 1);
      item.delivered = true;
      bumpOutbox();
      return item.files.map(({ file }) => file);
    }
    return files ?? [];
  }, [bumpOutbox, showQueue]);
  const hasWaiting = useCallback((id: string) => queueRef.current.length > 0 || outbox.some((o) => o.conversationId === id), []);

  // Set below: sends the outbox again
  const flushOutboxRef = useRef<() => void>(() => {});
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
            maxToolCalls: item.maxToolCalls,
            ...(item.tried ? { retry: true } : {}),
          }),
        });
      } catch {
        if (item.delivered) return;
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
        if (shownAsReply) handlers.current.onDelivery({ item, shownAsReply, resend });
        bumpOutbox();
        scheduleOutbox();
        return;
      }
      const data = (res.ok ? await res.json().catch(() => ({})) : {}) as { job?: JobInfo; queued?: QueueItem; delivered?: boolean };
      if (item.delivered) return;
      const here = conv.current === item.conversationId;
      const at = outbox.indexOf(item);
      if (at >= 0) outbox.splice(at, 1);
      bumpOutbox();

      if (!res.ok) {
        const message = (await res.text().catch(() => "")) || `Request failed (status ${res.status})`;
        if (!item.cancelled) {
          handlers.current.onDelivery({ item, shownAsReply, resend, error: message });
          if (!shownAsReply) handlers.current.onReturned([returnedSend(item)]);
        }
        return;
      }
      if (item.cancelled && !data.queued) setTimeout(() => takenBack.delete(item.requestId), 5_000);
      if (data.queued && item.cancelled) {
        // Taken back on its way: out of the queue again, quietly
        takenBack.add(item.requestId);
        const remove = () => fetch(`/api/conversations/${item.conversationId}/queue/${encodeURIComponent(data.queued!.id)}`, { method: "DELETE" });
        void remove()
          .catch(() => remove())
          .catch(() => {})
          .finally(() => setTimeout(() => takenBack.delete(item.requestId), 5_000));
      } else if (data.queued) {
        if (here) for (const { id, file } of item.files) queuedFiles.current.set(id, file);
        if (here && !queueRef.current.some((q) => q.id === data.queued!.id)) showQueue([...queueRef.current, data.queued]);
      }
      handlers.current.onDelivery({ item, shownAsReply, resend, ...data });
    },
    [bumpOutbox, conv, scheduleOutbox, showQueue]
  );

  const submit = useCallback(async (item: LocalSend, waits: boolean, resend: Resend) => {
    if (waits) {
      outbox.push(item);
      bumpOutbox();
    }
    await deliver(item, !waits, resend);
  }, [bumpOutbox, deliver]);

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
    return () => clearTimeout(outboxTimer.current);
  }, [flushOutbox]);

  // Messages that waited for the connection while the chat page was not open
  useEffect(() => {
    if (outbox.some((item) => item.offline)) flushOutboxRef.current();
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
    const copies = new Map(queuedFiles.current);
    const res = await fetch(`/api/conversations/${id}/stop`, { method: "POST" }).catch(() => null);
    const data = res?.ok ? ((await res.json().catch(() => null)) as { returned?: Returned[] } | null) : null;
    const returned = [
      ...(data?.returned ?? []).map((r) => ({ content: r.content, files: r.files.map((card) => ({ ...card, file: copies.get(card.id) })) })),
      ...local.map(returnedSend),
    ];
    if (data && conv.current === id) showQueue([]);
    if (returned.length) handlers.current.onReturned(returned);
  }, [bumpOutbox, conv, showQueue]);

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
        handlers.current.onReturned([returnedSend(taken)]);
        return;
      }
      const id = conv.current;
      if (!id) return;
      const before = queueRef.current;
      const copies = new Map(queuedFiles.current);
      showQueue(before.filter((q) => q.id !== item.id));
      const res = await fetch(`/api/conversations/${id}/queue/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => null);
      if (res?.ok) {
        const taken = (await res.json().catch(() => null)) as Returned | null;
        if (taken) handlers.current.onReturned([{ content: taken.content, files: (taken.files ?? []).map((card) => ({ ...card, file: copies.get(card.id) })) }]);
        return;
      }
      // Not taken back: it shows again, unless its turn came (404), which the stream tells
      if (res?.status !== 404 && conv.current === id && queueRef.current.length === before.length - 1) {
        for (const [id, file] of copies) queuedFiles.current.set(id, file);
        showQueue(before);
      }
    },
    [bumpOutbox, conv, showQueue]
  );

  // The messages that wait: those on the server, then those this tab has not got there yet
  const shownQueue: ShownQueueItem[] = [
    ...queue.filter((q) => !q.requestId || !takenBack.has(q.requestId)),
    ...outbox
      .filter((item) => item.conversationId === conversationId && !item.cancelled && !queue.some((q) => q.requestId === item.requestId))
      .map((item) => ({ id: item.requestId, content: item.content, ...(item.files.length ? { files: draftCards(item.files) } : {}), local: true })),
  ];

  return { queue: shownQueue, submit, showQueue, hasWaiting, onStarted, flushOutbox, cancel, cancelQueued };
}
