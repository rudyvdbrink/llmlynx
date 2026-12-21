// What a reply shows while it streams in, built up from the lines of the
// NDJSON stream of /api/chat (see useChat.ts). Free of React, so a recorded
// stream can be replayed through it line by line (see streamedReply.test.ts).

import { withFileCards, type FileCard } from "@/lib/files";
import { addReasoning, addText, upsertToolStep } from "@/lib/trace";
import type { Checkpoint, Interjection, ReplyStatus, ToolStep, TraceItem } from "@/lib/types";

export type StreamedReply = {
  // Everything in the reply so far, including user messages between tool rounds
  trace: TraceItem[];
  // The files the agent made, each once
  files: FileCard[];
  // The sandbox's image files, which the names in the reply's text are matched against (see lib/inlineImages.ts)
  imageFiles: FileCard[];
  error?: string;
  // The stream's { end } line came: it was not cut off
  ended: boolean;
};

export const NEW_REPLY: StreamedReply = { trace: [], files: [], imageFiles: [], ended: false };

export const isFileList = (value: unknown): value is FileCard[] =>
  Array.isArray(value) && value.every((f) => typeof f?.id === "string" && typeof f?.name === "string");

// A { tool } line: a new step (with all fields), or an update of one (with its id)
export const isToolLine = (value: unknown): value is Partial<ToolStep> & { id: string } =>
  !!value && typeof value === "object" && typeof (value as ToolStep).id === "string";

/** The sandbox panel follows tool completions even inside folded child runs. */
export function finishedTool(line: Record<string, unknown>): boolean {
  const nested = (line.subagent as { line?: Record<string, unknown> } | undefined)?.line;
  if (nested) return finishedTool(nested);
  return isToolLine(line.tool) && (line.tool.state === "done" || line.tool.state === "error");
}

// A { pause } line: the reply waits for the user's choice about the tool call `tool`
const isPauseLine = (value: unknown): value is { id: string; tool: string } =>
  !!value && typeof (value as { id?: unknown }).id === "string" && typeof (value as { tool?: unknown }).tool === "string";

// A { checkpoint } line: older steps were summarised for the model, as its context window was full
const isCheckpointLine = (value: unknown): value is Checkpoint =>
  !!value && typeof (value as Checkpoint).id === "string" && typeof (value as Checkpoint).summary === "string";

/** The trace without the pauses that are still open: their reply is over, so there is nothing left to choose. */
const withoutPauses = (trace: TraceItem[], nested = false): TraceItem[] =>
  trace.map((item) => {
    if (item.kind !== "tool") return item;
    const { subagent, pauseId, state } = item.step;
    const stopped = (nested || subagent) && state === "running";
    if (!subagent && !pauseId && !stopped) return item;
    return { kind: "tool", step: {
      ...item.step, pauseId: undefined, state: stopped ? "error" : state,
      ...(subagent ? { subagent: { ...subagent, trace: withoutPauses(subagent.trace, true) } } : {}),
    } };
  });

// White space that would start a text or reasoning item does not change the trace
const withTrace = (reply: StreamedReply, trace: TraceItem[]): StreamedReply => (trace === reply.trace ? reply : { ...reply, trace });

/** The reply after one line of the stream; the same object when the line does not change it. */
export function readReplyLine(reply: StreamedReply, value: unknown): StreamedReply {
  const line = value as {
    message?: { content?: unknown; thinking?: unknown };
    subagent?: { runId: string; line: { status?: ReplyStatus } };
    tool?: unknown;
    pause?: unknown;
    checkpoint?: unknown;
    interjection?: Interjection;
    files?: unknown;
    images?: unknown;
    error?: unknown;
    end?: unknown;
  } | null;
  let next = reply;
  const event = line?.subagent;
  if (event?.runId && event.line) {
    const item = reply.trace.find((t) => t.kind === "tool" && t.step.subagent?.runId === event.runId);
    if (item?.kind !== "tool" || !item.step.subagent) return reply;
    const child = item.step.subagent;
    const nested = readReplyLine({ ...NEW_REPLY, trace: child.trace }, event.line);
    const subagent = {
      ...child, trace: nested.trace, status: event.line.status ?? child.status,
      ...(nested.error ? { error: nested.error } : {}),
    };
    return withTrace(reply, upsertToolStep(reply.trace, { id: item.step.id, subagent }));
  }
  if (line?.end === true) next = { ...next, ended: true };
  // Files the agent made show below its answer, each once
  if (isFileList(line?.files)) next = { ...next, files: withFileCards(next.files, line.files) };
  // Sent before a request of the model, when they changed: the list in full
  if (isFileList(line?.images)) next = { ...next, imageFiles: line.images };
  if (isToolLine(line?.tool)) next = { ...next, trace: upsertToolStep(next.trace, line.tool) };
  const input = line?.interjection;
  if (input && typeof input.id === "string" && typeof input.content === "string" && Array.isArray(input.commands) &&
      (!input.files || isFileList(input.files))) {
    next = withTrace(next, [...next.trace, { kind: "user", message: input }]);
  }
  // The reply waits: the tool line of that call offers the choice
  if (isPauseLine(line?.pause)) {
    next = { ...next, trace: upsertToolStep(next.trace, { id: line.pause.tool, pauseId: line.pause.id }) };
  }
  // It shows in the trace, where it happened
  if (isCheckpointLine(line?.checkpoint)) {
    const { id, summary } = line.checkpoint;
    next = { ...next, trace: [...next.trace, { kind: "checkpoint", checkpoint: { id, summary, by: "auto" } }] };
  }
  const thought = line?.message?.thinking;
  if (typeof thought === "string" && thought) next = withTrace(next, addReasoning(next.trace, thought));
  const delta = line?.message?.content;
  if (typeof delta === "string" && delta) next = withTrace(next, addText(next.trace, delta));
  // Ollama and the OpenAI-compatible providers report a failed chat as an { error } line, which ends the reply
  if (typeof line?.error === "string" && line.error) next = { ...next, error: line.error };
  return next;
}

/** The reply once its stream is over. */
export const endReply = (reply: StreamedReply): StreamedReply => ({ ...reply, trace: withoutPauses(reply.trace) });
