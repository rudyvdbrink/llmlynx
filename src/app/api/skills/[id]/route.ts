import { NextResponse } from "next/server";
import { isUniqueConstraintError } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError, readJsonObject } from "@/server/http";
import { commandError, normalizeCommand } from "@/lib/skills";
import {
  bodyError,
  deleteSkill,
  descriptionError,
  duplicateMessage,
  getSkill,
  listSkills,
  nameError,
  updateSkill,
  type SkillInput,
} from "@/server/skills";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/skills/:id -> the skill with its text
export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const skill = await getSkill(user.id, id);
  if (!skill) return jsonError("Not found", 404);
  return NextResponse.json({ skill }, { headers: { "Cache-Control": "no-store" } });
}

// PATCH /api/skills/:id -> change a skill
// body: { name?: string, description?: string, body?: string, command?: string ("" for none) }; what is left out stays.
// Responds with { skill } and { skills }.
export async function PATCH(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const input = await readJsonObject(req);
  const change: Partial<SkillInput> = {};
  if (typeof input.name === "string") change.name = input.name.trim();
  if (typeof input.description === "string") change.description = input.description.trim();
  if (typeof input.body === "string") change.body = input.body.trim();
  const command = typeof input.command === "string" ? normalizeCommand(input.command) : undefined;
  if (command !== undefined) change.command = command || null;
  const error =
    (change.name !== undefined ? nameError(change.name) : null) ??
    (change.description !== undefined ? descriptionError(change.description) : null) ??
    (change.body !== undefined ? bodyError(change.body) : null) ??
    (command !== undefined ? commandError(command) : null);
  if (error) return jsonError(error, 400);

  try {
    const skill = await updateSkill(user.id, id, change);
    if (!skill) return jsonError("Not found", 404);
    return NextResponse.json({ skill, skills: await listSkills(user.id) });
  } catch (err) {
    if (isUniqueConstraintError(err)) return jsonError(duplicateMessage(err), 409);
    return jsonError("Failed to save the skill", 500);
  }
}

// DELETE /api/skills/:id -> delete a skill; agents it was chosen for no longer have it. Responds with { skills }.
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  if (!(await deleteSkill(user.id, id))) return jsonError("Not found", 404);
  return NextResponse.json({ skills: await listSkills(user.id) });
}
