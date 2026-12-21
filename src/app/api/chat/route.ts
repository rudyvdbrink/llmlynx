import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/server/auth/session";
import { sendMessage } from "@/server/chat/runtime/send";
import { isEffortValue } from "@/lib/effort";
import { MAX_FILES_PER_MESSAGE } from "@/lib/files";
import { validateMaxToolCalls } from "@/lib/agentTools";

export const runtime = "nodejs";

// POST /api/chat
// body: { message: string, model?: string, agentId?: string, conversationId?: string, requestId?: string, uploads?: string[], retry?: boolean,
//         effort?: boolean | string | null, maxToolCalls?: number }
// Sends the user's message to a conversation (a new one without
// `conversationId`). The reply runs on the server as a job, apart from this
// request (see server/chat/runtime/jobs.ts), and the chat follows it over /api/live.
// While a job of the conversation runs, the message waits in its queue and is
// sent when that ends (see server/chat/runtime/send.ts).
// `model` is a selection ("ollama:<name>" | "openai:<name>" | "openrouter:<name>")
// or a plain Ollama model name; `agentId` picks an agent instead. Each user's
// own Ollama server and API keys are used.
// `requestId` (32 hex characters) identifies the send: the same send again
// gets the job or queued message it already has; one with the id of the
// conversation's last user message sends it again, in place of the reply
// before, unless `retry` says it is the same send again because the answer to
// the first did not arrive.
// `uploads` are the ids of the message's files: drafts, which were checked and
// stored when the user attached them (POST /api/uploads). Only agents take
// files (see attachAccept in server/tools/policy.ts).
// `effort` sets the chat's effort (see lib/effort.ts) from this message on,
// when the model takes the value: null takes it back to the model's default,
// and without it the chat's effort stays as it is, or is what the user last
// set, where the model takes the same values.
// `maxToolCalls` overrides the agent's limit for this conversation. Zero means no limit.
// Responds with { conversationId } and { job } (a reply started), { queued }
// (the message waits) or { delivered: true } (a retry of a send that arrived).

const REQUEST_ID = /^[0-9a-f]{32}$/;

/** The request body. Null when it cannot be read. */
async function readBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  // Require authentication for all chat calls
  const user = await getCurrentUser().catch(() => null);
  if (!user) return new Response("Unauthorized", { status: 401 });

  const body = await readBody(req);
  if (!body) return new Response("Invalid request body", { status: 400 });
  const uploads = Array.isArray(body.uploads) ? body.uploads.filter((id): id is string => typeof id === "string" && !!id) : [];

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message && !uploads.length) return new Response("message required", { status: 400 });
  if (uploads.length > MAX_FILES_PER_MESSAGE) {
    return new Response(`At most ${MAX_FILES_PER_MESSAGE} files per message.`, { status: 400 });
  }
  const toolLimit = validateMaxToolCalls(body.maxToolCalls);
  if (!toolLimit.ok) return new Response(toolLimit.message, { status: 400 });

  const outcome = await sendMessage({
    userId: user.id,
    conversationId: typeof body.conversationId === "string" ? body.conversationId : undefined,
    message,
    model: body.model,
    agentId: body.agentId,
    uploads,
    requestId: typeof body.requestId === "string" && REQUEST_ID.test(body.requestId) ? body.requestId : null,
    retry: body.retry === true,
    maxToolCalls: body.maxToolCalls == null ? undefined : toolLimit.value,
    ...("effort" in body ? { effort: body.effort === null ? null : isEffortValue(body.effort) ? body.effort : undefined } : {}),
  });
  if ("error" in outcome) return new Response(outcome.error, { status: outcome.status });
  return NextResponse.json(outcome);
}
