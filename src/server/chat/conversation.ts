import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { takeUploads, type UploadsToSend } from "@/server/files/uploads";
import type { ToolFile, ToolImage } from "@/server/tools/mcp";
import { uniqueName, type FileCard } from "@/lib/files";
import { imageRefs, resolveImage } from "@/lib/inlineImages";
import { parseSelection, toSelection } from "@/lib/selection";
import type { ApprovalDecision, PauseOutcome, StepSecurity } from "@/lib/types";
import type { ReadFact, RunRecord } from "@/server/tools/definitions";
import { conversationFiles, staleText, staleVersions, type ExpectedVersion, type StaleVersion } from "@/server/files/store";
import type { GivenSkill } from "@/server/skills";
import { NO_REDACTION, type Redactor } from "@/server/redact";
import { addConversationCost, conversationCost } from "./cost";
import { saveRequestSetup, type RequestSetupInput } from "./setup";
import type { CheckpointMeta, StepRun } from "./view";
import { toKeptEffort, type KeptEffort } from "@/lib/effort";

// Helper to make a short title from the first user message
export function makeTitleFrom(content: string, maxWords = 8, maxChars = 80) {
  const words = content.trim().split(/\s+/).slice(0, maxWords);
  let title = words.join(" ");
  if (title.length > maxChars) title = title.slice(0, maxChars - 1) + "…";
  return title || "New chat";
}

/**
 * Returns the id of the user's conversation `conversationId`, or creates a new
 * conversation when no id is given. Returns null if the id is not the user's.
 */
export async function resolveConversation(
  userId: string,
  conversationId: string | undefined,
  modelKey: string
): Promise<string | null> {
  if (conversationId) {
    const convo = await prisma.conversation.findFirst({
      where: { id: conversationId, userId },
      select: { id: true },
    });
    return convo?.id ?? null;
  }
  const convo = await prisma.conversation.create({
    data: { userId, model: modelKey },
    select: { id: true },
  });
  return convo.id;
}

/** The effort the user set for the conversation (see lib/effort.ts); null while its model uses its own default. */
export async function conversationEffort(userId: string, conversationId: string): Promise<KeptEffort | null> {
  const row = await prisma.conversation.findFirst({ where: { id: conversationId, userId }, select: { effort: true } });
  return toKeptEffort(row?.effort);
}

/** Keeps `effort` as the conversation's: for the messages that wait for it, and for the next time it is opened. */
export async function saveEffort(conversationId: string, effort: KeptEffort | null): Promise<void> {
  await prisma.conversation.update({ where: { id: conversationId }, data: { effort: effort === null ? Prisma.DbNull : effort } });
}

/** The effort the user last set (see lib/effort.ts): what a new chat starts with, where its model takes the same values. Null while none was set. */
export async function preferredEffort(userId: string): Promise<KeptEffort | null> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { effort: true } });
  return toKeptEffort(row?.effort);
}

/** Keeps `effort` as what the user's new chats start with; null forgets it. */
export async function savePreferredEffort(userId: string, effort: KeptEffort | null): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { effort: effort === null ? Prisma.DbNull : effort } });
}

// How many conversations to look back through for an agent that still exists
const LAST_USED_LOOKBACK = 20;

/**
 * What the user chatted with last, as a selection, or null if they have not
 * chatted yet. Renaming or pinning a conversation does not change its updatedAt,
 * so that always means sending a message. Agents they have since deleted are skipped.
 */
export async function getLastUsedSelection(userId: string): Promise<string | null> {
  const [recent, agents] = await Promise.all([
    prisma.conversation.findMany({
      where: { userId, model: { not: null }, messages: { some: {} } },
      orderBy: { updatedAt: "desc" },
      take: LAST_USED_LOOKBACK,
      select: { model: true },
    }),
    prisma.agent.findMany({ where: { userId }, select: { id: true } }),
  ]);
  for (const { model } of recent) {
    const { kind, value } = parseSelection(model);
    if (kind !== "agent" || agents.some((agent) => agent.id === value)) return toSelection(kind, value);
  }
  return null;
}

/** The position the next message of a conversation gets. */
export async function nextPosition(tx: Prisma.TransactionClient, conversationId: string): Promise<number> {
  const last = await tx.message.findFirst({
    where: { conversationId },
    orderBy: { position: "desc" },
    select: { position: true },
  });
  return last ? last.position + 1 : 0;
}

