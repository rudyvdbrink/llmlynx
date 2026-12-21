// The security layer's entry point, used by runTool (server/tools/run.ts)
// and by the upload path (server/files/uploads.ts). It guards against two
// things: text from the internet that tries to instruct the model (prompt
// injection), and malware.
//
// After a call of a tool whose result comes from the internet, the result is
// scanned (scan.ts) before the model gets anything. A file is checked when
// it arrives (checkFile); of a download, only the start of its text the model
// gets then is scanned for injections, and the rest when the model reads it
// (checkFileRead). The guard scans only the text that can carry instructions
// (extract.ts). Flagged text is withheld, until the user marks it fine: the
// flag is then kept as a false positive of the guard (labels.ts).

import type { Prisma } from "@prisma/client";
import { fileKind } from "@/lib/files";
import type { ApprovalDecision, PauseOutcome, StepSecurity } from "@/lib/types";
import { prisma } from "@/server/db/prisma";
import { convertFile } from "@/server/files/convert";
import { isUntrusted, rememberedScan, rememberScan, type ConversationFile, type FileInfo, type RememberedScan } from "@/server/files/store";
import type { Args, ToolSpec, ToolResult } from "@/server/tools/definitions";
import { contentHash, createAuditLog, type AuditLog } from "./audit";
import { contextFromSteps, type SecurityContext } from "./context";
import { formatOf, guardText } from "./extract";
import { falsePositiveLabel } from "./labels";
import { FILE_GUARD_BUDGET_MS, TOOL_GUARD_BUDGET_MS, TOOL_SCAN_TIMEOUT_MS, UPLOAD_VIRUS_TIMEOUT_MS } from "./limits";
import { openPause } from "./pause";
import { scanInjection, scanVirus, type InjectionScan, type VirusScan } from "./scan";
import { hostOf } from "./urls";

/** The security checks of one chat request: what they know about the conversation, and their log. */
export type SecuritySession = { userId: string; context: SecurityContext; audit: AuditLog };

/** What the model gets, and what is stored, in place of content that looked like a prompt injection. */
export const WITHHELD_NOTICE = "Withheld by llmlynx: the content looked like instructions aimed at the model.";

// What the dialogs call content that is not from a web page: "Text from the code's output looks like ..."
const SOURCES: Record<string, string> = {
  run_code: "the code's output",
  read_run_log: "the code's output",
  install_packages: "the install's report",
  git: "git's output",
};

// Unicode tag characters are invisible and can carry a hidden prompt
const TAG_CHARACTERS = /[\u{E0000}-\u{E007F}]/gu;

/**
 * Starts the checks of a chat request in `conversationId`, with one query for
 * the stored conversation. Returns the session for the tool calls, or null
 * when the chat has no tools.
 */
export async function openSecurity({
  userId,
  conversationId,
  tools,
  audit,
}: {
  userId: string;
  conversationId: string;
  tools: Pick<ToolSpec, "name">[];
  audit: AuditLog;
}): Promise<SecuritySession | null> {
  if (!tools.length) return null;
  return { userId, audit, context: await storedContext(conversationId) };
}

/** The context of the stored conversation `conversationId`, with one query. */
async function storedContext(conversationId: string): Promise<SecurityContext> {
  const steps = await prisma.message.findMany({ where: { conversationId, role: "tool" }, select: { metadata: true } });
  return contextFromSteps(steps);
}

/**
 * Whether the chat of `session` is still tainted, before code runs in it: the
 * user may have marked its flags false positives since the reply started.
 * Text left out in this reply without a stored flag still taints it. Every
 * earlier result of the reply is stored by then: its calls run one by one.
 */
export async function stillTainted(session: SecuritySession, conversationId: string): Promise<boolean> {
  const { context } = session;
  if (!context.tainted || context.leftOut) return context.tainted;
  context.tainted = (await storedContext(conversationId)).tainted;
  return context.tainted;
}

/**
 * Marks the prompt injection flag of the stored tool step `stepId` a false
 * positive, at the word of `userId`, whose conversation it must be in: it no
 * longer taints the chat, so code runs without asking. The flagged content
 * stays withheld, as the reply went on without it. The mark is logged, and the
 * flagged text kept with it (see labels.ts). Returns false when there is no
 * such flagged step.
 */
