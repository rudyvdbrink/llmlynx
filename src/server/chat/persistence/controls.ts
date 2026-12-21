import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { toKeptEffort, type KeptEffort } from "@/lib/effort";

/** The conversation's overrides for its model's effort and agent's tool call limit. */
export async function conversationControls(userId: string, conversationId: string) {
  const row = await prisma.conversation.findFirst({
    where: { id: conversationId, userId },
    select: { effort: true, maxToolCalls: true },
  });
  return { effort: toKeptEffort(row?.effort), maxToolCalls: row?.maxToolCalls ?? null };
}

/** Keeps the conversation's effort for queued messages and for the next time it is opened. */
export async function saveEffort(conversationId: string, effort: KeptEffort | null): Promise<void> {
  await prisma.conversation.update({ where: { id: conversationId }, data: { effort: effort === null ? Prisma.DbNull : effort } });
}

/** Keeps the limit without moving the conversation in the sidebar. */
export async function saveToolLimit(tx: Prisma.TransactionClient, conversationId: string, maxToolCalls: number) {
  const { updatedAt } = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: { updatedAt: true } });
  await tx.conversation.update({ where: { id: conversationId }, data: { maxToolCalls, updatedAt } });
}

/** The user's last effort setting, used in new chats where the model takes the same values. */
export async function preferredEffort(userId: string): Promise<KeptEffort | null> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { effort: true } });
  return toKeptEffort(row?.effort);
}

/** Keeps `effort` as what the user's new chats start with; null forgets it. */
export async function savePreferredEffort(userId: string, effort: KeptEffort | null): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { effort: effort === null ? Prisma.DbNull : effort } });
}
