// Replies that wait for the user's choice: about flagged content from the
// internet ("flagged": remove it and continue, or mark it fine), or, in a
// tainted chat, about running code ("approval": run it, or go on without). A pause
// lives as long as the reply it belongs to runs (see server/chat/runtime/jobs.ts),
// also while nobody watches it. It ends as "stop" when the reply is stopped.
// When nobody answers in time, one about flagged content ends as "timeout"
// (the reply goes on without it), and one about running code as "stop". Only
// the user it was opened for can answer it, once, from any of their devices.

import { randomUUID } from "node:crypto";
import type { ApprovalDecision, PauseDecision, PauseOutcome } from "@/lib/types";
import { PAUSE_TIMEOUT_MS } from "./limits";

export type PauseKind = "flagged" | "approval";

/** What a pause can be answered with, by its kind. */
export type Answer = PauseDecision | ApprovalDecision;

const ANSWERS: Record<PauseKind, Answer[]> = { flagged: ["remove", "fine"], approval: ["run", "skip"] };

/** How a pause can end: with an answer, or without one. */
type Outcome<Kind extends PauseKind> = Kind extends "approval" ? ApprovalDecision | "stop" : PauseOutcome;

type Pending = { userId: string; kind: PauseKind; settle: (decision: Outcome<PauseKind>) => void };

// On globalThis: the chat route opens a pause and another route answers it, and
// each route may get its own copy of this module
const store = globalThis as { llmlynxPauses?: Map<string, Pending> };
const pending = (store.llmlynxPauses ??= new Map<string, Pending>());

/**
 * Opens a pause of `kind` for `userId`. `decision` resolves with their choice,
 * with "stop" when `signal` aborts, or, when `timeoutMs` pass without a
 * choice, with "timeout" about flagged content and "stop" about running code.
 */
export function openPause<Kind extends PauseKind = "flagged">(
  userId: string,
  signal: AbortSignal,
  timeoutMs = PAUSE_TIMEOUT_MS,
  kind: Kind = "flagged" as Kind
): { id: string; decision: Promise<Outcome<Kind>> } {
  const id = randomUUID();
  const decision = new Promise<Outcome<PauseKind>>((resolve) => {
    const settle = (choice: Outcome<PauseKind>) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(choice);
    };
    const onAbort = () => settle("stop");
    const timer = setTimeout(() => settle(kind === "flagged" ? "timeout" : "stop"), timeoutMs);
    pending.set(id, { userId, kind, settle });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return { id, decision: decision as Promise<Outcome<Kind>> };
}

/**
 * Answers the pause `id` with `decision`. Returns false when there is no such
 * pause any more (it was answered, or its reply ended), it is not `userId`'s,
 * or `decision` is not an answer to its kind of pause.
 */
export function answerPause(id: string, userId: string, decision: Answer): boolean {
  const pause = pending.get(id);
  if (!pause || pause.userId !== userId || !ANSWERS[pause.kind].includes(decision)) return false;
  pause.settle(decision);
  return true;
}
