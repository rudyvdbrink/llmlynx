// Tools a custom agent can be given, each turned on with its own checkbox on
// the agents page. Shared by the agents API (validation), the agents page and
// the chat view (icons). What each tool does is in server/tools/definitions.ts.

/** The browsing tools the browser checkbox gives: they work on the page open in the chat's own browser session. */
export const BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_key",
  "browser_scroll",
  "browser_read",
  "browser_back",
  "browser_upload",
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

/** Tools that no longer exist, and the checkbox that took their place, so that stored agents keep working. */
export const LEGACY_TOOL_NAMES: Record<string, AgentToolName> = { web_read_rendered: "browser", web_screenshot: "browser_screenshot" };

// These have no checkbox: an agent gets them with the tools they work with (see server/tools/policy.ts)
export type ToolName =
  | AgentToolName
  | BrowserToolName
  | "browser_click_point"
  | "load_secret"
  | "load_skill"
  | "share_file"
  | "view_image"
  | "undo_file"
  | "search_workspace"
  | "edit_files"
  | "read_run_log"
  | "read_result"
  | "call_subagent"
  | "update_notes";

export type ToolIcon = "globe" | "spanner" | "file" | "code" | "package" | "git" | "agent";

export const SUBAGENT_LABEL = "Subagents";
export const CUSTOM_SUBAGENT = "custom";
export const DEFAULT_MAX_SUBAGENTS = 3;
export const MAX_SUBAGENTS_LIMIT = 50;

export function subagentIds(value: unknown): string[] | null {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id || id.length > 64)) return null;
  return [...new Set<string>(value)];
}

export function validMaxSubagents(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SUBAGENTS_LIMIT;
}

export const AGENT_TOOL_INFO = {
  web_search: {
    label: "Web search",
    help: "Searches the web and gets back titles, links and short descriptions.",
    icon: "globe",
  },
  reverse_image_search_by_url: {
    label: "Reverse image search",
    help: "Finds the pages that have a picture from the web, by the URL of the image, with TinEye: where it comes from and where else it is used.",
    icon: "globe",
  },
  web_read: {
    label: "Read pages",
    help: "Reads a web page, PDF or text file as text. Fast, but does not run the page's JavaScript.",
    icon: "globe",
  },
  browser: {
    label: "Browse pages",
    help: "Opens pages in a real browser of its own and works in them: clicks, types, scrolls and reads. For pages that need JavaScript or a login, or that refuse simple readers. Cookies and logins stay for the chat.",
    icon: "globe",
  },
  browser_screenshot: {
    label: "Screenshots",
    help: "Looks at a screenshot of the page open in the browser. Needs a base model that can see images, and Browse pages.",
    icon: "spanner",
  },
  read_file: {
    label: "Read files",
    help: "Reads attached files and files it created, also the parts of long files that do not fit in the message.",
    icon: "file",
  },
  view_pdf_pages: {
    label: "Look at PDF pages",
    help: "Looks at pages of a PDF as images, for scanned pages, charts and layout. Needs a base model that can see images.",
    icon: "file",
  },
  create_file: {
    label: "Create text files",
    help: "Creates text, markdown, CSV, JSON and code files for you to download.",
    icon: "file",
  },
  edit_file: {
    label: "Edit files",
    help: "Changes text and code files, and text in Word, PowerPoint and Excel files, keeping their formatting. Each edit gives a new version.",
    icon: "file",
  },
  create_document: {
    label: "Create documents",
    help: "Creates Word documents, PDFs and PowerPoint presentations.",
    icon: "file",
  },
  create_spreadsheet: {
    label: "Create spreadsheets",
    help: "Creates Excel workbooks, with formulas.",
    icon: "file",
  },
  web_fetch: {
    label: "Download files",
    help: "Downloads a file from the web, such as a dataset or a report, into the chat's sandbox, for code to work on.",
    icon: "globe",
  },
  run_code: {
    label: "Run code",
    help: "Runs Python, JavaScript, TypeScript and shell commands in the chat's sandbox, without network: to calculate, analyse data, make charts and develop software.",
    icon: "code",
  },
  install_packages: {
    label: "Install packages",
    help: "Installs packages from PyPI and npm for the chat's code. Works together with Run code.",
    icon: "package",
  },
  git: {
    label: "Git",
    help: "Clones public repositories into the chat's sandbox, and works on them with git: history, diffs, branches, commits, merges and pulls. Cannot push.",
    icon: "git",
  },
} satisfies Record<string, { label: string; help: string; icon: ToolIcon }>;

export type AgentToolName = keyof typeof AGENT_TOOL_INFO;
export const AGENT_TOOLS = Object.keys(AGENT_TOOL_INFO) as AgentToolName[];

/** What a tool needs besides itself: install_packages only works together with run_code, a screenshot needs a page open in the browser. */
export const TOOL_REQUIRES: Partial<Record<AgentToolName, AgentToolName>> = { install_packages: "run_code", browser_screenshot: "browser" };

/** The tools that work on files, which get the conversation's list of files (the chat's sandbox), and share_file and view_image with it. */
export const FILE_TOOL_NAMES: ToolName[] = [
  "read_file",
  "view_pdf_pages",
  "create_file",
  "edit_file",
  "create_document",
  "create_spreadsheet",
  "web_fetch",
  "run_code",
  "install_packages",
  "git",
  "share_file",
  "view_image",
  "undo_file",
  "search_workspace",
  "edit_files",
];

