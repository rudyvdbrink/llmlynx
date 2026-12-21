import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { nextPosition, SAVE_TIMEOUT_MS } from "./conversation";

export type StepWriter = ReturnType<typeof createStepWriter>;

export function createStepWriter(conversationId: string, modelKey: string, whileStoring: <T>(save: Promise<T>) => Promise<T>, subagentRunId?: string) {
  /**
   * Stores one step of the reply as the conversation's next message, or in
   * place of the stored step `replaces`, whose attachments it keeps. Does
   * `also` in the same transaction. Returns its id and its attachments, in order.
   */
  return async function saveStep(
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
        : await tx.message.create({ data: { ...data, conversationId, subagentRunId, position: await nextPosition(tx, conversationId) }, select });
      await tx.conversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date(), model: modelKey },
      });
      await also?.(tx);
      return message;
    }, { timeout: SAVE_TIMEOUT_MS, maxWait: SAVE_TIMEOUT_MS }));
  };
}
