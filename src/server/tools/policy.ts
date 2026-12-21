// Which tools a chat gets. This is the one place that decides it: when plain
// models get tools later, it changes here.

import { BROWSER_TOOL_NAMES, FILE_TOOL_NAMES, SANDBOX_WORK_TOOLS, validateAgentTools, type ToolAvailability, type ToolName } from "@/lib/agentTools";
import type { AttachAccept } from "@/lib/files";
import { TOOL_DEFINITIONS, type ToolDefinition } from "./definitions";

/** Why `def` cannot be used with a model that has `capabilities` (null: unknown), or null when it can. */
function unavailableReason(def: ToolDefinition, capabilities: string[] | null): string | null {
  if (!capabilities) return null; // the provider did not say; the chat finds out
  if (!capabilities.includes("tools")) return "This model cannot use tools";
  if (def.needs.includes("vision") && !capabilities.includes("vision")) return "Needs a model that can see images";
  return null;
}

/**
 * The tools a chat can call. Only custom agents get tools for now: an agent
 * gets the tools checked for it, minus those its base model, with
 * `capabilities` (null: unknown), cannot use. Some tools have no checkbox:
 * share_file and view_image come with any tool that works on files,
 * search_workspace with read_file or edit_file, undo_file with run_code or
 * edit_file, read_run_log with run_code, and edit_files with edit_file when
 * the agent also runs code or git: it is for changing code. Every agent with
 * tools gets read_result, the way back to a result that was cleared from its
 * view, and one that works in the sandbox gets update_notes. One that browses
 * and may use some of the user's secrets (`secrets`) gets load_secret. One
 * with skills (`skills`) gets load_skill, also without other tools.
 */
export function toolsFor(agent: { tools: unknown } | null, capabilities: string[] | null, secrets = false, skills = false, subagents: string[] = []): ToolDefinition[] {
  if (!agent) return [];
  const checked = validateAgentTools(agent.tools);
  const names: ToolName[] = checked.ok ? [...checked.value] : [];
  const usable = () => TOOL_DEFINITIONS.filter((def) => names.includes(def.name) && !unavailableReason(def, capabilities));
  if (skills) names.push("load_skill");
  if (subagents.length) names.push("call_subagent");
  // Skills alone need no other tools
  if (names.length === (skills ? 1 : 0)) return usable();
  if (names.some((name) => FILE_TOOL_NAMES.includes(name))) names.push("share_file", "view_image");
  const has = (name: ToolName) => names.includes(name);
  // The browser checkbox gives the browsing tools; the screenshot is one of them with a checkbox of its own
  if (has("browser")) names.push(...BROWSER_TOOL_NAMES);
  // Secrets are filled into the fields of the open page
  if (has("browser") && secrets) names.push("load_secret");
  // A point of a screenshot can be clicked when the screenshot can be seen
  if (has("browser_screenshot")) names.push("browser_click_point");
  if (has("read_file") || has("edit_file")) names.push("search_workspace");
  if (has("edit_file") && (has("run_code") || has("git"))) names.push("edit_files");
  if (has("run_code") || has("edit_file")) names.push("undo_file");
  if (has("run_code")) names.push("read_run_log");
  names.push("read_result");
  if (SANDBOX_WORK_TOOLS.some(has)) names.push("update_notes");
  return usable().map((def) => def.name !== "call_subagent" ? def : {
    ...def,
    parameters: { ...def.parameters, properties: { ...def.parameters.properties, agent: { type: "string", enum: subagents } } },
  });
}

/**
 * For the agents page: which tools an agent could use on a model with
 * `capabilities` (null: unknown), and why not.
 */
export function toolAvailability(capabilities: string[] | null): ToolAvailability[] {
  const availability: ToolAvailability[] = TOOL_DEFINITIONS.map((def) => {
    const reason = unavailableReason(def, capabilities);
    return reason ? { name: def.name, available: false, reason } : { name: def.name, available: true };
  });
  // The browser checkbox stands for the browsing tools: it can be used when they can
  const open = availability.find((t) => t.name === "browser_open");
  if (open) availability.push({ ...open, name: "browser" });
  return availability;
}

/**
 * What a chat with an agent on a model with `capabilities` (null: unknown)
 * accepts as attachments. Only agents take files; images need a model that
 * can see them.
 */
export function attachAccept(capabilities: string[] | null): AttachAccept {
  return { documents: true, images: !!capabilities?.includes("vision") };
}

/** True when any of `tools` works on the conversation's files. */
export function hasFileTools(tools: ToolDefinition[]): boolean {
  return tools.some((t) => FILE_TOOL_NAMES.includes(t.name));
}
