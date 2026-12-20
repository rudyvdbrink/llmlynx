import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/server/auth/session";
import { getModelInfo } from "@/server/chat/providers/models";
import { preferredEffort, savePreferredEffort } from "@/server/chat/persistence/conversation";
import { effortChoicesOf, resolveTarget } from "@/server/chat/runtime/target";
import { jsonError } from "@/server/http";
import { carriedEffort, toKeptEffort, type EffortChoices, type EffortValue } from "@/lib/effort";
import { parseSelection } from "@/lib/selection";

export const runtime = "nodejs";

// GET /api/chat/effort?selection=<selection> -> { effort: EffortChoices | null, value: EffortValue | null }
// What the effort of a chat with `selection` ("ollama:<name>", "openai:<name>",
// "openrouter:<name>" or "agent:<id>") can be set to, as the chat's effort
// control shows it (see lib/effort.ts): the values the model takes, from least
// to most, and the one it uses while none is set. Null when the model has no
// such setting, or when that is not known, such as while its provider cannot
// be reached. `value` is what a new chat with the selection starts from: the
// effort the user last set (see PUT), when they set it for a model that takes
// the same values; else null.
export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const selection = req.nextUrl.searchParams.get("selection")?.trim();
  if (!selection) return jsonError("selection is required", 400);
  const { kind, value } = parseSelection(selection);
  const target = await resolveTarget(user.id, kind === "agent" ? undefined : selection, kind === "agent" ? value : undefined);
  if (!target?.model) return jsonError("Not found", 404);

  const info = await getModelInfo(user.id, target.kind, target.model).catch(() => null);
  const choices = effortChoicesOf(target, info);
  const body: { effort: EffortChoices | null; value: EffortValue | null } = { effort: choices, value: carriedEffort(choices, await preferredEffort(user.id)) };
  return NextResponse.json(body);
}

// PUT /api/chat/effort { effort: KeptEffort | null } -> { effort }
// Keeps `effort`, a value and the values it was picked from, as the one the
// user set: what their new chats start from, where the model takes the same
// values (see GET). Null forgets it.
export async function PUT(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const body = (await req.json().catch(() => null)) as { effort?: unknown } | null;
  const effort = toKeptEffort(body?.effort);
  if (!effort && body?.effort !== null) return jsonError("effort must be null or { value, values }: a value, and the values it was picked from", 400);
  await savePreferredEffort(user.id, effort);
  return NextResponse.json({ effort });
}
