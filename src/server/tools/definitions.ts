// The tools agents can call, as the model sees them, and how each maps onto a
// tool of an MCP server. The definitions are provider neutral: see
// toFunctionTools for the format the chat backends send them in.
// The model gets llmlynx's own short schemas rather than the servers' own,
// which have more options than small local models handle well.

import { toolIcon, type ToolIcon, type ToolName } from "@/lib/agentTools";
import type { FileCard } from "@/lib/files";
import type { StepSecurity } from "@/lib/types";
import type { ExpectedVersion } from "@/server/files/store";
import type { SecuritySession } from "@/server/security/engine";
import type { AgentSkill } from "@/server/skills";
import type { ChatSecrets } from "@/server/userSecrets";
import type { ToolServerId } from "./config";
import { WEB_TOOLS } from "./webTools";
import { BROWSER_TOOLS } from "./browserTools";
import { CODE_TOOLS } from "./codeTools";
import { FILE_TOOLS } from "./fileTools";
import type { ToolFile, ToolImage } from "./mcp";
import { MEMORY_TOOLS } from "./memoryTools";
import { SANDBOX_TOOLS } from "./sandboxTools";
import { SKILL_TOOLS } from "./skillTools";

export type ToolCapability = "tools" | "vision";

export type ToolState = "running" | "done" | "error";

export type Args = Record<string, unknown>;

/** A run of code or an install of packages, for the sandbox panel's list of runs (the SandboxRun model). */
export type RunRecord = {
  id?: string; // the id the model reads the run's output by (read_run_log)
  kind: "run" | "install";
  language: string;
  code: string;
  output: string;
  status: "ok" | "error" | "timeout" | "stopped" | "withheld" | "blocked" | "skipped";
  durationMs: number;
  printedBytes?: number; // what it printed, also past the output limit, where printing was no longer captured
  files?: { changed: string[]; deleted: string[] };
};

/**
 * What a read_file call showed the model of a file: `from` to `to` of its
 * `total` lines or characters, of the version `fileId`. Kept with the step,
 * for the list of files the model gets and for the pointer that takes the
 * place of the result once it is cleared (see server/chat/context/reduce.ts).
 */
export type ReadFact = { fileId: string; name: string; unit: "lines" | "characters"; from: number; to: number; total: number };

/**
 * What a tool call gives the model, and what it did to the chat's sandbox:
 * the files it made or changed (`files`, stored as new versions) and deleted
 * (`deletions`, their paths), the files it gives the user (`shared`, which
 * are in the sandbox already), and a git repository's new .git folder
 * (`repository`, stored with the files).
 */
export type ToolResult = {
  text: string;
  images: ToolImage[];
  files: ToolFile[];
  error: boolean;
  diagnostic?: string; // provider failure for the user's timeline only
  note?: string; // why the call failed, shown after its label in the chat view, such as "discarded"
  label?: string; // what the chat view shows for the finished call, in place of the tool's own label
  security?: StepSecurity; // what the security checks found in the result; stored with the tool step
  // The reply waits for the user's choice about what was flagged (`source`: a page's host or a file
  // name). `allow` gives what the model gets once the user marked it fine
  pause?: { source: string; allow(): Promise<ToolResult> };
  deletions?: string[];
  shared?: FileCard[];
  // The tool ran the security checks on its result itself, such as a download (see checkFile)
  scanned?: boolean;
  fine?: string[]; // parts of `text` the user marked fine, which are not scanned for a prompt injection again
  run?: RunRecord;
  repository?: { path: string; git: string }; // git: a gzipped tar, base64
  // The versions the changed files must still have when the result is stored; else nothing is stored (see staleVersions)
  expect?: ExpectedVersion[];
  changeset?: string; // the id of the files an edit_files call changed together, for undo_file
  read?: ReadFact; // read_file: what it showed of which file
};

/**
 * What a call gets besides its arguments. `textBudget` is the most characters
 * of text its result may have. `security` is the chat's security checks (see
 * server/security/engine.ts); without it, nothing is checked. `secrets` are
 * the user's secrets (see server/userSecrets.ts): what is taken out of every
 * result, and those the agent may fill in. `skills` are those the agent can
 * load (see server/skills.ts).
 */
