// The messages a user sends to a conversation while a job of it runs (see
// jobs.ts) wait here, oldest first, and are sent when it ends (see send.ts).
// Their files stay drafts until then. One that cannot be sent when its turn
// comes, such as to an agent that was deleted, keeps why, and the ones after
// it wait with it, until the user takes it back.

import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { FileCard } from "@/lib/files";
import type { QueueItem } from "@/lib/types";
import { saveToolLimit } from "../persistence/controls";
import { emitUserEvent } from "./events";

type Row = Prisma.QueuedMessageGetPayload<object>;

/** The file cards stored with a queued message. */
function cardsOf(value: Prisma.JsonValue | null): FileCard[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v) => {
    const card = v as Partial<FileCard> | null;
    return card && typeof card.id === "string" && typeof card.name === "string"
      ? [{ id: card.id, name: card.name, mimeType: String(card.mimeType ?? ""), size: Number(card.size) || 0 }]
      : [];
  });
}

const itemOf = (row: Row): QueueItem => {
  const files = cardsOf(row.uploads);
  return {
    id: row.id,
    content: row.content,
    ...(files.length ? { files } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.requestId ? { requestId: row.requestId } : {}),
  };
};

/** A queued message as it is sent: its text, its files, and what it is sent to. */
export type Queued = {
  id: string;
  content: string;
  files: FileCard[];
  model: string;
  maxToolCalls: number | null;
  requestId: string | null;
  error: string | null;
};

const queuedOf = (row: Row): Queued => ({
  id: row.id,
  content: row.content,
  files: cardsOf(row.uploads),
  model: row.model,
  maxToolCalls: row.maxToolCalls,
  requestId: row.requestId,
  error: row.error,
});

const OLDEST_FIRST: Prisma.QueuedMessageOrderByWithRelationInput[] = [{ createdAt: "asc" }, { id: "asc" }];

/** The messages that wait for the conversation, oldest first. */
export async function queueOf(conversationId: string): Promise<QueueItem[]> {
  const rows = await prisma.queuedMessage.findMany({ where: { conversationId }, orderBy: OLDEST_FIRST });
  return rows.map(itemOf);
}

/** True when messages wait for the conversation. */
export async function hasQueue(conversationId: string): Promise<boolean> {
  return (await prisma.queuedMessage.count({ where: { conversationId } })) > 0;
}

/** The queued message of the send `requestId`, if it still waits. */
export async function findQueued(conversationId: string, requestId: string): Promise<QueueItem | null> {
  const row = await prisma.queuedMessage.findFirst({ where: { conversationId, requestId } });
  return row ? itemOf(row) : null;
}

/** Adds a message to the end of the conversation's queue. */
export async function addToQueue(data: {
  conversationId: string;
  userId: string;
  content: string;
  model: string;
  maxToolCalls?: number | null;
  files: FileCard[];
  requestId: string | null;
}, keepMaxToolCalls?: number): Promise<QueueItem> {
  const { files, maxToolCalls, ...message } = data;
  const queued = {
    ...message,
    maxToolCalls: maxToolCalls ?? null,
    ...(files.length ? { uploads: files as unknown as Prisma.InputJsonValue } : {}),
  };
  if (keepMaxToolCalls === undefined) return itemOf(await prisma.queuedMessage.create({ data: queued }));
  return prisma.$transaction(async (tx) => {
    const row = await tx.queuedMessage.create({ data: queued });
    await saveToolLimit(tx, data.conversationId, keepMaxToolCalls);
    return itemOf(row);
  });
}

/** The message whose turn it is, if any. */
export async function nextQueued(conversationId: string): Promise<Queued | null> {
  const row = await prisma.queuedMessage.findFirst({ where: { conversationId }, orderBy: OLDEST_FIRST });
  return row ? queuedOf(row) : null;
}

/** Takes the queued message `id` out of the queue and returns it; null when it no longer waits. */
export async function takeQueued(conversationId: string, id: string): Promise<Queued | null> {
  const row = await prisma.queuedMessage.findFirst({ where: { id, conversationId } });
  if (!row) return null;
  const { count } = await prisma.queuedMessage.deleteMany({ where: { id } });
  return count ? queuedOf(row) : null;
}

/** Takes all the conversation's queued messages out of the queue and returns them, oldest first. */
export async function takeQueue(conversationId: string): Promise<Queued[]> {
  const rows = await prisma.queuedMessage.findMany({ where: { conversationId }, orderBy: OLDEST_FIRST });
  if (rows.length) await prisma.queuedMessage.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  return rows.map(queuedOf);
}

/** Puts a message whose turn came back at the front of the queue, with why it was not sent. */
export async function holdQueued(conversationId: string, userId: string, queued: Queued, error: string, createdAt: Date) {
  await prisma.queuedMessage.upsert({
    where: { id: queued.id },
    create: {
      id: queued.id,
      conversationId,
      userId,
      content: queued.content,
      model: queued.model,
      maxToolCalls: queued.maxToolCalls,
      ...(queued.files.length ? { uploads: queued.files as unknown as Prisma.InputJsonValue } : {}),
      requestId: queued.requestId,
      error,
      createdAt,
    },
    update: { error },
  });
}

/** The user's conversations where messages wait, the longest waiting first. */
export async function queuedConversations(userId?: string): Promise<{ userId: string; conversationId: string }[]> {
  const rows = await prisma.queuedMessage.findMany({
    where: userId ? { userId } : {},
    orderBy: OLDEST_FIRST,
    select: { userId: true, conversationId: true },
  });
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.conversationId) && !!seen.add(r.conversationId));
}

/** The ids of the drafts that queued messages hold, which must stay until they are sent. */
export async function queuedUploadIds(where: Prisma.QueuedMessageWhereInput = {}): Promise<string[]> {
  const rows = await prisma.queuedMessage.findMany({ where: { ...where, uploads: { not: Prisma.AnyNull } }, select: { uploads: true } });
  return rows.flatMap((r) => cardsOf(r.uploads).map((f) => f.id));
}

/** Tells the user's open chats what waits for the conversation now. */
export async function announceQueue(userId: string, conversationId: string) {
  emitUserEvent(userId, { queue: { conversationId, items: await queueOf(conversationId) } });
}
