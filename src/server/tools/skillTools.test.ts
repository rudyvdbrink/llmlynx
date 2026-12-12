// Tests of load_skill, which gives the model the text of one of its agent's skills.

import { describe, expect, it } from "vitest";
import type { ToolCallContext } from "./definitions";
import { SKILL_TOOLS } from "./skillTools";

const loadSkill = SKILL_TOOLS[0];
const ctx = (skills: ToolCallContext["skills"]): ToolCallContext => ({
  userId: "u",
  textBudget: 10_000,
  conversationId: "c",
  vision: false,
  signal: new AbortController().signal,
  skills,
});
const SKILLS = [{ name: "Code review", description: "Reviewing code.", body: "Look for bugs first." }];

describe("load_skill", () => {
  it("gives the skill's text, by its name written loosely", async () => {
    const result = await loadSkill.run!({ name: " code  REVIEW" }, ctx(SKILLS));
    expect(result.error).toBe(false);
    expect(result.text).toBe('[Skill "Code review". Follow these instructions for this task.]\n\nLook for bugs first.');
    expect(result.label).toBe("Loaded the skill Code review");
  });

  it("names the skills there are when the name is none of them", async () => {
    const result = await loadSkill.run!({ name: "Translate" }, ctx(SKILLS));
    expect(result.error).toBe(true);
    expect(result.text).toMatch(/there is no skill “Translate”\. Your skills are: Code review\./);
    expect((await loadSkill.run!({}, ctx([]))).text).toMatch(/Your skills are: none\./);
  });
});
