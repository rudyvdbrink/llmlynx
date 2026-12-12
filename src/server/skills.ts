// The user's skills (see the Skill model): instructions for a kind of task.
// An agent a skill is chosen for is told its name and description, and reads
// its text with load_skill when a task calls for it. A message with a
// skill's slash command in it gets the text for the model, in any chat.

import { prisma } from "@/server/db/prisma";
import { findCommands, MAX_SKILL_BODY, MAX_SKILL_DESCRIPTION, MAX_SKILL_NAME } from "@/lib/skills";
import type { SkillDetail, SkillSummary } from "@/lib/types";

// Most skills per user
export const MAX_SKILLS = 100;

export function nameError(name: string): string | null {
  if (!name) return "A name is required";
  if (name.length > MAX_SKILL_NAME) return `Name too long (max ${MAX_SKILL_NAME})`;
  return null;
}

export function descriptionError(description: string): string | null {
  return description.length > MAX_SKILL_DESCRIPTION ? `Description too long (max ${MAX_SKILL_DESCRIPTION})` : null;
}

export function bodyError(body: string): string | null {
  if (!body) return "The skill's text is required";
  if (body.length > MAX_SKILL_BODY) return `Skill text too long (max ${MAX_SKILL_BODY} characters)`;
  return null;
}

/** What a unique constraint on a skill was about: its name or its command. */
export function duplicateMessage(err: unknown): string {
  const target = String((err as { meta?: { target?: unknown } })?.meta?.target ?? "");
  return target.includes("command") ? "Another of your skills has this command" : "You already have a skill with this name";
}

const SUMMARY_SELECT = { id: true, name: true, description: true, command: true, createdAt: true, updatedAt: true } as const;

type SummaryRow = { id: string; name: string; description: string; command: string | null; createdAt: Date; updatedAt: Date };

const toSummary = (row: SummaryRow): SkillSummary => ({
  id: row.id,
  name: row.name,
  description: row.description,
  command: row.command,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The user's skills without their text, by name. */
export async function listSkills(userId: string): Promise<SkillSummary[]> {
  const rows = await prisma.skill.findMany({ where: { userId }, orderBy: { name: "asc" }, select: SUMMARY_SELECT });
  return rows.map(toSummary);
}

/** The user's skill `id` with its text; null when it is not theirs. */
export async function getSkill(userId: string, id: string): Promise<SkillDetail | null> {
  const row = await prisma.skill.findFirst({ where: { id, userId }, select: { ...SUMMARY_SELECT, body: true } });
  return row ? { ...toSummary(row), body: row.body } : null;
}

export async function countSkills(userId: string): Promise<number> {
  return prisma.skill.count({ where: { userId } });
}

export type SkillInput = { name: string; description: string; body: string; command: string | null };

export async function createSkill(userId: string, input: SkillInput): Promise<SkillDetail> {
  const row = await prisma.skill.create({ data: { userId, ...input }, select: { ...SUMMARY_SELECT, body: true } });
  return { ...toSummary(row), body: row.body };
}

/** Changes what is given of the user's skill `id`; null when it is not theirs. */
export async function updateSkill(userId: string, id: string, change: Partial<SkillInput>): Promise<SkillDetail | null> {
  const owned = await prisma.skill.findFirst({ where: { id, userId }, select: { id: true } });
  if (!owned) return null;
  const row = await prisma.skill.update({ where: { id }, data: change, select: { ...SUMMARY_SELECT, body: true } });
  return { ...toSummary(row), body: row.body };
}

/** Deletes the user's skill `id`. Agents it was chosen for just no longer have it. */
export async function deleteSkill(userId: string, id: string): Promise<boolean> {
  const { count } = await prisma.skill.deleteMany({ where: { id, userId } });
  return count > 0;
}

/** The skill ids an agent stores: unique strings, in order. Anything else is left out. */
export function skillIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64))];
}

/** Of `ids`, those of the user's own skills, in their order. */
export async function ownSkillIds(userId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await prisma.skill.findMany({ where: { userId, id: { in: ids } }, select: { id: true } });
  const own = new Set(rows.map((r) => r.id));
  return ids.filter((id) => own.has(id));
}

/** A skill as the model gets it: what it is told of it in the system prompt, and the text load_skill gives. */
export type AgentSkill = { name: string; description: string; body: string };

/** The skills of an agent that has the skills `agentSkills` (its stored ids), by name. */
export async function agentSkills(userId: string, agentSkills: unknown): Promise<AgentSkill[]> {
  const ids = skillIds(agentSkills);
  if (!ids.length) return [];
  return prisma.skill.findMany({
    where: { userId, id: { in: ids } },
    orderBy: { name: "asc" },
    select: { name: true, description: true, body: true },
  });
}

/** A skill the user gave with its slash command, as it was then. */
export type GivenSkill = { name: string; command: string; body: string };

/** The user's skills whose slash commands are in `message`, in that order. */
export async function commandSkills(userId: string, message: string): Promise<GivenSkill[]> {
  if (!message.includes("/")) return [];
  const rows = await prisma.skill.findMany({ where: { userId, command: { not: null } }, select: { command: true } });
  const found = findCommands(message, rows.map((r) => r.command!));
  const commands = [...new Set(found.map((f) => f.command))];
  if (!commands.length) return [];
  const skills = await prisma.skill.findMany({ where: { userId, command: { in: commands } }, select: { name: true, command: true, body: true } });
  return commands.flatMap((command) => skills.filter((s) => s.command === command).map((s) => ({ ...s, command })));
}

/** The skills stored with a user message (see saveCommandSkills), from its metadata. `skill` held the one there could be at first. */
export function givenSkills(metadata: unknown): GivenSkill[] {
  const { skills, skill } = (metadata ?? {}) as { skills?: unknown; skill?: unknown };
  const stored = (Array.isArray(skills) ? skills : [skill]) as (Partial<GivenSkill> | null | undefined)[];
  return stored.filter((s): s is GivenSkill => [s?.name, s?.command, s?.body].every((part) => typeof part === "string" && part));
}

/** A skill's text as the model gets it: from load_skill, or with the message that gave its `command`. */
export function skillText(skill: { name: string; body: string }, command?: string): string {
  const given = command ? `The user gave you the skill "${skill.name}" with /${command}` : `Skill "${skill.name}"`;
  return `[${given}. Follow these instructions for this task.]\n\n${skill.body}`;
}
