import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { imageRefs, resolveImage } from "@/lib/inlineImages";
import type { PauseOutcome } from "@/lib/types";
import type { RunRecord } from "@/server/tools/definitions";
import { currentFiles } from "@/server/files/store";
import { NO_REDACTION, type Redactor } from "@/server/redact";
import { addConversationCost, conversationCost } from "./cost";
import { saveRequestSetup, type RequestSetupInput } from "./setup";
import type { CheckpointMeta } from "../context/view";
import { saveCheckpointStep } from "./conversation";
import { createStepWriter } from "./steps";
import { createToolStore, type StoredToolCall, type ToolResultStep, type SavedToolResult } from "./toolResults";

// How often the step of a reply that streams is stored as it is so far (see createAssistantReply)
const DRAFT_MS = 3_000;

/**
 * The ids of the image files that `text` shows (see lib/inlineImages.ts), as
 * the sandbox has them now: stored with the step, so that the reply keeps
 * showing these versions after the files change.
 */
async function shownImageIds(conversationId: string, text: string): Promise<string[]> {
  const refs = imageRefs(text);
  if (!refs.length) return [];
  const files = await currentFiles(conversationId).catch(() => []);
  const ids = refs.flatMap((ref) => resolveImage(ref.src, files)?.id ?? []);
  return [...new Set(ids)];
}

/** What a request to the model took, and the context window it ran in, as stored with the step it gave. */
export type StepUsage = { input: number; output: number; window: number };

export type AssistantReply = {
  append(text: string): void;
  appendReasoning(text: string): void;
  /** What the request took that gave the step being collected: stored with it. */
  noteUsage(usage: StepUsage): void;
  /** Stores what streamed so far as a step that calls `calls`; the next text starts a new step. Returns the stored step. */
  saveToolCalls(calls: StoredToolCall[]): Promise<{ id: string; position: number } | null>;
  /** Stores a checkpoint made while the reply runs (see saveCheckpointStep). Null once the reply is stored. */
  saveCheckpoint(summary: string, meta: CheckpointMeta): Promise<{ id: string; position: number } | null>;
  /** Stores a tool's result as a tool step, with its images and files. */
  saveToolResult(step: ToolResultStep): Promise<SavedToolResult>;
  /** Adds what the user chose about a flagged result to the stored step of the call `callId`. */
  saveToolDecision(callId: string, decision: PauseOutcome): Promise<void>;
  /**
   * Stores a run of code or an install of packages of the call `callId`, for the
   * sandbox panel. With `replaces`, the run is stored already, as withheld: only
   * how it ended changes.
   */
  saveSandboxRun(callId: string, run: RunRecord, replaces?: boolean): Promise<void>;
  /** What the conversation cost so far, in US dollars; null when nothing it asked for cost anything. */
  readCost(): Promise<number | null>;
  /** Adds what a request of the reply cost, in US dollars, to what the conversation cost. */
  saveCost(usd: number): Promise<void>;
  /** Stores the final step. Safe to call more than once; only the first call writes. */
  persist(): Promise<void>;
};

/**
 * Collects a reply as it streams in, to store it as assistant messages: one
 * per step when the model calls tools (an assistant step with the calls, a
 * tool step per result, then the answer), otherwise one. Each step is stored
 * as soon as it is complete, so a reply that is stopped keeps its finished steps.
 * `modelKey` is the selection the user chats with, which the conversation keeps;
 * `model` is the "<provider>:<model>" that writes the reply (for an agent, its
 * base model), and `setup` is what that model is given besides the conversation.
 * With `showsImages`, as for an agent with tools that work on files, each step
 * keeps the versions of the image files its text shows (see shownImageIds).
 * With `drafts`, the step being collected is also stored every few seconds
 * while it streams, so that a reply cut off by a restart of the server keeps
 * what it wrote (see writeDraft). Everything is stored without the user's
 * secrets (`redactor`, see server/redact.ts).
 */
