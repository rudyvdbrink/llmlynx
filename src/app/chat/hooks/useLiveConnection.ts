import { useCallback, useEffect, useRef } from "react";
import { readNdjson } from "@/lib/ndjson";

// /api/live sends a line every 15 seconds: longer without one, the connection is gone
const SILENCE_MS = 40_000;
// After a phone wakes, or the tab shows again, a connection this long without a line is opened anew
const STALE_MS = 20_000;
// The waits before the stream is opened again, and before messages that could not be sent are tried again
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;

type Cursor = { conversationId: string | null; job?: string; after?: number };

/** A single resumable stream for this tab, independent of sends and React renders. */
export function useLiveConnection({
  cursor, onLine, onOnline,
}: {
  cursor: () => Cursor;
  onLine: (line: unknown, wasDropped: boolean) => void;
  onOnline: () => void;
}) {
  const dropped = useRef(false);
  const live = useRef<{ abort: AbortController; lastLine: number } | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const retryDelay = useRef(FIRST_RETRY_MS);
  const handlers = useRef({ cursor, onLine, onOnline });
  useEffect(() => {
    handlers.current = { cursor, onLine, onOnline };
  });

  /** (Re)opens /api/live for the conversation the chat shows, coming back to the job it follows. */
  const connect = useCallback(function open() {
    live.current?.abort.abort();
    clearTimeout(retryTimer.current);
    const abort = new AbortController();
    const state = { abort, lastLine: Date.now() };
    live.current = state;
    const params = new URLSearchParams();
    const { conversationId, job, after } = handlers.current.cursor();
    if (conversationId) params.set("c", conversationId);
    if (job) {
      params.set("job", job);
      params.set("after", String(after));
    }
    void (async () => {
      try {
        const res = await fetch(`/api/live?${params}`, { signal: abort.signal, cache: "no-store" });
        if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
        await readNdjson(res.body, (obj) => {
          if (live.current !== state) return;
          state.lastLine = Date.now();
          const wasDropped = dropped.current;
          if (obj && typeof obj === "object" && "hello" in obj) {
            retryDelay.current = FIRST_RETRY_MS;
            dropped.current = false;
          }
          handlers.current.onLine(obj, wasDropped);
        });
      } catch {
        // Stopped on purpose, or broke
      }
      if (live.current !== state) return;
      dropped.current = true;
      const delay = retryDelay.current;
      retryDelay.current = Math.min(delay * 2, MAX_RETRY_MS);
      retryTimer.current = setTimeout(open, delay);
    })();
  }, []);

  // The stream stays open while the chat page is; it is opened anew when it goes quiet, the
  // connection comes back, or a phone wakes
  useEffect(() => {
    connect();
    const reopen = () => {
      dropped.current = true;
      connect();
    };
    const watchdog = setInterval(() => {
      if (live.current && Date.now() - live.current.lastLine > SILENCE_MS) reopen();
    }, 5_000);
    const onVisible = () => {
      if (document.visibilityState === "visible" && live.current && Date.now() - live.current.lastLine > STALE_MS) reopen();
    };
    const onOnline = () => {
      reopen();
      handlers.current.onOnline();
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
      const state = live.current;
      live.current = null;
      state?.abort.abort();
    };
  }, [connect]);
  return connect;
}
