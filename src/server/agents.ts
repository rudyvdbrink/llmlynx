// Field rules shared by the agent create and update routes.

import { parseBaseModel, toSelection } from "@/lib/selection";
import type { ProviderId } from "@/lib/providers";
import { CUSTOM_SUBAGENT, MAX_SUBAGENTS_LIMIT, subagentIds, validMaxSubagents } from "@/lib/agentTools";
import { prisma } from "@/server/db/prisma";

export const AGENT_SELECT = {
  id: true,
  name: true,
  baseModel: true,
  systemPrompt: true,
  settings: true,
  tools: true,
  maxToolCalls: true,
  subagents: true,
  maxSubagents: true,
  secrets: true,
  skills: true,
  createdAt: true,
  updatedAt: true,
} as const;

const MAX_NAME_LENGTH = 80;

/** Recheck ownership both when saving and when offering the tool. Deleted agents drop out. */
export async function allowedAgents(userId: string, ids: string[]) {
  const saved = ids.filter((id) => id !== CUSTOM_SUBAGENT);
  return saved.length ? prisma.agent.findMany({
    where: { userId, id: { in: saved } },
    select: { id: true, name: true, baseModel: true, tools: true },
    orderBy: { name: "asc" },
  }) : [];
}

export async function subagentSettings(userId: string, body: Record<string, unknown>, self?: string) {
  const data: { subagents?: string[]; maxSubagents?: number } = {};
  if (body.maxSubagents !== undefined) {
    if (!validMaxSubagents(body.maxSubagents)) return { error: `Max subagents must be a whole number from 1 to ${MAX_SUBAGENTS_LIMIT}` };
    data.maxSubagents = body.maxSubagents;
  }
  if (body.subagents !== undefined) {
    const ids = subagentIds(body.subagents);
    if (!ids) return { error: "Subagents must be a list of agent ids" };
    const own = new Set((await allowedAgents(userId, ids)).map((a) => a.id));
    data.subagents = ids.filter((id) => id === CUSTOM_SUBAGENT || (id !== self && own.has(id)));
  }
  return { data };
}

/** Returns an error message for an invalid (already trimmed) agent name, or null. */
export function agentNameError(name: string): string | null {
  if (name.length > MAX_NAME_LENGTH) return `Name too long (max ${MAX_NAME_LENGTH})`;
  return null;
}

export const DUPLICATE_NAME_MESSAGE = "You already have an agent with this name";

/** The base model to store: a selection of a provider's model. Null when `input` is not one. */
export function storedBaseModel(input: string): { value: string; provider: ProviderId } | null {
  const base = parseBaseModel(input);
  return base ? { value: toSelection(base.provider, base.model), provider: base.provider } : null;
}