export type ToolCallContext = {
  userId: string;
  subagentRunId?: string;
  delegate?: (args: Args) => Promise<ToolResult>;
  textBudget: number;
  conversationId: string;
  vision: boolean; // the model can see images
  signal: AbortSignal;
  security?: SecuritySession | null;
  secrets?: ChatSecrets;
  skills?: AgentSkill[];
};

/**
 * What a tool does that the security checks care about. Every tool states
 * each, so a new tool cannot be added without deciding them.
 */
export type ToolEffects = {
  untrustedOutput: boolean; // its result comes from the internet, or from code
  exec: boolean; // runs code in the chat's sandbox: in a tainted chat, the user is asked first
  sendsFiles: boolean; // sends files of the chat's sandbox to a website: in a tainted chat, the user is asked first
};

/** The tool to call on the MCP server, or an error text for the model when its arguments are unusable. */
export type McpCall = { name: string; arguments: Args } | { error: string };

type ToolBase = {
  name: ToolName;
  description: string;
  parameters: { type: "object"; properties: Record<string, object>; required: string[] };
  server: ToolServerId;
  /** What the base model must support for the tool to be offered. */
  needs: ToolCapability[];
  /** How long a call may take, connecting included. */
  timeoutMs: number;
  effects: ToolEffects;
  /** What the chat view shows for a call while it runs and after. */
  label(args: Args, state: ToolState): string;
};

/**
 * A tool is one call to its MCP server (`toMcpCall`), or does more and runs
 * itself (`run`, which may call the server), such as the file tools, which
 * first look up the conversation's files.
 */
export type ToolSpec = ToolBase &
  (
    | {
        toMcpCall(args: Args, textBudget: number): McpCall;
        /** Rewrites a successful result's text before the model gets it. */
        finish?(text: string, args: Args, textBudget: number): string;
        run?: never;
      }
    | { run(args: Args, ctx: ToolCallContext): Promise<ToolResult>; toMcpCall?: never; finish?: never }
  );

export type ToolDefinition = ToolSpec & { icon: ToolIcon };

// Keep provider schema order stable across replies. History and live events use the same icon lookup.
const subagent: ToolSpec = {
  name: "call_subagent",
  description: "Give one agent a self-contained query in a fresh context. Returns only its final answer.",
  parameters: {
    type: "object",
    properties: {
      agent: { type: "string" },
      query: { type: "string", description: "Task, relevant file paths and desired output" },
    },
    required: ["agent", "query"],
  },
  server: "files",
  needs: ["tools"],
  timeoutMs: 0,
  effects: { untrustedOutput: false, exec: false, sendsFiles: false },
  label(args) {
    return typeof args.agent === "string" && args.agent.trim() ? args.agent : "Subagent";
  },
  async run(args, ctx) {
    return ctx.delegate ? ctx.delegate(args) : { text: "Error: delegation is unavailable.", error: true, files: [], images: [] };
  },
};

const specs: ToolSpec[] = [...WEB_TOOLS, ...BROWSER_TOOLS, ...FILE_TOOLS, ...CODE_TOOLS, ...SANDBOX_TOOLS, ...MEMORY_TOOLS, ...SKILL_TOOLS, subagent];
export const TOOL_DEFINITIONS: ToolDefinition[] = specs.map((spec) => ({ ...spec, icon: toolIcon(spec.name) }));
const definitionsByName = new Map<string, ToolDefinition>(TOOL_DEFINITIONS.map((def) => [def.name, def]));

/** The tools in the format of the `tools` request field, which Ollama, Chat Completions and OpenRouter share. */
export function toFunctionTools(tools: ToolDefinition[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** The tools in the format of the `tools` request field of OpenAI's Responses API. */
export function toResponsesTools(tools: ToolDefinition[]) {
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: false,
  }));
}

export function getToolDefinition(name: string): ToolDefinition | undefined {
  return definitionsByName.get(name);
}

/** The label of a call to `name`, also for tools that no longer exist. */
export function toolLabel(name: string, args: Args, state: ToolState): string {
  const def = getToolDefinition(name);
  if (def) return def.label(args, state);
  return state === "error" ? `Could not use ${name}` : `Used ${name}`;
}

/**
 * Most characters of text one tool result may have: about a quarter of the
 * model's context (at roughly 3.5 characters per token), within limits.
 */
export function textBudget(numCtx: unknown): number {
  const tokens = typeof numCtx === "number" && numCtx > 0 ? numCtx : 2048;
  return Math.round(Math.min(12_000, Math.max(1_500, tokens * 0.25 * 3.5)));
}
