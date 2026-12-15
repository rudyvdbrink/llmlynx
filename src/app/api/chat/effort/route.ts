import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/server/auth/session";
import { getModelInfo } from "@/server/chat/models";
import { preferredEffort, savePreferredEffort } from "@/server/chat/conversation";
import { effortChoicesOf, resolveTarget } from "@/server/chat/target";
import { jsonError } from "@/server/http";
import { isEffortValue, validEffort, type EffortChoices, type EffortValue } from "@/lib/effort";
import { parseSelection } from "@/lib/selection";

export const runtime = "nodejs";

// GET /api/chat/effort?selection=<selection> -> { effort: EffortChoices | null, value: EffortValue | null }
// What the effort of a chat with `selection` ("ollama:<name>", "openai:<name>",
// "openrouter:<name>" or "agent:<id>") can be set to, as the chat's effort
// control shows it (see lib/effort.ts): the values the model takes, from least
// to most, and the one it uses while none is set. Null when the model has no
// such setting, or when that is not known, such as while its provider cannot
// be reached. `value` is what a new chat with the selection starts from: the
// effort the user last set (see PUT), when the model takes it; else null.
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
  const body: { effort: EffortChoices | null; value: EffortValue | null } = { effort: choices, value: validEffort(choices, await preferredEffort(user.id)) };
  return NextResponse.json(body);
}

// PUT /api/chat/effort { effort: EffortValue | null } -> { effort }
// Keeps `effort` as the one the user set: what their new chats start from,
// where the model takes it (see GET). Null forgets it.
export async function PUT(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const body = (await req.json().catch(() => null)) as { effort?: unknown } | null;
  const effort = body?.effort ?? null;
  if (effort !== null && !isEffortValue(effort)) return jsonError("effort must be true, false or the name of a level", 400);
  await savePreferredEffort(user.id, effort);
  return NextResponse.json({ effort });
}
