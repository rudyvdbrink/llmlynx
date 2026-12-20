// What a user's open chats are told as it happens, over /api/live: a job (a
// reply or a compaction, see jobs.ts) started or ended in one of their
// conversations, the messages that wait in one changed (see queue.ts), or one
// was made, renamed, pinned or deleted (`removed`), for the list of chats.

import type { JobInfo, QueueItem } from "@/lib/types";

export type UserEvent =
  | { started: { conversationId: string; job: JobInfo } }
  | { ended: { conversationId: string; jobId: string } }
  | { queue: { conversationId: string; items: QueueItem[] } }
  | { changed: { conversationId: string; removed?: true } };

type Listener = (event: UserEvent) => void;

// On globalThis: the routes that cause events and /api/live may each get their own copy of this module
const store = globalThis as { llmlynxUserEvents?: Map<string, Set<Listener>> };
const listeners = (store.llmlynxUserEvents ??= new Map<string, Set<Listener>>());

/** Calls `listener` with each event of `userId` until the returned function is called. */
export function listenToUser(userId: string, listener: Listener): () => void {
  let set = listeners.get(userId);
  if (!set) listeners.set(userId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size && listeners.get(userId) === set) listeners.delete(userId);
  };
}

/** Tells the open chats of `userId` about `event`. */
export function emitUserEvent(userId: string, event: UserEvent) {
  for (const listener of listeners.get(userId) ?? []) {
    try {
      listener(event);
    } catch (err) {
      console.error(`Sending an event failed: ${(err as Error)?.message || err}`);
    }
  }
}
