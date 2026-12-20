import { NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { takeBack } from "@/server/chat/runtime/send";
import { jsonError } from "@/server/http";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string; itemId: string }> };

// DELETE /api/conversations/:id/queue/:itemId -> { content, files }
// "Cancel send" on a message that waits for the conversation's reply (see
// server/chat/runtime/queue.ts): it is taken out of the queue and comes back, for the
// composer, with its files, which are still drafts. 404 when it no longer
// waits, such as when its turn came.
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id, itemId } = await ctx.params;
  const user = await getCurrentUser().catch(() => null);
  if (!user) return jsonError("Unauthorized", 401);
  const conversation = await prisma.conversation.findFirst({ where: { id, userId: user.id }, select: { id: true } });
  if (!conversation) return jsonError("Not found", 404);

  const taken = await takeBack(user.id, id, itemId);
  if (!taken) return jsonError("Not found", 404);
  return NextResponse.json(taken);
}
