import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { takeUploads, type UploadsToSend } from "@/server/files/uploads";
import { uniqueName, type FileCard } from "@/lib/files";
import { parseSelection, toSelection } from "@/lib/selection";
import type { GivenSkill } from "@/server/skills";
import type { CheckpointMeta } from "../context/view";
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
export const SAVE_TIMEOUT_MS = 60_000;

/**
 * Stores a user message, with the files attached to it: the drafts `uploads`
 * names, which move into the message with their text, so nothing is
 * converted or checked again. Throws UploadRefused when one of
 * them may not be sent (see takeUploads). The first message of a conversation
 * also sets its title. A message with the `requestId` of the conversation's
 * last user message is a re-send of it (see ../runtime/send.ts): the message stays,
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
 * `messageId` (see ../context/memory.ts), or with null that it got none. The message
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
 * (see ../context/checkpoint.ts). It is not a message: the conversation keeps its date.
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
