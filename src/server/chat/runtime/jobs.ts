// The work that runs for a conversation: a reply of the model, or a
// compaction the user asked for (/compact). It runs on the server, apart from
// the request that started it: the user can open another chat, lose the
// connection, or watch it from several devices, and it goes on; only stopJob
// stops it. One job runs per conversation at a time.
//
// A job keeps its lines (the NDJSON of a reply, see streamOllamaChat), each
// with its number, so that a client that comes (back) later gets them all, or
// those after the last one it had (see /api/live). The text and reasoning the
// model streams come in many small lines; a client that catches up gets each
// run of them as one line. A finished job stays a minute, also after the next
// one started, for the clients that were away when it ended; after that, the
// stored conversation has all of it.

import { createLineSplitter } from "@/lib/ndjson";
import type { JobInfo } from "@/lib/types";
import { NO_REDACTION, type Redactor } from "@/server/redact";
import { emitUserEvent } from "./events";

export type { JobInfo };
export type JobKind = JobInfo["kind"];

// A line of the job's output, as a client gets it: { j: job id, s: number, ...line }.
// `delta` is set on a line with only text or only reasoning, which a client that catches up gets merged
type Entry = { seq: number; text: string; delta?: { kind: "content" | "thinking"; text: string } };

type Job = JobInfo & {
  conversationId: string;
  userId: string;
  entries: Entry[];
  done: boolean;
  stopped: boolean;
  // A reply that ended with an error; `held` once the message after it was held for that (see send.ts)
  failed: boolean;
  held: boolean;
  abort: AbortController;
  finished: Promise<void>;
  listeners: Set<(text: string) => void>;
};

// How long a finished job stays for the clients that come back to it
const KEEP_MS = 60_000;

// The keys of the lines that are more than text or reasoning
const OTHER_KEYS = new Set(["tool", "pause", "checkpoint", "files", "images", "error", "end", "status", "cost", "context", "userFiles", "compacted", "stopped"]);

// On globalThis: the routes that start, watch and stop jobs may each get their own copy of this module.
// The latest job of each conversation, and the finished ones that stay, by their id
const store = globalThis as { llmlynxJobs?: Map<string, Job>; llmlynxFinishedJobs?: Map<string, Job> };
const jobs = (store.llmlynxJobs ??= new Map<string, Job>());
const finished = (store.llmlynxFinishedJobs ??= new Map<string, Job>());

const encoder = new TextEncoder();

/** A new job id: 16 hex characters. */
const newJobId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/** What a client needs of a line: null when nothing, such as Ollama's last line of a request. */
function lineOf(raw: string): { line: Record<string, unknown>; delta?: Entry["delta"] } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const line = obj as Record<string, unknown>;
  const keys = Object.keys(line);
  const message = line.message as { content?: unknown; thinking?: unknown } | undefined;
  if (message && typeof message === "object" && !keys.some((key) => OTHER_KEYS.has(key))) {
    // Of a line of Ollama's, only the text and reasoning: the rest is for the server
    const content = typeof message.content === "string" ? message.content : "";
    const thinking = typeof message.thinking === "string" ? message.thinking : "";
    if (content && thinking) return { line: { message: { content, thinking } } };
    if (content) return { line: { message: { content } }, delta: { kind: "content", text: content } };
    if (thinking) return { line: { message: { thinking } }, delta: { kind: "thinking", text: thinking } };
    return null;
  }
  // { done: true }: the client knows a reply is over from its { end } line
  if (keys.every((key) => key === "done")) return null;
  return { line };
}

const lineText = (job: Job, seq: number, line: Record<string, unknown>) => JSON.stringify({ j: job.id, s: seq, ...line });

/** Adds a line to the job's output and sends it to the clients watching it. */
function addLine(job: Job, parsed: NonNullable<ReturnType<typeof lineOf>>) {
  if (job.kind === "reply" && typeof parsed.line.error === "string" && parsed.line.error) job.failed = true;
  const seq = job.entries.length + 1;
  const entry: Entry = { seq, text: lineText(job, seq, parsed.line), ...(parsed.delta ? { delta: parsed.delta } : {}) };
  job.entries.push(entry);
  for (const listener of job.listeners) listener(entry.text);
}