/** The file cards of a message's files, in order. */
export async function messageFiles(messageId: string): Promise<FileCard[]> {
  const rows = await prisma.messageAttachment.findMany({
    where: { messageId, parentId: null, name: { not: null } },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, mimeType: true, size: true },
  });
  return rows.map((r) => ({ id: r.id, name: r.name!, mimeType: r.mimeType, size: r.size ?? 0 }));
}

// Moving the files of a message can take longer than Prisma's 5 seconds, on a small server
const SAVE_TIMEOUT_MS = 60_000;

// How often the step of a reply that streams is stored as it is so far (see createAssistantReply)
const DRAFT_MS = 3_000;

/**
 * Stores a user message, with the files attached to it: the drafts `uploads`
 * names, which move into the message with their text, so nothing is
 * converted or checked again. Throws UploadRefused when one of
 * them may not be sent (see takeUploads). The first message of a conversation
 * also sets its title. A message with the `requestId` of the conversation's
 * last user message is a re-send of it (see send.ts): the message stays,
 * with its files (drafts sent again are dropped), and what the attempt before
 * stored of its reply goes, as this attempt writes the reply again. What the
 * user changed in the sandbox since stays (see server/files/userEdit.ts).
 */
export async function saveUserMessage(
  conversationId: string,
  content: string,
  modelKey: string,
  requestId: string | null = null,
  uploads: UploadsToSend | null = null
): Promise<{ messageId: string; position: number; resent: boolean }> {
  return prisma.$transaction(
    async (tx) => {
      if (requestId) {
        const last = await tx.message.findFirst({
          where: { conversationId, role: "user" },
          orderBy: { position: "desc" },
          select: { id: true, position: true, metadata: true },
        });
        if ((last?.metadata as { requestId?: unknown } | null)?.requestId === requestId) {
          const after = { conversationId, position: { gt: last!.position } };
          const system = await tx.message.findMany({ where: { ...after, role: "system" }, select: { id: true, metadata: true } });
          const edits = system.filter((m) => (m.metadata as { fileEdit?: unknown } | null)?.fileEdit).map((m) => m.id);
          await tx.message.deleteMany({ where: { ...after, id: { notIn: edits } } });
          if (uploads?.ids.length) await tx.upload.deleteMany({ where: { id: { in: uploads.ids }, userId: uploads.userId } });
          return { messageId: last!.id, position: last!.position, resent: true };
        }
      }
      const files = uploads?.ids.length ? await takeUploads(tx, uploads) : [];
      const position = await nextPosition(tx, conversationId);
      // Two files of one message with the same name, such as photos, get different names
      const names: string[] = [];
      for (const file of files) names.push(uniqueName(file.name, names));
      const now = Date.now();
      const message = await tx.message.create({
        data: {
          conversationId,
          position,
          role: "user",
          content,
          ...(requestId ? { metadata: { requestId } } : {}),
          ...(files.length
            ? {
                attachments: {
                  create: files.map((f, i) => ({
                    name: names[i],
                    mimeType: f.mimeType,
                    data: f.data,
                    size: f.data.length,
                    text: f.text,
                    ...(f.info ? { info: f.info } : {}),
                    // In the order they were attached
                    createdAt: new Date(now + i),
                  })),
                },
              }
            : {}),
        },
        select: { id: true },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: {
          updatedAt: new Date(),
          model: modelKey,
          ...(position === 0 ? { title: makeTitleFrom(content || names[0] || "") } : {}),
        },
      });
      return { messageId: message.id, position, resent: false };
    },
    { timeout: SAVE_TIMEOUT_MS, maxWait: SAVE_TIMEOUT_MS }
  );
}

/**
 * Stores the working memory that went to the model with the user message
 * `messageId` (see memory.ts), or with null that it got none. The message
 * keeps it: every later request sends the message as this one did.
 */
export async function saveMemory(messageId: string, memory: string | null): Promise<void> {
  const row = await prisma.message.findUnique({ where: { id: messageId }, select: { metadata: true } });
  if (!row) return;
  const { memory: _memory, memoryCleared: _cleared, ...rest } = (row.metadata as Record<string, unknown> | null) ?? {};
  const metadata = { ...rest, ...(memory ? { memory } : {}) };
  await prisma.message.update({
    where: { id: messageId },
    data: { metadata: Object.keys(metadata).length ? (metadata as Prisma.InputJsonObject) : Prisma.DbNull },
  });
}

/**
 * Stores the skills the user message `messageId` gave with their slash
 * commands, as they are now. The model gets their text with the message (see
 * view.ts), also when a skill changes later.
 */
