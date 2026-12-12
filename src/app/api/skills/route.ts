import { NextResponse } from "next/server";
import { isUniqueConstraintError } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError, optionalString, readJsonObject } from "@/server/http";
import { commandError, normalizeCommand } from "@/lib/skills";
import {
  bodyError,
  countSkills,
  createSkill,
  descriptionError,
  duplicateMessage,
  listSkills,
  MAX_SKILLS,
  nameError,
} from "@/server/skills";

// GET /api/skills -> the current user's skills, without their text
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  return NextResponse.json({ skills: await listSkills(user.id) }, { headers: { "Cache-Control": "no-store" } });
}

// POST /api/skills -> save a new skill
// body: { name: string, description?: string, body: string, command?: string (without or with its slash; "" for none) }
// Responds with { skill } (with its text) and { skills }.
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const input = await readJsonObject(req);
  const name = (optionalString(input.name) ?? "").trim();
  const description = (optionalString(input.description) ?? "").trim();
  const body = (optionalString(input.body) ?? "").trim();
  const command = normalizeCommand(optionalString(input.command) ?? "");
  const error = nameError(name) ?? descriptionError(description) ?? bodyError(body) ?? commandError(command);
  if (error) return jsonError(error, 400);
  if ((await countSkills(user.id)) >= MAX_SKILLS) return jsonError(`You can have at most ${MAX_SKILLS} skills`, 400);

  try {
    const skill = await createSkill(user.id, { name, description, body, command: command || null });
    return NextResponse.json({ skill, skills: await listSkills(user.id) }, { status: 201 });
  } catch (err) {
    if (isUniqueConstraintError(err)) return jsonError(duplicateMessage(err), 409);
    return jsonError("Failed to save the skill", 500);
  }
}
