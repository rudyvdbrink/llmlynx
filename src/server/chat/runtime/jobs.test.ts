import { afterEach, describe, expect, it } from "vitest";
import { listenToUser, type UserEvent } from "./events";
import { createRedactor } from "@/server/redact";
import { forgetJobs, isRunning, lastReplyWent, runningCount, runningJob, startJob, stopJob, takeFailure, watchJob } from "./jobs";

const encoder = new TextEncoder();

/** A job's output that the test writes line by line, and closes. */
function controlled() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    write: (obj: object | string) => controller.enqueue(encoder.encode((typeof obj === "string" ? obj : JSON.stringify(obj)) + "\n")),
    close: () => controller.close(),
    get cancelled() {
      return cancelled;
    },
  };
}

const parse = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let n = 0;
const ids = () => ({ conversationId: `conv-${++n}`, userId: `user-${n}` });

afterEach(() => {
  for (let i = 1; i <= n; i++) forgetJobs(`conv-${i}`);
});

describe("jobs", () => {
  it("keeps the lines a client needs, numbered, and ends with { end }", async () => {
    const { conversationId, userId } = ids();
    const out = controlled();
    const ended: string[] = [];
    const job = startJob({ kind: "reply", conversationId, userId, after: 3, run: () => out.stream, onEnd: () => void ended.push("x") });
    expect(runningJob(conversationId)).toEqual({ id: job.id, kind: "reply", after: 3 });

    out.write({ status: "thinking" });
    // Ollama's own lines: only their text and reasoning go on
    out.write({ model: "m", created_at: "t", message: { role: "assistant", content: "", thinking: "Hm" }, done: false });
    out.write({ model: "m", created_at: "t", message: { role: "assistant", content: "Hel" }, done: false });
    out.write({ model: "m", created_at: "t", message: { role: "assistant", content: "" }, done: true, eval_count: 3 });
    out.write("not json");
    out.write({ done: true });
    out.write({ tool: { id: "c1", state: "running" } });
    out.close();
    await tick();
    await tick();

    const seen: string[] = [];
    expect(watchJob(conversationId, job.id, 0, (t) => seen.push(t))).not.toBeNull();
    expect(parse(seen)).toEqual([
      { j: job.id, s: 1, status: "thinking" },
      { j: job.id, s: 2, message: { thinking: "Hm" } },
      { j: job.id, s: 3, message: { content: "Hel" } },
      { j: job.id, s: 4, tool: { id: "c1", state: "running" } },
      { j: job.id, s: 5, end: true },
    ]);
    expect(isRunning(conversationId)).toBe(false);
    expect(ended).toEqual(["x"]);
  });

  it("merges each run of text for a client that catches up, and sends the rest live", async () => {
    const { conversationId, userId } = ids();
    const out = controlled();
    const job = startJob({ kind: "reply", conversationId, userId, after: 0, run: () => out.stream });
    for (const t of ["a", "b", "c"]) out.write({ message: { thinking: t } });
    for (const t of ["d", "e"]) out.write({ message: { content: t } });
    out.write({ cost: 1 });
    out.write({ message: { content: "f" } });
    await tick();

    const seen: string[] = [];
    const unwatch = watchJob(conversationId, job.id, 0, (t) => seen.push(t))!;
    expect(parse(seen)).toEqual([
      { j: job.id, s: 3, message: { thinking: "abc" } },
      { j: job.id, s: 5, message: { content: "de" } },
      { j: job.id, s: 6, cost: 1 },
      { j: job.id, s: 7, message: { content: "f" } },
    ]);

    // From where a client left off: only what came after
    const later: string[] = [];
    watchJob(conversationId, job.id, 4, (t) => later.push(t));
    expect(parse(later).map((l) => l.s)).toEqual([5, 6, 7]);
    expect(parse(later)[0]).toEqual({ j: job.id, s: 5, message: { content: "e" } });

    seen.length = 0;
    out.write({ message: { content: "g" } });
    await tick();
    expect(parse(seen)).toEqual([{ j: job.id, s: 8, message: { content: "g" } }]);
    unwatch();
    out.write({ message: { content: "h" } });
    await tick();
    expect(seen).toHaveLength(1);
    out.close();
    await tick();
  });

  it("sends its lines without the user's secrets, also one split over several lines", async () => {
    const { conversationId, userId } = ids();
    const out = controlled();
    const redactor = createRedactor([{ handle: "PW", value: "S3cr3t-Pa55" }]);
    const job = startJob({ kind: "reply", conversationId, userId, after: 0, run: () => out.stream, redactor });
    out.write({ message: { thinking: "the password is S3c" } });
    out.write({ message: { thinking: "r3t-Pa55, so" } });
    out.write({ message: { content: "Done: S3cr3t" } });
    out.write({ tool: { id: "c1", label: "Typed “S3cr3t-Pa55”", state: "done" } });
    out.write({ message: { content: "-Pa55 is not" } });
    out.write({ error: "S3cr3t-Pa55 failed" });
    out.close();
    await tick();
    await tick();
    const seen: string[] = [];
    watchJob(conversationId, job.id, 0, (t) => seen.push(t));
    const lines = parse(seen);
    expect(lines.map(({ j: _j, s: _s, ...rest }) => rest)).toEqual([
      { message: { thinking: "the password is [secret:PW], so" } },
      // Held back as the start of a secret, then let out when the tool line ended the run of text: a secret is
      // never split over runs, as tool lines come between the model's turns
      { message: { content: "Done: S3cr3t" } },
      { tool: { id: "c1", label: "Typed “[secret:PW]”", state: "done" } },
      { message: { content: "-Pa55 is not" } },
      { error: "[secret:PW] failed" },
      { end: true },
    ]);
  });

  it("goes on when nobody watches, until it is stopped; stopping waits for it", async () => {
    const { conversationId, userId } = ids();
    const out = controlled();
    const job = startJob({ kind: "reply", conversationId, userId, after: 0, run: () => out.stream });
    expect(runningCount(userId)).toBe(1);
    out.write({ message: { content: "x" } });
    await tick();
    expect(await stopJob(conversationId)).toBe(true);
    expect(out.cancelled).toBe(true);
    expect(runningCount(userId)).toBe(0);
    const seen: string[] = [];
    watchJob(conversationId, job.id, 0, (t) => seen.push(t));
    expect(parse(seen).slice(-2)).toEqual([
      { j: job.id, s: 2, stopped: true },
      { j: job.id, s: 3, end: true },
    ]);
    expect(await stopJob(conversationId)).toBe(false);
  });

  it("tells the user's open chats when a job starts and ends", async () => {
    const { conversationId, userId } = ids();
    const events: UserEvent[] = [];
    const unlisten = listenToUser(userId, (e) => events.push(e));
    const out = controlled();
    const job = startJob({ kind: "compact", conversationId, userId, after: 5, requestId: "r1", run: () => out.stream });
    out.close();
    await tick();
    await tick();
    unlisten();
    expect(events).toEqual([
      { started: { conversationId, job: { id: job.id, kind: "compact", after: 5, requestId: "r1" } } },
      { ended: { conversationId, jobId: job.id } },
    ]);
  });

  it("keeps a finished job for those who come back to it, also after the next one started", async () => {
    const { conversationId, userId } = ids();
    const first = controlled();
    const one = startJob({ kind: "reply", conversationId, userId, after: 0, run: () => first.stream });
    first.write({ message: { content: "a" } });
    first.close();
    await tick();
    await tick();
    const second = controlled();
    const two = startJob({ kind: "reply", conversationId, userId, after: 2, run: () => second.stream });
    const seen: string[] = [];
    expect(watchJob(conversationId, one.id, 1, (t) => seen.push(t))).not.toBeNull();
    expect(parse(seen)).toEqual([{ j: one.id, s: 2, end: true }]);
    expect(watchJob(conversationId, two.id, 0, () => {})).not.toBeNull();
    // Not of another conversation, and gone once forgotten
    expect(watchJob("other", one.id, 0, () => {})).toBeNull();
    second.close();
    await tick();
    await tick();
    forgetJobs(conversationId);
    expect(watchJob(conversationId, one.id, 0, () => {})).toBeNull();
  });

  it("says once that a reply failed", async () => {
    const { conversationId, userId } = ids();
    const out = controlled();
    startJob({ kind: "reply", conversationId, userId, after: 0, run: () => out.stream });
    out.write({ error: "Ollama error: boom" });
    expect(takeFailure(conversationId)).toBe(false); // not while it runs
    out.close();
    await tick();
    await tick();
    expect(lastReplyWent(conversationId)).toBe(false);
    expect(takeFailure(conversationId)).toBe(true);
    expect(takeFailure(conversationId)).toBe(false);
    expect(lastReplyWent(conversationId)).toBe(false);

    const fine = controlled();
    startJob({ kind: "reply", conversationId, userId, after: 2, run: () => fine.stream });
    fine.write({ message: { content: "ok" } });
    fine.close();
    await tick();
    await tick();
    expect(takeFailure(conversationId)).toBe(false);
    expect(lastReplyWent(conversationId)).toBe(true);
  });

  it("ends with an error line when its output fails", async () => {
    const { conversationId, userId } = ids();
    const job = startJob({
      kind: "reply",
      conversationId,
      userId,
      after: 0,
      run: () =>
        new ReadableStream({
          pull() {
            throw new Error("boom");
          },
        }),
    });
    await tick();
    await tick();
    const seen: string[] = [];
    watchJob(conversationId, job.id, 0, (t) => seen.push(t));
    expect(parse(seen).map(({ j: _j, s: _s, ...rest }) => rest)).toEqual([
      { error: "The reply stopped because of an error on the server." },
      { end: true },
    ]);
  });
});