export async function saveCommandSkills(messageId: string, skills: GivenSkill[]): Promise<void> {
  const row = await prisma.message.findUnique({ where: { id: messageId }, select: { metadata: true } });
  if (!row) return;
  const { skill: _skill, skills: _skills, ...rest } = (row.metadata as Record<string, unknown> | null) ?? {};
  if (!skills.length && _skill === undefined && _skills === undefined) return;
  const metadata = { ...rest, ...(skills.length ? { skills } : {}) };
  await prisma.message.update({
    where: { id: messageId },
    data: { metadata: Object.keys(metadata).length ? (metadata as Prisma.InputJsonObject) : Prisma.DbNull },
  });
}

/**
 * Stores a checkpoint as the conversation's next step: a system step whose
 * text is the summary the model gets in place of the steps up to `meta.upTo`
 * (see checkpoint.ts). It is not a message: the conversation keeps its date.
 */
export async function saveCheckpointStep(
  conversationId: string,
  summary: string,
  meta: CheckpointMeta
): Promise<{ id: string; position: number }> {
  return prisma.$transaction(async (tx) => {
    const position = await nextPosition(tx, conversationId);
    const row = await tx.message.create({
      data: { conversationId, position, role: "system", content: summary, metadata: { checkpoint: meta } as Prisma.InputJsonObject },
      select: { id: true },
    });
    return { id: row.id, position };
  });
}

/** Thrown in the transaction that stores a tool step whose files changed since the tool read them. */
class StaleFiles extends Error {
  constructor(readonly stale: StaleVersion[]) {
    super("The files changed since the tool read them.");
  }
}

/**
 * The ids of the image files that `text` shows (see lib/inlineImages.ts), as
 * the sandbox has them now: stored with the step, so that the reply keeps
 * showing these versions after the files change.
 */
async function shownImageIds(conversationId: string, text: string): Promise<string[]> {
  const refs = imageRefs(text);
  if (!refs.length) return [];
  const files = await conversationFiles(conversationId).catch(() => []);
  const ids = refs.flatMap((ref) => resolveImage(ref.src, files)?.id ?? []);
  return [...new Set(ids)];
}

/** A tool call as stored in Message.toolCalls. */
export type StoredToolCall = { id: string; name: string; arguments: Record<string, unknown> };

export type ToolResultStep = {
  call: StoredToolCall;
  content: string; // what the model gets back
  label: string; // what the chat view shows
  error: boolean;
  images: ToolImage[]; // what the model sees, such as a screenshot
  files: ToolFile[]; // files the tool made or changed: new versions in the chat's sandbox
  deletions?: string[]; // the paths of the files the tool deleted from the sandbox
  repository?: { path: string; git: string }; // a git repository's new .git folder (a gzipped tar, base64)
  shared?: FileCard[]; // files of the sandbox the tool gives the user (share_file)
  approval?: { decision: ApprovalDecision }; // what the user chose before code ran in a tainted chat
  security?: StepSecurity; // what the security checks found in the result, which the model then did not get, unless the user marked it fine
  expect?: ExpectedVersion[]; // the versions its files must still have: else the step is stored as an error, without them
  changeset?: string; // the id of the files an edit_files call changed together
  failedLabel?: (note: string) => string; // the label of the step when its changes could not be stored
  // What the model gets of the text that is stored (`content`, or the error in its place): with the
  // notes of the tool loop. The step stores that, so a later request can send it again as it was
  sent?: (text: string, error: boolean) => string;
  hash?: string; // of the result's own text, to tell a second copy of it (see reduce.ts)
  sameAs?: string; // the step whose identical result this one refers to
  read?: ReadFact; // read_file: what it showed of which file
  run?: RunRecord; // the run of code or the install behind it: the step keeps its id and how it ended
  replaces?: boolean; // it takes the place of the call's stored result, which was withheld until the user marked it fine
};

/**
 * What saveToolResult stored: the ids of the images, and the cards of the
 * files (deletions left out). `failure` is what the model gets instead of the
 * tool's own text when the step's changes could not be stored, such as files
 * that changed after the tool read them; `note` says why, after the label.
 */
