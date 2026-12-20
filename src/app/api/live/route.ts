import { NextRequest } from "next/server";
import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { listenToUser } from "@/server/chat/runtime/events";
import { runningJob, watchJob } from "@/server/chat/runtime/jobs";
import { queueOf } from "@/server/chat/runtime/queue";

export const runtime = "nodejs";

// GET /api/live?c=<conversation id>&job=<job id>&after=<line>
// What an open chat follows, as an NDJSON stream that stays open: one per
// browser tab, for all of it. It starts with { hello: { job, queue } }: the
// job that runs for the conversation `c` the chat shows, if any, and the
// messages that wait for it. Then:
// - the lines of the jobs of `c` (see server/chat/runtime/jobs.ts), each with its job
//   (`j`) and number (`s`): of the one that runs, from its start, and of each
//   that starts later. With `job` and `after`, the chat comes back to the job
//   it followed: it gets that job's lines after line `after`, or { gone: <job
//   id> } when the job is no longer there (the stored conversation has it);
// - { started: { conversationId, job } } and { ended: { conversationId, jobId } }
//   for each job of the user's conversations, { queue: { conversationId, items } }
//   when the messages that wait for `c` change, and { changed: { conversationId,
//   removed? } } when a conversation is made, renamed, pinned or deleted;
// - { ping: 1 } every 15 seconds, by which the chat knows the connection still works.

// How often a line goes out when nothing else does: phones that change networks do not say the connection is gone
const PING_MS = 15_000;

const encoder = new TextEncoder();

export async function GET(req: NextRequest) {
  const user = await getCurrentUser().catch(() => null);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const params = req.nextUrl.searchParams;
  const asked = params.get("c");
  const watched = asked && (await prisma.conversation.findFirst({ where: { id: asked, userId: user.id }, select: { id: true } })) ? asked : null;
  const followed = params.get("job");
  const after = Math.max(0, parseInt(params.get("after") ?? "0", 10) || 0);
  const queue = watched ? await queueOf(watched) : [];

  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      let unwatch: (() => void) | null = null;
      const write = (text: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(text + "\n"));
        } catch {
          close();
        }
      };
      const send = (obj: object) => write(JSON.stringify(obj));
      /** Follows the job `id` of the watched conversation from after line `from`; false when it is not there. */
      const follow = (id: string, from: number) => {
        unwatch?.();
        unwatch = watched ? watchJob(watched, id, from, write) : null;
        return !!unwatch;
      };

      const running = watched ? runningJob(watched) : null;
      send({ hello: { job: running, queue } });
      if (watched && followed && !follow(followed, after)) send({ gone: followed });
      if (running && running.id !== followed) follow(running.id, 0);

      const unlisten = listenToUser(user.id, (event) => {
        if ("started" in event) {
          send(event);
          if (event.started.conversationId === watched) follow(event.started.job.id, 0);
        } else if ("queue" in event) {
          if (event.queue.conversationId === watched) send(event);
        } else send(event);
      });
      const ping = setInterval(() => send({ ping: 1 }), PING_MS);

      close = () => {
        if (!open) return;
        open = false;
        unwatch?.();
        unlisten();
        clearInterval(ping);
        req.signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      req.signal.addEventListener("abort", close, { once: true });
    },
    cancel() {
      close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
