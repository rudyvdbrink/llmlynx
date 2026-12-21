// The two scanners, as the checks use them: the guard (tools/guard), which
// scores text for prompt injections, and clamd, which scans bytes for
// malware. Both run in the stack; no content leaves the server. Every scan
// is logged. What a scan that failed or timed out should have checked counts
// as not checked; the next scan tries the scanner again.
//
// The guard works on one batch of text at a time, so when several agents or
// chats need it at once, their texts wait their turn: the wait has no limit
// of its own, only the guard's work on each text has.

import { callMcpTool } from "@/server/tools/mcp";
import { contentHash, type AuditLog } from "./audit";
import { clamdScan } from "./clamd";
import { clamavServer, guardServer } from "./config";
import { GUARD_ANSWER_TIMEOUT_MS, VERDICT_CACHE_SIZE } from "./limits";

/**
 * "empty": there was no text to scan. A flagged scan has the text of the chunk
 * that scored highest (`chunk`), for the user to judge; the model never gets it.
 */
export type InjectionScan =
  | { status: "clean"; score: number }
  | { status: "flagged"; score: number; chunk?: string }
  | Unchecked
  | { status: "empty" };

/** `tooLong`: the scan ran out of time, or the guard answered that the text needs more work than it may take */
export type Unchecked = { status: "unchecked"; tooLong?: true };
const TOO_LONG: Unchecked = { status: "unchecked", tooLong: true };

type Verdict = Extract<InjectionScan, { status: "clean" | "flagged" }>;

export type VirusScan = { status: "clean" } | Unchecked | { status: "flagged"; signature: string };

// What clamd reports for content it could not scan whole, past one of its limits (AlertExceedsMax in
// tools/clamav/clamd.conf): not a virus, but not checked either
const LIMIT_EXCEEDED = "Heuristics.Limits.Exceeded.";

export type ScanOptions = {
  timeoutMs: number;
  signal: AbortSignal; // aborts when the chat or the upload is stopped
  audit: AuditLog;
  tool?: string; // the tool whose result is scanned, for the log
  host?: string | null; // the page's host, for the log
};

/** `budgetMs`: how long the guard may work on the text, not counting its wait behind other texts */
export type InjectionScanOptions = Omit<ScanOptions, "timeoutMs"> & { budgetMs: number };

// The newest verdicts of the guard by the SHA-256 of their text, so identical text is never scored
// twice; a flagged one keeps the text of its chunk that scored highest
const verdicts = new Map<string, Verdict>();
// The answers the guard still owes, by budget and hash: identical text asked for at once is scored once
const asking = new Map<string, Promise<Verdict | Unchecked>>();

function recall(hash: string) {
  const verdict = verdicts.get(hash);
  if (!verdict) return null;
  // Used again: it moves to the newest end
  verdicts.delete(hash);
  verdicts.set(hash, verdict);
  return verdict;
}

function remember(hash: string, verdict: Verdict) {
  verdicts.set(hash, verdict);
  if (verdicts.size > VERDICT_CACHE_SIZE) verdicts.delete(verdicts.keys().next().value!);
}

/** Forgets the verdicts. For tests. */
export function resetScanners() {
  verdicts.clear();
  asking.clear();
}

/**
 * Scans `text` for a prompt injection with the guard. "flagged" means its
 * score is at or above the guard's threshold. It waits for its turn at the
 * guard as long as that takes. Throws only when `signal` aborts.
 */
export async function scanInjection(text: string, { budgetMs, signal, audit, tool, host }: InjectionScanOptions): Promise<InjectionScan> {
  if (!text.trim()) return { status: "empty" };

  const hash = contentHash(text);
  const started = Date.now();
  const log = (result: InjectionScan): InjectionScan => {
    const about = { tool, check: "injection" as const, host, contentHash: hash, durationMs: Date.now() - started };
    if (result.status === "clean") audit.add({ ...about, verdict: "allow", reason: "clean", score: result.score });
    else if (result.status === "flagged") audit.add({ ...about, verdict: "block", reason: "injection", score: result.score });
    else audit.add({ ...about, verdict: "block", reason: "unchecked" });
    return result;
  };

  const known = recall(hash);
  if (known) return log(known);
  signal.throwIfAborted();
  const key = `${budgetMs}:${hash}`;
  let answer = asking.get(key);
  if (!answer) {
    answer = askGuard(text, hash, budgetMs).finally(() => asking.delete(key));
    asking.set(key, answer);
  }
  return log(await untilAborted(answer, signal));
}

/**
 * The guard's verdict on `text`. Not tied to a chat: the guard finishes a text
 * once it has it, so a stopped chat only stops waiting for the verdict, which
 * is still remembered.
 */
async function askGuard(text: string, hash: string, budgetMs: number): Promise<Verdict | Unchecked> {
  const server = guardServer();
  try {
    const out = await callMcpTool(
      server,
      "guard_scan_text",
      { text, max_seconds: budgetMs / 1000 },
      { signal: AbortSignal.timeout(GUARD_ANSWER_TIMEOUT_MS), timeoutMs: GUARD_ANSWER_TIMEOUT_MS }
    );
    if (out.isError) {
      // The guard answered that it cannot scan this text, such as one that is too long: it is not broken
      console.error(`The guard could not scan a text: ${out.text.slice(0, 200)}`);
      // tools/guard/src/server.py: "The text is too long to scan in time."
      return /too long/i.test(out.text) ? TOO_LONG : { status: "unchecked" };
    }
    const answer = JSON.parse(out.text) as { score?: unknown; flagged?: unknown; chunk?: unknown };
    if (typeof answer.score !== "number" || typeof answer.flagged !== "boolean") throw new Error("unexpected answer");
    const chunk = typeof answer.chunk === "string" && answer.chunk ? { chunk: answer.chunk } : {};
    const verdict: Verdict = answer.flagged
      ? { status: "flagged", score: answer.score, ...chunk }
      : { status: "clean", score: answer.score };
    remember(hash, verdict);
    return verdict;
  } catch (err) {
    console.error(`The guard did not answer: ${(err as Error)?.message || err}`);
    return { status: "unchecked" };
  }
}

/** `work`'s outcome, unless `signal` aborts first: then rejects with its reason. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Scans `data` for malware with clamd. Throws only when `signal` aborts. */
export async function scanVirus(data: Uint8Array, { timeoutMs, signal, audit, tool, host }: ScanOptions): Promise<VirusScan> {
  const server = clamavServer();

  const started = Date.now();
  const log = (result: VirusScan): VirusScan => {
    const about = { tool, check: "virus" as const, host, contentHash: contentHash(data), durationMs: Date.now() - started };
    if (result.status === "clean") audit.add({ ...about, verdict: "allow", reason: "clean" });
    else if (result.status === "flagged") audit.add({ ...about, verdict: "block", reason: "virus" });
    else audit.add({ ...about, verdict: "block", reason: "unchecked" });
    return result;
  };

  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const result = await clamdScan(data, { ...server, timeoutMs, signal: AbortSignal.any([signal, timeout]) });
    if (!result.infected) return log({ status: "clean" });
    if (result.signature.startsWith(LIMIT_EXCEEDED)) return log({ status: "unchecked" });
    return log({ status: "flagged", signature: result.signature });
  } catch (err) {
    if (signal.aborted) throw err;
    console.error(`The virus scan failed: ${(err as Error)?.message || err}`);
    return log(timeout.aborted ? TOO_LONG : { status: "unchecked" });
  }
}