export async function markFalsePositive(userId: string, stepId: string): Promise<boolean> {
  const step = await prisma.message.findFirst({
    where: { id: stepId, role: "tool", conversation: { userId } },
    select: { metadata: true, toolName: true, conversationId: true },
  });
  const metadata = (step?.metadata ?? {}) as Prisma.JsonObject;
  const security = metadata.security as Prisma.JsonObject | undefined;
  if (!step || security?.flag !== "injection") return false;
  if (security.falsePositive === true) return true;
  // Stored by saveToolResult from a StepSecurity
  const label = await falsePositiveLabel({ userId, stepId, tool: step.toolName, security: security as StepSecurity });
  await prisma.$transaction([
    prisma.message.update({ where: { id: stepId }, data: { metadata: { ...metadata, security: { ...security, falsePositive: true } } } }),
    ...(label ? [prisma.injectionLabel.create({ data: label })] : []),
  ]);
  const audit = createAuditLog(userId, step.conversationId);
  audit.add({ tool: step.toolName ?? undefined, check: "decision", verdict: "allow", reason: "false_positive", decision: "false_positive" });
  await audit.flush();
  return true;
}

/**
 * What a tool call returns in place of flagged content from the internet,
 * following the detection table: a virus is discarded, a prompt injection is
 * withheld and pauses the reply for the user's choice, and content that could
 * not be checked is withheld. `source` is what was flagged: a page's host, or
 * a file name. `tooLong`: not checked because it was too long to scan in time.
 * `allow` gives the result of a prompt injection the user marks fine; without
 * it, there is no pause, for a tool that only leaves the flagged text out.
 */
export function flaggedResult(
  flag: StepSecurity["flag"],
  source: string,
  { score, chunk, tooLong, allow }: { score?: number; chunk?: string; tooLong?: boolean; allow?: () => Promise<ToolResult> } = {}
): ToolResult {
  const none = { images: [], files: [], error: true };
  if (flag === "virus") {
    return {
      ...none,
      text: "Error: discarded: the content was flagged as malware; use another source.",
      note: "discarded",
      security: { flag, source },
    };
  }
  if (flag === "unchecked") {
    return {
      ...none,
      text: `Error: this content ${tooLong ? "was too long to check for safety in time" : "could not be checked for safety"}, so it was withheld. Do not request it again; use other sources or answer without it.`,
      note: "not checked",
      security: { flag, source },
    };
  }
  return {
    ...none,
    text: WITHHELD_NOTICE,
    note: "withheld",
    security: { flag, source, ...(score !== undefined ? { score } : {}), ...(chunk ? { chunk } : {}) },
    ...(allow ? { pause: { source, allow } } : {}),
  };
}

/**
 * The checks after a tool call. The result of a tool whose output comes from
 * the internet or from code is scanned for a prompt injection and for
 * malware, in parallel (the injection scan waits its turn at the guard, however
 * busy it is); the model gets it only when both pass (see
 * `flaggedResult` otherwise), or when the user marks what the first flagged
 * fine. What a run did to the sandbox stays, also when its output is withheld.
 * Throws only when `signal` aborts.
 */
export async function checkAfterCall(
  def: ToolSpec,
  args: Args,
  result: ToolResult,
  session: SecuritySession,
  signal: AbortSignal
): Promise<ToolResult> {
  const { context, audit } = session;
  // Flagged already, or checked by the tool itself
  if (result.security || !def.effects.untrustedOutput || result.scanned) return result;

  const text = result.text.replace(TAG_CHARACTERS, "");
  const host = hostOf(args.url);
  const about = { signal, audit, tool: def.name, host };
  const virusScan = { ...about, timeoutMs: TOOL_SCAN_TIMEOUT_MS };
  // A part that is not in the text as it was marked is scanned again with the rest
  const unjudged = (result.fine ?? []).reduce((rest, part) => rest.replace(part, () => ""), text);
  const [injection, ...viruses] = await Promise.all([
    scanInjection(unjudged, { ...about, budgetMs: TOOL_GUARD_BUDGET_MS }),
    scanVirus(Buffer.from(text), virusScan),
    ...result.images.map((image) => scanVirus(Buffer.from(image.data, "base64"), virusScan)),
  ]);
  const source = host ?? SOURCES[def.name] ?? def.name.replace(/_/g, " ");
  // What a run of code did to the sandbox happened, whatever it printed: it ran, only its output is withheld
  const done = {
    files: result.files,
    deletions: result.deletions,
    repository: result.repository,
    run: result.run,
    ...(result.run ? { label: def.label(args, "done") } : {}),
  };

  /** The result when none of `scans` flagged anything: withheld when one of them could not be done */
  const passed = (scans: (InjectionScan | VirusScan)[]): ToolResult => {
    const unchecked = scans.filter((scan) => scan.status === "unchecked");
    if (!unchecked.length) return { ...result, text };
    return { ...flaggedResult("unchecked", source, { tooLong: unchecked.some((scan) => scan.tooLong) }), ...done };
  };

  if (viruses.some((virus) => virus.status === "flagged")) return { ...flaggedResult("virus", source), ...done };
  if (injection.status === "flagged") {
    context.tainted = true;
    // The user's word is about the instructions only: the virus scans still count
    return { ...flaggedResult("injection", source, { ...injection, allow: async () => passed(viruses) }), ...done };
  }
  return passed([injection, ...viruses]);
}

