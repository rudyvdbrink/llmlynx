import { NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { stopConversation } from "@/server/chat/runtime/send";
import { jsonError } from "@/server/http";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

// POST /api/conversations/:id/stop -> { returned: [{ content, files }] }
// The stop button: stops the reply (or compaction) that runs for the
// conversation, whichever device started it, once what it wrote is stored.
// The messages that waited for it come back, oldest first, for the composer
// that stopped it; their files are still drafts.
export async function POST(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser().catch(() => null);
  if (!user) return jsonError("Unauthorized", 401);
  const conversation = await prisma.conversation.findFirst({ where: { id, userId: user.id }, select: { id: true } });
  if (!conversation) return jsonError("Not found", 404);

  const returned = await stopConversation(user.id, id);
  return NextResponse.json({ returned });
}