export type SavedToolResult = {
  id?: string; // the stored step; none when it was not stored
  position?: number; // its place in the conversation
  content: string; // what the model gets as the result, as it was stored
  imageIds: string[];
  files: FileCard[];
  failure?: { text: string; note: string };
};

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

  // The stored tool steps of this reply by their call's id, with what they keep for the chat view and
  // the paths of the files stored with them, deleted ones included
  const toolSteps = new Map<string, { id: string; metadata: Prisma.InputJsonObject; paths: Set<string> }>();

  // The steps being stored: persist() waits for them, so nothing of the reply is stored after it, as
  // a reply that is stopped must be stored whole before the conversation's next message gets its place
  const storing = new Set<Promise<unknown>>();
  function whileStoring<T>(save: Promise<T>): Promise<T> {
    storing.add(save);
    save.finally(() => storing.delete(save)).catch(() => {});
    return save;
  }

  /**
   * Stores one step of the reply as the conversation's next message, or in
   * place of the stored step `replaces`, whose attachments it keeps. Does
   * `also` in the same transaction. Returns its id and its attachments, in order.
   */
  async function saveStep(
    data: Omit<Prisma.MessageUncheckedCreateInput, "id" | "conversationId" | "position">,
    also?: (tx: Prisma.TransactionClient) => Promise<unknown>,
    before?: (tx: Prisma.TransactionClient) => Promise<void>,
    replaces?: string
  ) {
    // A clone can store thousands of files at once
    return whileStoring(prisma.$transaction(async (tx) => {
      // A check that throws stores nothing
      await before?.(tx);
      const select = {
        id: true,
        position: true,
        attachments: {
          select: { id: true, name: true, mimeType: true, size: true, deleted: true },
          orderBy: { createdAt: "asc" },
        },
      } satisfies Prisma.MessageSelect;
      const message = replaces
        ? await tx.message.update({ where: { id: replaces }, data, select })
        : await tx.message.create({ data: { ...data, conversationId, position: await nextPosition(tx, conversationId) }, select });
      await tx.conversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date(), model: modelKey },
      });
      await also?.(tx);
      return message;
    }, { timeout: SAVE_TIMEOUT_MS, maxWait: SAVE_TIMEOUT_MS }));
  }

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
        ...(toolCalls ? { toolCalls: redactor.deep(toolCalls) as Prisma.InputJsonValue } : {}),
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
        return await whileStoring(saveCheckpointStep(conversationId, clean(summary), meta));
      } catch (err) {
        console.error(`Storing a checkpoint failed: ${(err as Error)?.message || err}`);
        return null;
      }
    },
    async saveToolResult({
      call,
      content,
      label,
      error,
      images,
      files,
      deletions,
      repository,
      shared,
      approval,
      security,
      expect,
      changeset,
      failedLabel,
      sent,
      hash,
      sameAs,
      read,
      run,
      replaces,
    }) {
      const earlier = replaces ? toolSteps.get(call.id) : undefined;
      // What the call did to the sandbox was stored with the result that was withheld
      if (earlier?.paths.size) {
        files = files.filter((f) => !earlier.paths.has(f.name));
        deletions = deletions?.filter((name) => !earlier.paths.has(name));
        expect = undefined;
      }
      // What the model gets is what is stored
      const text = clean(sent ? sent(content, error) : content);
      label = clean(label);
      const ran: StepRun | null = run?.id ? { id: run.id, kind: run.kind, status: run.status } : null;
      const none: SavedToolResult = { imageIds: [], files: [], content: text };
      if (saved) return none;
      const attachments: Prisma.MessageAttachmentCreateWithoutMessageInput[] = [
        ...images.map((i) => ({ mimeType: i.mimeType, data: Buffer.from(i.data, "base64") })),
        ...files.map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          data: Buffer.from(f.data, "base64"),
          ...(f.origin ? { origin: f.origin } : {}),
          ...(f.text !== undefined ? { text: f.text } : {}),
          ...(f.info ? { info: f.info as Prisma.InputJsonObject } : {}),
          ...(f.restoredFrom ? { restoredFrom: f.restoredFrom } : {}),
          ...(f.scans ? { scans: f.scans } : {}),
        })),
        // A deletion holds no data: it marks where the file's history ends
        ...(deletions ?? []).map((name) => ({
          name,
          mimeType: "application/octet-stream",
          data: Buffer.alloc(0),
          deleted: true,
          origin: "code",
        })),
      ].map((a) => ({ ...a, size: (a.data as Buffer).length }));
      const metadata: Prisma.InputJsonObject = {
        label,
        error,
        ...(security ? { security } : {}),
        ...(shared?.length ? { shared: shared.map((f) => f.id) } : {}),
        ...(approval ? { approval } : {}),
        ...(changeset ? { changeset } : {}),
        ...(hash ? { hash } : {}),
        ...(sameAs ? { sameAs } : {}),
        ...(read ? { read } : {}),
        ...(ran ? { run: ran } : {}),
      };
      // The files must still be as the tool read them: checked in the transaction that stores the new versions
      const checkVersions = expect?.length
        ? async (tx: Prisma.TransactionClient) => {
            const stale = await staleVersions(tx, conversationId, expect);
            if (stale.length) throw new StaleFiles(stale);
          }
        : undefined;
      try {
        // A repository's .git folder changes together with its files
        const saveRepository = repository
          ? (tx: Prisma.TransactionClient) => {
              const git = Buffer.from(repository.git, "base64");
              return tx.sandboxRepo.upsert({
                where: { conversationId_path: { conversationId, path: repository.path } },
                create: { conversationId, path: repository.path, git, size: git.length },
                update: { git, size: git.length },
              });
            }
          : undefined;
        const { id, position, attachments: stored } = await saveStep(
          {
            role: "tool",
            content: text,
            toolCallId: call.id,
            toolName: call.name,
            metadata,
            attachments: attachments.length ? { create: attachments } : undefined,
          },
          saveRepository,
          checkVersions,
          earlier?.id
        );
        toolSteps.set(call.id, { id, metadata, paths: new Set(stored.flatMap((a) => a.name ?? [])) });
        return {
          id,
          position,
          content: text,
          imageIds: stored.filter((a) => a.name === null).map((a) => a.id),
          files: stored
            .filter((a) => a.name !== null && !a.deleted)
            .map((a) => ({ id: a.id, name: a.name!, mimeType: a.mimeType, size: a.size ?? 0 })),
        };
      } catch (err) {
        const changes = files.length > 0 || !!deletions?.length || !!repository;
        if (!(err instanceof StaleFiles)) console.error(`Storing the result of ${call.name} failed: ${(err as Error)?.message || err}`);
        if (!changes) return none;
        // The model must not take changes that were not stored for done
        const failure =
          err instanceof StaleFiles
            ? { text: staleText(err.stale), note: "files changed meanwhile" }
            : { text: "Error: the result could not be stored, so the sandbox did not change. Try again.", note: "not stored" };
        // The step is stored as the error it became, without its files
        failure.text = clean(sent ? sent(failure.text, true) : failure.text);
        let stored: { id?: string; position?: number } = {};
        try {
          const { hash: _hash, sameAs: _sameAs, read: _read, ...kept } = metadata;
          const errorMeta: Prisma.InputJsonObject = { ...kept, label: clean(failedLabel?.(failure.note) ?? label), error: true };
          const { id, position, attachments: files } = await saveStep(
            { role: "tool", content: failure.text, toolCallId: call.id, toolName: call.name, metadata: errorMeta },
            undefined,
            undefined,
            earlier?.id
          );
          toolSteps.set(call.id, { id, metadata: errorMeta, paths: new Set(files.flatMap((a) => a.name ?? [])) });
          stored = { id, position };
        } catch {
          // As with persist(): the reply goes on even if a step cannot be stored.
        }
        return { ...none, ...stored, content: failure.text, failure };
      }
    },
    async saveSandboxRun(callId, run, replaces = false) {
      try {
        const stored = replaces
          ? await prisma.sandboxRun.findFirst({
              where: { conversationId, toolCallId: callId, status: "withheld" },
              orderBy: { createdAt: "desc" },
              select: { id: true },
            })
          : null;
        if (stored) {
          await prisma.sandboxRun.update({ where: { id: stored.id }, data: { status: run.status } });
          return;
        }
        await prisma.sandboxRun.create({
          data: {
            conversationId,
            toolCallId: callId,
            kind: run.kind,
            language: run.language,
            code: run.code,
            output: run.output,
            status: run.status,
            durationMs: run.durationMs,
            ...(run.id ? { id: run.id } : {}),
            ...(run.printedBytes !== undefined ? { printedBytes: run.printedBytes } : {}),
            ...(run.files ? { files: run.files } : {}),
          },
        });
      } catch (err) {
        console.error(`Storing a run failed: ${(err as Error)?.message || err}`);
      }
    },
    readCost: () => conversationCost(conversationId),
    // Also after the reply was stored: what was asked for was paid
    saveCost: (usd) => addConversationCost(conversationId, usd),
    async saveToolDecision(callId, decision) {
      const step = toolSteps.get(callId);
      const security = step?.metadata.security;
      if (!step || !security) return;
      try {
        // Also after the reply was stopped: the choice then was "stop"
        await prisma.message.update({
          where: { id: step.id },
          data: { metadata: { ...step.metadata, security: { ...(security as Prisma.InputJsonObject), decision } } },
        });
      } catch {
        // As with persist(): the reply goes on even if this cannot be stored.
      }
    },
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