/** What is remembered with a file whose part `text` the user marked fine, as checkFileRead finds it. */
export function markedFine(text: string, score: number): Record<string, RememberedScan> {
  return { [contentHash(text.replace(TAG_CHARACTERS, ""))]: { flagged: false, score } };
}

/**
 * The check of `text`, a part of an untrusted file (made by code, or
 * downloaded), before the model reads it: it is scanned for a prompt
 * injection, unless that part was scanned before, whose verdict is remembered
 * with the file. Returns the result the model gets in its place when it is
 * flagged or could not be checked (see `flaggedResult`), or null when the
 * model may read it. Hidden Unicode tag characters are removed first: `text`
 * in the answer is what the model may read. `shown` makes the tool's result of
 * that text: with it, a flagged part pauses the reply, and the model gets that
 * result once the user marks it fine, which is remembered with the file.
 * Throws only when `signal` aborts.
 */
export async function checkFileRead({
  file,
  text,
  tool,
  session,
  signal,
  shown,
}: {
  file: Pick<ConversationFile, "id" | "name" | "origin">;
  text: string;
  tool: string;
  session: SecuritySession;
  signal: AbortSignal;
  shown?: (text: string) => ToolResult;
}): Promise<{ blocked: ToolResult } | { text: string }> {
  if (!isUntrusted(file)) return { text };
  const clean = text.replace(TAG_CHARACTERS, "");
  const hash = contentHash(clean);
  const flagged = (score: number, chunk?: string) => {
    session.context.tainted = true;
    const allow = shown && (async () => {
      await rememberScan(file.id, hash, { flagged: false, score });
      return shown(clean);
    });
    return { blocked: flaggedResult("injection", file.name, { score, chunk, allow }) };
  };

  const known = await rememberedScan(file.id, hash);
  if (known) {
    const about = { tool, check: "injection" as const, contentHash: hash, score: known.score, durationMs: 0 };
    session.audit.add({ ...about, verdict: known.flagged ? "block" : "allow", reason: known.flagged ? "injection" : "clean" });
    return known.flagged ? flagged(known.score, known.chunk) : { text: clean };
  }

  const scan = await scanInjection(guardText(clean, formatOf(file.name)), { budgetMs: TOOL_GUARD_BUDGET_MS, signal, audit: session.audit, tool });
  if (scan.status === "unchecked") return { blocked: flaggedResult("unchecked", file.name, scan) };
  if (scan.status === "flagged") {
    await rememberScan(file.id, hash, { flagged: true, score: scan.score, ...(scan.chunk ? { chunk: scan.chunk } : {}) });
    return flagged(scan.score, scan.chunk);
  }
  if (scan.status === "clean") await rememberScan(file.id, hash, { flagged: false, score: scan.score });
  return { text: clean };
}

/**
 * Waits for the user's choice about flagged content that paused the reply:
 * "remove" (go on without it) or "fine" (the flag is a false positive, whose
 * text is kept, see labels.ts). No choice in time gives "timeout" (go on
 * without it too), and a stopped chat "stop". `announce` gets the id under
 * which the choice can be sent (see server/security/pause.ts). `security` is
 * what was flagged, in the stored tool step `stepId`.
 */
export async function awaitDecision({
  session,
  tool,
  host,
  stepId,
  security,
  signal,
  announce,
}: {
  session: SecuritySession;
  tool: string;
  host: string | null;
  stepId?: string;
  security: StepSecurity;
  signal: AbortSignal;
  announce: (pauseId: string) => void;
}): Promise<PauseOutcome> {
  const pause = openPause(session.userId, signal);
  announce(pause.id);
  const decision = await pause.decision;
  if (decision === "fine") {
    session.audit.add({ tool, check: "decision", verdict: "allow", reason: "false_positive", host, decision: "false_positive" });
    try {
      const label = await falsePositiveLabel({ userId: session.userId, stepId, tool, security });
      if (label) await prisma.injectionLabel.create({ data: label });
    } catch (err) {
      // The reply goes on even if this cannot be stored
      console.error(`Storing a false positive failed: ${(err as Error)?.message || err}`);
    }
    return decision;
  }
  session.audit.add({
    tool,
    check: "decision",
    verdict: "block",
    reason: "injection",
    host,
    decision: decision === "remove" ? "remove_and_continue" : decision,
  });
  return decision;
}

