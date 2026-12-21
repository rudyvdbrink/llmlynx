import { NextResponse } from "next/server";
import { prisma, isUniqueConstraintError } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { AGENT_SELECT, agentNameError, DUPLICATE_NAME_MESSAGE, storedBaseModel, subagentSettings } from "@/server/agents";
import { jsonError, optionalString, readJsonObject } from "@/server/http";
import { validateAgentSettings } from "@/lib/agentSettings";
import { validateAgentSecrets, validateAgentTools, validateMaxToolCalls } from "@/lib/agentTools";
import { ownSecretIds } from "@/server/userSecrets";
import { ownSkillIds } from "@/server/skills";
import { validateAgentSkills } from "@/lib/skills";

// GET /api/agents -> list current user's agents
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const agents = await prisma.agent.findMany({
    where: { userId: user.id },
    select: {
      id: true,
      name: true,
      baseModel: true,
      systemPrompt: true,
      maxToolCalls: true,
      updatedAt: true,
      createdAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });

  return NextResponse.json({ agents });
}

// POST /api/agents -> create a new agent
// body: { name: string, baseModel: string, systemPrompt?: string, settings?: AgentSettings,
//        tools?: AgentToolName[], maxToolCalls?: number, secrets?: string[] (ids of the user's secrets),
//        skills?: string[] (ids of the user's skills), subagents?: string[], maxSubagents?: number }
// `baseModel` is a selection of a provider's model, or a plain Ollama model name.
// Tools are off unless the body turns them on.
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const body = await readJsonObject(req);
  const name = (optionalString(body.name) ?? "").trim();
  const baseModel = storedBaseModel((optionalString(body.baseModel) ?? "").trim());

  if (!name) return jsonError("Name is required", 400);
  if (!baseModel) return jsonError("Base model is required", 400);
  const nameError = agentNameError(name);
  if (nameError) return jsonError(nameError, 400);

  const settings = validateAgentSettings(baseModel.provider, body.settings);
  if (!settings.ok) return jsonError(settings.message, 400);
  const tools = validateAgentTools(body.tools);
  if (!tools.ok) return jsonError(tools.message, 400);
  const maxToolCalls = validateMaxToolCalls(body.maxToolCalls);
  if (!maxToolCalls.ok) return jsonError(maxToolCalls.message, 400);
  const secrets = validateAgentSecrets(body.secrets);
  if (!secrets.ok) return jsonError(secrets.message, 400);
  const skills = validateAgentSkills(body.skills);
  if (!skills.ok) return jsonError(skills.message, 400);
  const delegation = await subagentSettings(user.id, body);
  if (delegation.error) return jsonError(delegation.error, 400);

  try {
    const agent = await prisma.agent.create({
      data: {
        userId: user.id,
        name,
        baseModel: baseModel.value,
        systemPrompt: optionalString(body.systemPrompt) ?? null,
        settings: settings.value,
        tools: tools.value,
        maxToolCalls: maxToolCalls.value,
        ...delegation.data,
        secrets: await ownSecretIds(user.id, secrets.value),
        skills: await ownSkillIds(user.id, skills.value),
      },
      select: AGENT_SELECT,
    });

    return NextResponse.json({ agent }, { status: 201 });
  } catch (err) {
    if (isUniqueConstraintError(err)) return jsonError(DUPLICATE_NAME_MESSAGE, 409);
    return jsonError("Failed to create agent", 500);
  }
}
