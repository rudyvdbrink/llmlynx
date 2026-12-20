import { NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { undoCheckpoint } from "@/server/chat/context/checkpoint";
import { isRunning } from "@/server/chat/runtime/jobs";
import { startCompaction } from "@/server/chat/runtime/send";
import { jsonError, optionalString, readJsonObject } from "@/server/http";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

// Most characters of what the user asks to keep
const MAX_KEEP = 1_000;

const RUNNING = "A reply is running. Compact the conversation when it is done.";

async function ownConversation(id: string) {
  const user = await getCurrentUser().catch(() => null);
  if (!user) return { error: jsonError("Unauthorized", 401) };
  const conversation = await prisma.conversation.findFirst({ where: { id, userId: user.id }, select: { id: true } });
  return conversation ? { user } : { error: jsonError("Not found", 404) };
}

// POST /api/conversations/:id/compact -> { job }
// body: { keep?: string, model?: string, agentId?: string }
// What the user's /compact does: the model of the chat (`model` or `agentId`,
// as for POST /api/chat) writes a summary of the whole conversation so far,
// which it gets from then on in place of the steps before it (see
// server/chat/context/checkpoint.ts). `keep` is what the user asked to keep. The
// steps stay stored, and the chat view keeps showing them. It runs as a job
// (see server/chat/runtime/jobs.ts), which the chat follows over /api/live: its
// output ends with { compacted: Checkpoint, context } or { error }.
// Refused while a reply runs.
export async function POST(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const own = await ownConversation(id);
  if ("error" in own) return own.error;

  const body = await readJsonObject(req);
  const keep = (optionalString(body.keep) ?? "").trim().slice(0, MAX_KEEP);
  const started = await startCompaction({ userId: own.user.id, conversationId: id, keep, model: body.model, agentId: body.agentId });
  if ("error" in started) return jsonError(started.error, started.status);
  return NextResponse.json(started);
}

// DELETE /api/conversations/:id/compact -> 204
// Takes the user's compaction back: the model gets the steps it covered
// again. Only while nothing was said since: after that it stays.
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const own = await ownConversation(id);
  if ("error" in own) return own.error;
  if (isRunning(id)) return jsonError(RUNNING, 409);
  if (!(await undoCheckpoint(id))) return jsonError("This can no longer be taken back.", 409);
  return new NextResponse(null, { status: 204 });
}