/** The job's lines after line `after`, with each run of text, or of reasoning, as one line. */
function linesAfter(job: Job, after: number): string[] {
  const out: string[] = [];
  let run: { kind: "content" | "thinking"; text: string; seq: number } | null = null;
  const endRun = () => {
    if (run) out.push(lineText(job, run.seq, { message: { [run.kind]: run.text } }));
    run = null;
  };
  for (const entry of job.entries) {
    if (entry.seq <= after) continue;
    if (entry.delta && run?.kind === entry.delta.kind) {
      run.text += entry.delta.text;
      run.seq = entry.seq;
      continue;
    }
    endRun();
    if (entry.delta) run = { kind: entry.delta.kind, text: entry.delta.text, seq: entry.seq };
    else out.push(entry.text);
  }
  endRun();
  return out;
}

/** Each concurrent run needs independent buffers for secrets split over tokens. */
export function streamOutput(redactor: Redactor, emit: (parsed: NonNullable<ReturnType<typeof lineOf>>) => void) {
  // Text and reasoning each stream through a redactor of their own
  const streams = redactor.active ? { content: redactor.stream(), thinking: redactor.stream() } : null;
  const sendText = (kind: "content" | "thinking", text: string) => {
    if (text) emit({ line: { message: { [kind]: text } }, delta: { kind, text } });
  };
  /** What the redactors held back of `kinds`, as the run of text or reasoning it ends. */
  const flush = (...kinds: ("content" | "thinking")[]) => {
    for (const kind of kinds) if (streams) sendText(kind, streams[kind].flush());
  };
  const add = (parsed: NonNullable<ReturnType<typeof lineOf>>) => {
    if (!streams) return emit(parsed);
    const message = parsed.line.message as { content?: unknown; thinking?: unknown } | undefined;
    if (message && Object.keys(parsed.line).length === 1) {
      const content = typeof message.content === "string" ? message.content : "";
      const thinking = typeof message.thinking === "string" ? message.thinking : "";
      // Reasoning comes before the text: when one starts, the other's run is over
      if (content && !thinking) flush("thinking");
      if (thinking && !content) flush("content");
      const shownThinking = streams.thinking.push(thinking);
      const shownContent = streams.content.push(content);
      if (shownThinking && shownContent) emit({ line: { message: { content: shownContent, thinking: shownThinking } } });
      else {
        sendText("thinking", shownThinking);
        sendText("content", shownContent);
      }
      return;
    }
    flush("thinking", "content");
    emit({ ...parsed, line: redactor.fields(parsed.line) });
  };
  const decoder = new TextDecoder();
  const lines = createLineSplitter();
  function take(raw: string) {
    const parsed = lineOf(raw);
    if (parsed) add(parsed);
  }
  return {
    add,
    push: (bytes: Uint8Array) => lines.push(decoder.decode(bytes, { stream: true })).forEach(take),
    finish() {
      [...lines.push(decoder.decode()), ...lines.flush()].forEach(take);
      flush("thinking", "content");
    },
  };
}

const infoOf = (job: Job): JobInfo => ({
  id: job.id,
  kind: job.kind,
  after: job.after,
  ...(job.requestId ? { requestId: job.requestId } : {}),
});

/**
 * Starts a job for `conversationId` and returns what clients are told of it.
 * `run` makes its output, an NDJSON stream, which cancelling stops (and
 * stores what it has, see streamOllamaChat); its signal aborts when the job
 * is stopped. The output gets a last { end: true } line, after a { stopped:
 * true } line when stopJob stopped it. `onEnd` runs once it is over and no
 * longer counts as running, however it ended. The caller makes sure that no
 * other job of the conversation runs (see send.ts). Its lines go out without
 * the user's secrets (`redactor`, see server/redact.ts): text and reasoning
 * as they stream, holding back an end that could be the start of one.
 */