export function createAssistantReply({
  conversationId,
  userId,
  modelKey,
  model,
  setup,
  showsImages = false,
  drafts = false,
  draftMs = DRAFT_MS,
  redactor = NO_REDACTION,
  subagentRunId,
}: {
  conversationId: string;
  userId: string;
  modelKey: string;
  model: string;
  setup: RequestSetupInput;
  showsImages?: boolean;
  drafts?: boolean;
  draftMs?: number;
  redactor?: Redactor;
  subagentRunId?: string;
}): AssistantReply {
  const clean = redactor.text;
  let text = "";
  let reasoning = "";
  let saved = false;
  // The step being collected, as stored so far (see writeDraft), and what it had then
  let draft: { id: string; position: number } | null = null;
  let drafted = { text: "", reasoning: "" };
  // The draft that is being written; a step that is stored waits for it, and is not drafted meanwhile
  let drafting: Promise<void> = Promise.resolve();
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  let finishing = false;
  // Every step of the reply shares one setup
  let setupId: string | null = null;
  // What the request took that gave the step being collected
  let usage: StepUsage | null = null;

  // The steps being stored: persist() waits for them, so nothing of the reply is stored after it, as
  // a reply that is stopped must be stored whole before the conversation's next message gets its place
  const storing = new Set<Promise<unknown>>();
  function whileStoring<T>(save: Promise<T>): Promise<T> {
    storing.add(save);
    save.finally(() => storing.delete(save)).catch(() => {});
    return save;
  }

  const saveStep = createStepWriter(conversationId, modelKey, whileStoring, subagentRunId);

  /**
   * Stores the step being collected as it is so far: a new step the first
   * time, then the same one again. The step, once complete, takes its place
   * (see assistantStep). A draft that could not be stored is tried again later.
   */
  async function writeDraft() {
    if (saved || finishing || (!text.trim() && !reasoning.trim())) return;
    if (text === drafted.text && reasoning === drafted.reasoning) return;
    const now = { text, reasoning };
    const stored = { content: clean(now.text), reasoning: clean(now.reasoning) || null };
    if (draft) {
      await prisma.message.update({ where: { id: draft.id }, data: stored });
    } else {
      setupId ??= await prisma.$transaction((tx) => saveRequestSetup(tx, userId, setup));
      if (saved || finishing) return;
      const step = await saveStep({ role: "assistant", ...stored, model, setupId });
      draft = { id: step.id, position: step.position };
    }
    drafted = now;
  }

  /** Drafts the step being collected in a few seconds, unless that is already planned. */
  function planDraft() {
    if (!drafts || draftTimer || saved || finishing) return;
    draftTimer = setTimeout(() => {
      draftTimer = null;
      drafting = whileStoring(drafting.then(writeDraft)).catch((err) => {
        console.error(`Storing a draft of a reply failed: ${(err as Error)?.message || err}`);
      });
    }, draftMs);
    draftTimer.unref?.();
  }

  async function assistantStep(toolCalls?: StoredToolCall[]): Promise<{ id: string; position: number }> {
    finishing = true;
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    try {
      await drafting;
      setupId ??= await prisma.$transaction((tx) => saveRequestSetup(tx, userId, setup));
      const images = showsImages ? await shownImageIds(conversationId, text) : [];
      const metadata = { ...(usage ? { usage } : {}), ...(images.length ? { images } : {}) };
      const data = {
        content: clean(text),
        reasoning: clean(reasoning) || null,
        ...(Object.keys(metadata).length ? { metadata } : {}),
        ...(toolCalls ? { toolCalls: toolCalls.map(({ subagent, ...call }) => ({
          ...redactor.deep(call), ...(subagent ? { subagent } : {}),
        })) as Prisma.InputJsonValue } : {}),
      };
      let step: { id: string; position: number };
      if (draft) {
        const { id } = draft;
        // The draft becomes the step
        step = await whileStoring(
          prisma.$transaction(async (tx) => {
            const row = await tx.message.update({ where: { id }, data, select: { id: true, position: true } });
            await tx.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date(), model: modelKey } });
            return row;
          })
        );
      } else {
        step = await saveStep({ role: "assistant", model, setupId, ...data });
      }
      draft = null;
      drafted = { text: "", reasoning: "" };
      text = "";
      reasoning = "";
      usage = null;
      return { id: step.id, position: step.position };
    } finally {
      finishing = false;
    }
  }

  return {
    append(delta) {
      text += delta;
      if (delta) planDraft();
    },
    appendReasoning(delta) {
      reasoning += delta;
      if (delta) planDraft();
    },
    noteUsage(taken) {
      usage = taken;
    },
    async saveToolCalls(calls) {
      if (saved) return null;
      try {
        return await whileStoring(assistantStep(calls));
      } catch {
        // As with persist(): the reply goes on even if a step cannot be stored.
        return null;
      }
    },
    async saveCheckpoint(summary, meta) {
      if (saved) return null;
      try {
        return await whileStoring(saveCheckpointStep(conversationId, clean(summary), meta, subagentRunId));
      } catch (err) {
        console.error(`Storing a checkpoint failed: ${(err as Error)?.message || err}`);
        return null;
      }
    },
    ...createToolStore(conversationId, saveStep, clean, () => saved),
    readCost: () => conversationCost(conversationId),
    // Also after the reply was stored: what was asked for was paid
    saveCost: (usd) => addConversationCost(conversationId, usd),
    async persist() {
      if (saved) return;
      saved = true;
      // A step that failed to store can still store its error in its place
      while (storing.size) await Promise.allSettled([...storing]);
      try {
        // A reply stopped while the model was still thinking keeps its reasoning
        if (text.trim().length > 0 || reasoning.trim().length > 0) {
          await assistantStep();
        } else {
          await prisma.conversation.update({ where: { id: conversationId }, data: { model: modelKey } });
        }
      } catch {
        // The reply has already been streamed; a failed save must not break the response.
      }
    },
  };
}
