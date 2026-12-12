// load_skill: gives the model the text of one of the skills chosen for its
// agent (see server/skills.ts), whose names and descriptions are in its system
// prompt. See definitions.ts for what a tool definition is.

import { skillText } from "@/server/skills";
import { shorten } from "./args";
import type { ToolDefinition, ToolResult } from "./definitions";

const failure = (text: string): ToolResult => ({ text: `Error: ${text}`, images: [], files: [], error: true });

/** The skill's name as the model wrote it: loosely, so that "code review" finds "Code review". */
const loose = (name: string) => name.trim().replace(/^["'“]|["'”]$/g, "").replace(/\s+/g, " ").toLowerCase();

export const SKILL_TOOLS: ToolDefinition[] = [
  {
    name: "load_skill",
    icon: "spanner",
    description:
      "Load one of your skills: instructions the user wrote for a kind of task. Give its name as your instructions " +
      "list it. Load a skill before you start a task its description matches, then follow it.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The skill's name" } },
      required: ["name"],
    },
    server: "files",
    needs: ["tools"],
    timeoutMs: 10_000,
    // The user wrote the skills: their text is not from the internet or from code
    effects: { untrustedOutput: false, exec: false, sendsFiles: false },
    label(args, state) {
      const name = typeof args.name === "string" && args.name.trim() ? shorten(args.name.trim(), 60) : "a skill";
      if (state === "running") return `Loading the skill ${name}`;
      return state === "done" ? `Loaded the skill ${name}` : `Could not load the skill ${name}`;
    },
    async run(args, ctx) {
      const name = typeof args.name === "string" ? loose(args.name) : "";
      const skills = ctx.skills ?? [];
      const skill = skills.find((s) => loose(s.name) === name);
      if (!skill) {
        const known = skills.map((s) => s.name).join(", ");
        return failure(`there is no skill ${name ? `“${args.name}”` : "without a name"}. Your skills are: ${known || "none"}.`);
      }
      return { text: skillText(skill), images: [], files: [], error: false, label: `Loaded the skill ${shorten(skill.name, 60)}` };
    },
  },
];
