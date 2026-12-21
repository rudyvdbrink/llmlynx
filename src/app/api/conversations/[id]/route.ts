import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError, optionalString, readJsonObject } from "@/server/http";
import { deleteUnusedSetups } from "@/server/chat/persistence/setup";
import { contextFill, DISPLAY_MESSAGE_SELECT, sharedIds, shownImageIds, toDisplayMessages } from "@/server/chat/presentation/display";
import { emitUserEvent } from "@/server/chat/runtime/events";
import { forgetJobs, runningJob } from "@/server/chat/runtime/jobs";
import { queuedUploadIds, queueOf } from "@/server/chat/runtime/queue";
import { whileStopped } from "@/server/chat/runtime/send";
import { forgetPackages } from "@/server/sandbox/code";
import { endChatSession } from "@/server/tools/browserSessions";
import { userRedactor } from "@/server/userSecrets";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/conversations/:id -> get conversation with messages
// While a job runs for it (see server/chat/runtime/jobs.ts), `job` says which, and the
// messages end with the step before it: the chat gets the rest of it over
// /api/live. `queue` holds the messages that wait for it. The user's secrets
// are taken out of all text (see server/redact.ts), also what was said before
// a secret was saved.
export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  // Before the messages are read: a job that starts after this shows as it starts
  const job = runningJob(id);
  const conversation = await prisma.conversation.findFirst({
    where: { id, userId: user.id },
    select: {
      id: true,
      title: true,
      model: true,
      pinnedAt: true,
      cost: true,
      effort: true,
      maxToolCalls: true,
      createdAt: true,
      updatedAt: true,
      // The user's messages, every step of the replies, tool steps included, and the checkpoints
      messages: {
        where: { role: { in: ["user", "assistant", "tool", "system"] }, ...(job ? { position: { lte: job.after } } : {}) },
        orderBy: { position: "asc" },
        select: DISPLAY_MESSAGE_SELECT,
      },
    },
  });
  if (!conversation) return jsonError("Not found", 404);

  // The files that tool steps shared with the user (share_file) and the images the replies' texts show,
  // which other steps made
  const ids = [...new Set(conversation.messages.flatMap((m) => [...sharedIds(m.metadata), ...shownImageIds(m.metadata)]))];
  const shared = ids.length
    ? await prisma.messageAttachment.findMany({
        where: { id: { in: ids }, deleted: false, message: { conversationId: id } },
        select: { id: true, name: true, mimeType: true, size: true },
      })
    : [];
  const cards = new Map(shared.map((f) => [f.id, { id: f.id, name: f.name ?? "file", mimeType: f.mimeType, size: f.size ?? 0 }]));

  // A reply that used tools is shown as one message with its tool steps
  const redactor = await userRedactor(user.id);
  return NextResponse.json({
    conversation: redactor.fields({
      ...conversation,
      messages: toDisplayMessages(conversation.messages, cards),
      context: contextFill(conversation.messages),
      job,
      queue: await queueOf(id),
    }),
  });
}

// PATCH /api/conversations/:id -> rename and/or pin the conversation
// body: { title?: string, pinned?: boolean }
// Neither counts as activity, so the conversation keeps its place in the date groups.
export async function PATCH(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const body = await readJsonObject(req);
  const data: Prisma.ConversationUpdateInput = {};
  if (body.title !== undefined) {
    const title = (optionalString(body.title) ?? "").trim();
    if (!title) return jsonError("Title is required", 400);
    data.title = title;
  }
  if (typeof body.pinned === "boolean") data.pinnedAt = body.pinned ? new Date() : null;
  if (Object.keys(data).length === 0) return jsonError("Nothing to update", 400);

  const owned = await prisma.conversation.findFirst({
    where: { id, userId: user.id },
    select: { id: true, updatedAt: true },
  });
  if (!owned) return jsonError("Not found", 404);

  const updated = await prisma.conversation.update({
    where: { id },
    data: { ...data, updatedAt: owned.updatedAt },
    select: { id: true, title: true, pinnedAt: true, updatedAt: true },
  });
  emitUserEvent(user.id, { changed: { conversationId: id } });

  return NextResponse.json({ conversation: updated });
}

// DELETE /api/conversations/:id -> delete conversation and its messages
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  if (!(await prisma.conversation.findFirst({ where: { id, userId: user.id }, select: { id: true } }))) return jsonError("Not found", 404);
  // Its reply stops first, and no queued message starts meanwhile; the drafts of those that waited go too
  const count = await whileStopped(user.id, id, async () => {
    const drafts = await queuedUploadIds({ conversationId: id, userId: user.id });
    const { count } = await prisma.conversation.deleteMany({ where: { id, userId: user.id } });
    if (count > 0 && drafts.length) await prisma.upload.deleteMany({ where: { id: { in: drafts }, userId: user.id } });
    return count;
  });
  forgetJobs(id);
  if (count > 0) emitUserEvent(user.id, { changed: { conversationId: id, removed: true } });
  // Its browser session, with its cookies and files, goes with it
  if (count > 0) void endChatSession(user.id, id);
  if (count === 0) return jsonError("Not found", 404);
  // Drop the system prompts and options only its replies used, and the packages its runs had
  await deleteUnusedSetups(user.id);
  // Not waited for: the container removes unused packages after CODE_PACKAGES_EXPIRE_DAYS anyway
  void forgetPackages([id]);

  return new NextResponse(null, { status: 204 });
}