export function startJob({
  kind,
  conversationId,
  userId,
  after,
  requestId,
  run,
  onEnd,
  redactor = NO_REDACTION,
}: {
  kind: JobKind;
  conversationId: string;
  userId: string;
  after: number;
  requestId?: string | null;
  run: (signal: AbortSignal) => ReadableStream<Uint8Array>;
  onEnd?: () => Promise<void> | void;
  redactor?: Redactor;
}): JobInfo {
  const abort = new AbortController();
  const job: Job = {
    id: newJobId(),
    kind,
    after,
    ...(requestId ? { requestId } : {}),
    conversationId,
    userId,
    entries: [],
    done: false,
    stopped: false,
    failed: false,
    held: false,
    abort,
    finished: Promise.resolve(),
    listeners: new Set(),
  };
  jobs.set(conversationId, job);
  emitUserEvent(userId, { started: { conversationId, job: infoOf(job) } });

  const output = streamOutput(redactor, (parsed) => addLine(job, parsed));

  job.finished = (async () => {
    let cancelling: Promise<unknown> = Promise.resolve();
    try {
      const reader = run(abort.signal).getReader();
      const onAbort = () => {
        cancelling = reader.cancel().catch(() => {});
      };
      if (abort.signal.aborted) onAbort();
      else abort.signal.addEventListener("abort", onAbort, { once: true });
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          output.push(value);
        }
      } finally {
        abort.signal.removeEventListener("abort", onAbort);
        // Stopping waits until what the job wrote is stored
        await cancelling;
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        console.error(`A ${kind} of conversation ${conversationId} failed: ${(err as Error)?.message || err}`);
        output.add({ line: { error: "The reply stopped because of an error on the server." } });
      }
    }
    output.finish();
    if (job.stopped) addLine(job, { line: { stopped: true } });
    addLine(job, { line: { end: true } });
    job.done = true;
    job.listeners.clear();
    finished.set(job.id, job);
    const timer = setTimeout(() => {
      finished.delete(job.id);
      if (jobs.get(conversationId) === job) jobs.delete(conversationId);
    }, KEEP_MS);
    timer.unref?.();
  })();

  // Not part of `finished`: what runs at the end may start the next job, which waits for stopJob
  void job.finished.then(async () => {
    emitUserEvent(userId, { ended: { conversationId, jobId: job.id } });
    try {
      await onEnd?.();
    } catch (err) {
      console.error(`After a ${kind} of conversation ${conversationId}: ${(err as Error)?.message || err}`);
    }
  });
  return infoOf(job);
}

/** The job that runs for `conversationId`, if any. */
export function runningJob(conversationId: string): JobInfo | null {
  const job = jobs.get(conversationId);
  return job && !job.done ? infoOf(job) : null;
}

/** True while a job runs for `conversationId`. */
export const isRunning = (conversationId: string) => !!runningJob(conversationId);

/** How many jobs of `userId` run now. */
export function runningCount(userId: string): number {
  let count = 0;
  for (const job of jobs.values()) if (job.userId === userId && !job.done) count++;
  return count;
}

/**
 * Stops the job that runs for `conversationId`, if any, and waits until what
 * it wrote is stored. Returns whether one ran.
 */
export async function stopJob(conversationId: string): Promise<boolean> {
  const job = jobs.get(conversationId);
  if (!job || job.done) return false;
  job.stopped = true;
  job.abort.abort();
  await job.finished;
  return true;
}

/**
 * True, once, when the conversation's last job was a reply that ended with an
 * error: the message that waited for it then waits for the user (see send.ts).
 */
export function takeFailure(conversationId: string): boolean {
  const job = jobs.get(conversationId);
  if (!job?.done || job.kind !== "reply" || !job.failed || job.held) return false;
  job.held = true;
  return true;
}

/** True when the conversation's last job was a reply that ended well. */
export function lastReplyWent(conversationId: string): boolean {
  const job = jobs.get(conversationId);
  return !!job?.done && job.kind === "reply" && !job.failed && !job.stopped;
}

/** Forgets the jobs of a conversation that is deleted; one that runs must be stopped first. */
export function forgetJobs(conversationId: string) {
  const job = jobs.get(conversationId);
  if (job?.done) jobs.delete(conversationId);
  for (const [id, done] of finished) if (done.conversationId === conversationId) finished.delete(id);
}

/**
 * Sends `send` the lines of the job `jobId` of `conversationId` after line
 * `after`, at once, and then each new line as it comes, until the job ends
 * (its { end } line is the last) or the returned function is called. Returns
 * null when the conversation no longer has that job.
 */
export function watchJob(
  conversationId: string,
  jobId: string,
  after: number,
  send: (text: string) => void
): (() => void) | null {
  const latest = jobs.get(conversationId);
  const job = latest?.id === jobId ? latest : finished.get(jobId);
  if (!job || job.conversationId !== conversationId) return null;
  for (const text of linesAfter(job, after)) send(text);
  if (job.done) return () => {};
  job.listeners.add(send);
  return () => job.listeners.delete(send);
}

/** A line of the NDJSON a client gets that is not a job's own. */
export const ndjsonLine = (obj: object) => encoder.encode(JSON.stringify(obj) + "\n");