/** The tools an agent works in the sandbox with: with one of them it keeps task notes (update_notes), and needs a larger context window. */
export const SANDBOX_WORK_TOOLS: ToolName[] = ["run_code", "edit_file", "git"];

// Below this context window, web pages crowd out the conversation
const MIN_TOOLS_NUM_CTX = 8192;
// Below this one, an agent that works in the sandbox has its earlier steps cleared and summarised often
const MIN_SANDBOX_NUM_CTX = 16384;

/**
 * What the agents page says about the context window of an agent on Ollama
 * when it is small for the agent's tools, or null when it is not. One hint at
 * a time: the one for work in the sandbox asks for more room, so it goes first.
 * It warns only: the agent can be saved and used as it is.
 */
export function contextWindowHint(tools: AgentToolName[], numCtx: number): string | null {
  if (tools.some((tool) => SANDBOX_WORK_TOOLS.includes(tool)) && numCtx < MIN_SANDBOX_NUM_CTX) {
    return "Work in the sandbox needs room: set the context window to 32768 tokens or more, or earlier steps are cleared and summarised often.";
  }
  if (tools.length > 0 && numCtx < MIN_TOOLS_NUM_CTX) {
    return "Web pages need room: set the context window to 16384 tokens or more, or pages get cut short.";
  }
  return null;
}

/**
 * The tools whose first call shows the sandbox button (see lib/sandboxContent.ts): those that start the chat's
 * sandbox, those that write code files, which show no card to open the panel with, and update_notes for the notes tab.
 */
export const SANDBOX_TOOL_NAMES: ToolName[] = [
  "run_code",
  "install_packages",
  "web_fetch",
  "git",
  "create_file",
  "edit_file",
  "edit_files",
  "undo_file",
  "update_notes",
];

export function isAgentTool(value: unknown): value is AgentToolName {
  return typeof value === "string" && (AGENT_TOOLS as readonly string[]).includes(value);
}

/** The icon for a tool step in the chat view; tools that no longer exist get the spanner. */
export function toolIcon(name: string): ToolIcon {
  if (name === "call_subagent") return "agent";
  if (["share_file", "view_image", "undo_file", "search_workspace", "edit_files", "update_notes"].includes(name)) return "file";
  if (name === "read_run_log") return "code";
  if ((BROWSER_TOOL_NAMES as readonly string[]).includes(name) || name === "browser_click_point" || name === "load_secret") return "globe";
  return isAgentTool(name) ? AGENT_TOOL_INFO[name].icon : "spanner";
}

/**
 * The agent's tools from a request or the database: known names only, without
 * duplicates, in the order of AGENT_TOOLS. null and undefined mean none. A tool
 * that only works together with another (TOOL_REQUIRES) is dropped without it.
 */
export function validateAgentTools(
  input: unknown
): { ok: true; value: AgentToolName[] } | { ok: false; message: string } {
  if (input == null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, message: "tools must be a list of tool names" };
  // The names of tools that were replaced mean their replacements
  const names = input.map((name) => (typeof name === "string" && LEGACY_TOOL_NAMES[name]) || name);
  const unknown = names.find((name) => !isAgentTool(name));
  if (unknown !== undefined) return { ok: false, message: `Unknown tool: ${String(unknown)}` };
  const value = AGENT_TOOLS.filter((name) => names.includes(name));
  return { ok: true, value: value.filter((name) => !TOOL_REQUIRES[name] || value.includes(TOOL_REQUIRES[name])) };
}

/**
 * The secrets an agent may use, from a request: the ids of the user's
 * secrets, without duplicates. null and undefined mean none. Which of them are
 * the user's own is checked on the server.
 */
export function validateAgentSecrets(input: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
  if (input == null) return { ok: true, value: [] };
  if (!Array.isArray(input) || input.some((id) => typeof id !== "string" || !id || id.length > 64)) {
    return { ok: false, message: "secrets must be a list of secret ids" };
  }
  return { ok: true, value: [...new Set(input as string[])] };
}

// Most characters of the task notes an agent keeps (update_notes)
export const MAX_NOTES = 10_000;

// Most tool calls an agent may make for one reply (the slider on the agents page); 0 means no limit
export const DEFAULT_MAX_TOOL_CALLS = 7;
export const MAX_TOOL_CALLS_LIMIT = 50;

/** The agent's most tool calls per reply: a whole number from 0 (no limit) to 50; undefined means the default. */
export function validateMaxToolCalls(input: unknown): { ok: true; value: number } | { ok: false; message: string } {
  if (input === undefined || input === null) return { ok: true, value: DEFAULT_MAX_TOOL_CALLS };
  if (typeof input !== "number" || !Number.isInteger(input) || input < 0 || input > MAX_TOOL_CALLS_LIMIT) {
    return { ok: false, message: `maxToolCalls must be a whole number from 0 to ${MAX_TOOL_CALLS_LIMIT}` };
  }
  return { ok: true, value: input };
}

/** Which of its tools an agent can use with its base model, as returned by GET /api/agents/base-model. */
export type ToolAvailability = { name: ToolName; available: boolean; reason?: string };
