import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma, isUniqueConstraintError } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { AGENT_SELECT, agentNameError, DUPLICATE_NAME_MESSAGE, storedBaseModel, subagentSettings } from "@/server/agents";
import { jsonError, readJsonObject } from "@/server/http";
import { optionFamily, validateAgentSettings } from "@/lib/agentSettings";
import { validateAgentSecrets, validateAgentTools, validateMaxToolCalls } from "@/lib/agentTools";
import { ownSecretIds } from "@/server/userSecrets";
import { ownSkillIds } from "@/server/skills";
import { validateAgentSkills } from "@/lib/skills";
import { parseBaseModel } from "@/lib/selection";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/agents/:id
export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const agent = await prisma.agent.findFirst({ where: { id, userId: user.id }, select: AGENT_SELECT });
  if (!agent) return jsonError("Not found", 404);

  return NextResponse.json({ agent });
}

// PATCH /api/agents/:id -> update the supplied fields only
export async function PATCH(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const owned = await prisma.agent.findFirst({ where: { id, userId: user.id }, select: { baseModel: true } });
  if (!owned) return jsonError("Not found", 404);
  const oldProvider = parseBaseModel(owned.baseModel)?.provider ?? "ollama";
  let provider = oldProvider;

  const body = await readJsonObject(req);
  const delegation = await subagentSettings(user.id, body, id);
  if (delegation.error) return jsonError(delegation.error, 400);
  const data: Prisma.AgentUpdateInput = { ...delegation.data };

  if (typeof body.name === "string") {
    const name = body.name.trim();
    if (!name) return jsonError("Name cannot be empty", 400);
    const nameError = agentNameError(name);
    if (nameError) return jsonError(nameError, 400);
    data.name = name;
  }
  if (typeof body.baseModel === "string") {
    const baseModel = storedBaseModel(body.baseModel.trim());
    if (!baseModel) return jsonError("Base model cannot be empty", 400);
    data.baseModel = baseModel.value;
    provider = baseModel.provider;
  }
  if (typeof body.systemPrompt === "string" || body.systemPrompt === null) {
    data.systemPrompt = body.systemPrompt;
  }
  // Options of another kind of provider mean nothing to the new one: without new ones, it starts from its defaults
  if (body.settings !== undefined || optionFamily(provider) !== optionFamily(oldProvider)) {
    const settings = validateAgentSettings(provider, body.settings);
    if (!settings.ok) return jsonError(settings.message, 400);
    data.settings = settings.value;
  }
  if (body.tools !== undefined) {
    const tools = validateAgentTools(body.tools);
    if (!tools.ok) return jsonError(tools.message, 400);
    data.tools = tools.value;
  }
  if (body.maxToolCalls !== undefined) {
    const maxToolCalls = validateMaxToolCalls(body.maxToolCalls);
    if (!maxToolCalls.ok) return jsonError(maxToolCalls.message, 400);
    data.maxToolCalls = maxToolCalls.value;
  }
  if (body.secrets !== undefined) {
    const secrets = validateAgentSecrets(body.secrets);
    if (!secrets.ok) return jsonError(secrets.message, 400);
    data.secrets = await ownSecretIds(user.id, secrets.value);
  }
  if (body.skills !== undefined) {
    const skills = validateAgentSkills(body.skills);
    if (!skills.ok) return jsonError(skills.message, 400);
    data.skills = await ownSkillIds(user.id, skills.value);
  }

  try {
    const agent = await prisma.agent.update({ where: { id }, data, select: AGENT_SELECT });
    return NextResponse.json({ agent });
  } catch (err) {
    if (isUniqueConstraintError(err)) return jsonError(DUPLICATE_NAME_MESSAGE, 409);
    return jsonError("Failed to update agent", 500);
  }
}

// DELETE /api/agents/:id
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const { count } = await prisma.agent.deleteMany({ where: { id, userId: user.id } });
  if (count === 0) return jsonError("Not found", 404);

  return new NextResponse(null, { status: 204 });
}