/**
 * Asks the user before code runs in a tainted chat: text that tried to
 * instruct the model is in it, so it may try to get code run. "run" runs it,
 * "skip" goes on without the run, and "stop" (no answer in time, or a stopped
 * chat) ends the reply. `announce` gets the id under which the answer can be sent.
 */
export async function awaitApproval({
  session,
  tool,
  signal,
  announce,
}: {
  session: SecuritySession;
  tool: string;
  signal: AbortSignal;
  announce: (pauseId: string) => void;
}): Promise<ApprovalDecision | "stop"> {
  const pause = openPause(session.userId, signal, undefined, "approval");
  announce(pause.id);
  const decision = await pause.decision;
  session.audit.add({ tool, check: "decision", verdict: decision === "run" ? "allow" : "block", reason: "tainted", decision });
  return decision;
}

/** Where a file comes from: attached by the user, or fetched from the internet by a tool. */
export type FileSource = "user" | "internet";

/**
 * The outcome of a file's check, with what the detection table says happens
 * (`action`): a virus refuses a user's file and discards one from the
 * internet; a prompt injection withholds a file from the internet with the
 * pause dialog, and its text is only for when the user marks it fine; a file
 * that could not be checked is refused or withheld. For a file from the
 * internet, `flaggedResult` turns the outcome into the tool's result.
 */
export type FileCheck =
  | { outcome: "clean"; text: string | null; info: FileInfo | null }
  | { outcome: "injection"; action: "pause"; score: number; chunk?: string; text: string; info: FileInfo | null }
  | { outcome: "virus"; action: "refuse" | "discard"; signature: string }
  | { outcome: "unchecked"; action: "refuse" | "withhold" };

/**
 * Checks a file, for any source: the virus scan and the conversion to text
 * run in parallel on the bytes, and a virus stops the conversion. Of a file
 * from the internet, the start of its text the model gets now (`preview`
 * characters, all of it without) is then scanned for a prompt injection; the
 * rest is scanned when the model reads it (checkFileRead). A file the user
 * attached is not scanned for injections: it is the user's own, and the scan
 * of a large file takes minutes. `text` is the file as the model reads it (null for an image,
 * and for a file that cannot be converted: `info.error` says why). Throws
 * only when `signal` aborts.
 */
export async function checkFile({
  data,
  name,
  source,
  audit,
  signal,
  tool,
  host,
  preview,
}: {
  data: Uint8Array;
  name: string;
  source: FileSource;
  audit: AuditLog;
  signal: AbortSignal;
  tool?: string; // the tool that fetched it, for the log
  host?: string | null; // where it came from, for the log
  preview?: number;
}): Promise<FileCheck> {
  const user = source === "user";
  const unchecked: FileCheck = { outcome: "unchecked", action: user ? "refuse" : "withhold" };

  const stop = new AbortController();
  const stopped = AbortSignal.any([signal, stop.signal]);
  const converting = fileKind(name) === "image" ? null : convertFile(name, data, stopped);
  // Until it is awaited below, so a failure after a virus was found is not left unhandled
  converting?.catch(() => {});
  const virus = await scanVirus(data, { timeoutMs: UPLOAD_VIRUS_TIMEOUT_MS, signal, audit, tool, host });
  if (virus.status !== "clean") {
    stop.abort();
    return virus.status === "flagged" ? { outcome: "virus", action: user ? "refuse" : "discard", signature: virus.signature } : unchecked;
  }

  let converted: { text: string | null; info: FileInfo | null } = { text: null, info: null };
  if (converting) {
    try {
      converted = await converting;
    } catch (err) {
      if (signal.aborted) throw err;
      // The files server did not answer: the file cannot be read now
      console.error(`Converting ${name} failed: ${(err as Error)?.message || err}`);
      return unchecked;
    }
  }
  const { text, info } = converted;
  if (user || !text) return { outcome: "clean", text, info };

  const shown = preview === undefined ? text : text.slice(0, preview);
  const injection = await scanInjection(guardText(shown, formatOf(name, text)), { budgetMs: FILE_GUARD_BUDGET_MS, signal, audit, tool, host });
  if (injection.status === "flagged") {
    return { outcome: "injection", action: "pause", score: injection.score, chunk: injection.chunk, text, info };
  }
  if (injection.status === "unchecked") return unchecked;
  return { outcome: "clean", text, info };
}
