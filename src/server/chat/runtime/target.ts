// What a request to a chat's model is made with: which backend and model the
// user chats with (a plain model, or an agent's base model), and everything
// that follows from it: its tools, its system prompt, its options and its
// context window. Worked out on the server, for a reply (POST /api/chat) and
// for a compaction (POST /api/conversations/:id/compact).

import { prisma } from "@/server/db/prisma";
import { allowedAgents } from "@/server/agents";
import { getDefaultSystemPrompt } from "@/server/config";
import { getApiConfig, getOllamaUrl, type ApiConfig } from "@/server/providers";
import type { Redactor } from "@/server/redact";
import { chatSecrets, type ChatSecrets } from "@/server/userSecrets";
import { agentSkills, type AgentSkill } from "@/server/skills";
import { fileTextBudget } from "@/server/files/history";
import { toFunctionTools, type ToolDefinition } from "@/server/tools/definitions";
import { toolGuidance } from "@/server/tools/guidance";
import { toolsFor } from "@/server/tools/policy";
import { ollamaOptions, REASONING_CHOICES } from "@/lib/agentSettings";
import { carriedEffort, validEffort, type EffortChoices, type EffortValue, type KeptEffort } from "@/lib/effort";
import { CUSTOM_SUBAGENT, DEFAULT_MAX_TOOL_CALLS, subagentIds } from "@/lib/agentTools";
import { PROVIDER_LABELS, type ProviderId } from "@/lib/providers";
import { normalizeSelection, parseBaseModel, parseSelection, toSelection } from "@/lib/selection";
import { UNKNOWN_WINDOW } from "../context/budget";
import { getModelInfo, usesResponsesApi, type ModelInfo } from "../providers/models";
import { askOllama, loadedWindow } from "../providers/ollama";
import { apiRequestParams, askApiModel } from "../providers/openai";
import type { RequestSetupInput } from "../persistence/setup";
import { loadView, type ViewMessage } from "../context/view";

export type Target = {
  kind: ProviderId;
  modelKey: string;
  model: string;
  systemPrompt: string | null; // null: the model gets none (plain OpenAI and OpenRouter models)
  agent: {
    settings: unknown; tools: unknown; maxToolCalls: number; secrets: unknown; skills: unknown;
    subagents: unknown; maxSubagents: number;
  } | null;
};

/** Works out which backend and model to use. Returns null if the agent is not the user's. */
export async function resolveTarget(userId: string, model: unknown, agentId: unknown): Promise<Target | null> {
  if (typeof agentId === "string" && agentId) {
    const agent = await prisma.agent.findFirst({ where: { id: agentId, userId } });
    const base = parseBaseModel(agent?.baseModel);
    if (!agent || !base) return null;
    return {
      kind: base.provider,
      modelKey: toSelection("agent", agent.id),
      model: base.model,
      systemPrompt: agent.systemPrompt?.trim() || getDefaultSystemPrompt(),
      agent,
    };
  }

  const selection = normalizeSelection(typeof model === "string" ? model : undefined);
  const { kind, value } = parseSelection(selection);
  if (kind === "agent") return null; // agents are chosen with agentId
  return {
    kind,
    modelKey: selection,
    model: value,
    systemPrompt: kind === "ollama" ? getDefaultSystemPrompt() : null,
    agent: null,
  };
}

/** Everything a request to the target's model is made with. */
export type ChatSetup = {
  target: Target;
  apiConfig: ApiConfig | null; // OpenAI and OpenRouter: the user's key
  baseUrl: string; // Ollama: the user's server
  modelInfo: ModelInfo | null;
  capabilities: string[] | null; // what an agent's base model can do; null when unknown, and for a plain chat
  tools: ToolDefinition[]; // the tools the model can call: only agents get them, see server/tools/policy.ts
  vision: boolean;
  maxToolCalls: number;
  systemPrompt: string | null;
  apiParams: Record<string, unknown> | undefined;
  ollamaParams: ReturnType<typeof ollamaOptions> | undefined;
  useResponses: boolean;
  // What the user set the chat's effort to (see lib/effort.ts), when its model takes it, and what else it
  // takes; null: the model's own default
  effort: KeptEffort | null;
  // What the tools' text budgets go by: the agent's num_ctx on Ollama, else how long the model's context is
  contextTokens: unknown;
  // The model's context window, for the budget of the conversation (see ../context/budget.ts); null for a chat on
  // Ollama without a num_ctx, which runs in the window Ollama loads the model with
  window: number | null;
  // Everything the model gets besides the conversation, which is stored with a reply
  stored: RequestSetupInput;
  // The user's secrets: what is taken out of everything the model and the chat view get, and those the agent may fill in
  secrets: ChatSecrets;
  // The skills of the agent: their names and descriptions are in the system prompt, load_skill gives their text
  skills: AgentSkill[];
  subagents: Map<string, { id: string; provider: ProviderId; readsFiles?: boolean }>;
};

/**
 * What the effort of a chat with `target` can be set to, given what is known
 * about its model (`info`); null when it has no such setting. An agent's own
 * reasoning option is what its chats use unless the user sets something else.
 */
export function effortChoicesOf(target: Pick<Target, "agent">, info: Pick<ModelInfo, "effort"> | null): EffortChoices | null {
  const choices = info?.effort ?? null;
  if (!choices || !target.agent) return choices;
  const own = validEffort(choices, (target.agent.settings as { reasoning?: unknown } | null)?.reasoning);
  return own === null ? choices : { ...choices, default: own };
}

// The chat's effort as the reasoning option of OpenAI and OpenRouter (see lib/agentSettings.ts)
const asReasoning = (effort: EffortValue): string => (effort === true ? "on" : effort === false ? "off" : effort);

// An agent's settings with the chat's effort as their reasoning option; a plain chat's settings are only that
function withEffort(settings: unknown, effort: EffortValue | null): unknown {
  if (effort === null) return settings;
  return { ...(settings && typeof settings === "object" ? settings : {}), reasoning: asReasoning(effort) };
}

/**
 * The effort a chat should get (see lib/effort.ts): the one the user `set` for
 * it, null for the model's default; without one, the first of the `kept` ones
 * that was set for a model that takes the same values.
 */
export type WantedEffort = { set?: EffortValue | null; kept?: (KeptEffort | null)[] };

function wantedEffort(choices: EffortChoices | null, { set, kept = [] }: WantedEffort): EffortValue | null {
  if (set !== undefined) return validEffort(choices, set);
  for (const one of kept) {
    const value = carriedEffort(choices, one);
    if (value !== null) return value;
  }
  return null;
}

/**
 * The setup of a chat with `target`, or why there cannot be one: the user has
 * no key for its provider. `wanted` is the effort it gets, when the model
 * takes it.
 */
export async function chatSetup(
  userId: string,
  target: Target,
  wanted: WantedEffort & { maxToolCalls?: number | null } = {}
): Promise<ChatSetup | { error: string; status: number }> {
  const { agent, kind } = target;
  const apiConfig = kind === "ollama" ? null : await getApiConfig(userId, kind);
  if (kind !== "ollama" && !apiConfig) {
    return { error: `No ${PROVIDER_LABELS[kind]} API key. Add one on the account page.`, status: 403 };
  }

  // What the model can do decides its tools, the files it takes and, on OpenAI and OpenRouter, which options
  // it gets. A plain chat on OpenAI or OpenRouter only needs how long the model's context is; one with an
  // effort set needs what its model takes
  const setsEffort = wanted.set !== undefined ? wanted.set !== null : !!wanted.kept?.some(Boolean);
  const modelInfo = agent || kind !== "ollama" || setsEffort ? await getModelInfo(userId, kind, target.model) : null;
  const capabilities = agent ? (modelInfo?.capabilities ?? null) : null;
  const secrets = await chatSecrets(userId, agent?.secrets ?? null);
  const skills = agent ? await agentSkills(userId, agent.skills) : [];
  const ids = subagentIds(agent?.subagents) ?? [];
  const subagents: ChatSetup["subagents"] = new Map();
  if (ids.includes(CUSTOM_SUBAGENT)) subagents.set(CUSTOM_SUBAGENT, { id: CUSTOM_SUBAGENT, provider: kind });
  for (const child of await allowedAgents(userId, ids)) {
    const base = parseBaseModel(child.baseModel);
    if (!base || toSelection("agent", child.id) === target.modelKey) continue;
    let name = secrets.redactor.text(child.name);
    while (subagents.has(name)) name += " (saved)";
    const readsFiles = toolsFor(child, null).some((tool) => tool.name === "read_file");
    subagents.set(name, { id: child.id, provider: base.provider, readsFiles });
  }
  const tools = toolsFor(agent, capabilities, secrets.allowed.length > 0, skills.length > 0, [...subagents.keys()]);
  const contextTokens =
    kind === "ollama" ? (agent?.settings as { num_ctx?: unknown } | undefined)?.num_ctx : (modelInfo?.contextLength ?? UNKNOWN_WINDOW);
  const maxToolCalls = agent ? wanted.maxToolCalls ?? agent.maxToolCalls : DEFAULT_MAX_TOOL_CALLS;
  const systemPrompt =
    target.systemPrompt !== null && tools.length
      ? `${target.systemPrompt}\n\n${toolGuidance(tools, maxToolCalls, secrets.allowed, skills, agent?.maxSubagents)}`
      : target.systemPrompt;
  const useResponses = !!agent && usesResponsesApi(kind, modelInfo);
  // The chat's effort: what the user set, when the model takes it. OpenAI and OpenRouter get it as the
  // reasoning option, which only knows the levels of REASONING_CHOICES
  const choices = effortChoicesOf(target, modelInfo);
  const chosen = wantedEffort(choices, wanted);
  const effort = chosen === null || kind === "ollama" || REASONING_CHOICES.includes(asReasoning(chosen)) ? chosen : null;
  const apiParams =
    kind !== "ollama" && (agent || effort !== null) ? apiRequestParams(kind, withEffort(agent?.settings, effort), modelInfo, useResponses) : undefined;
  const ollamaParams = agent && kind === "ollama" ? ollamaOptions(agent.settings) : undefined;
  // What the model gets besides the conversation, for the record: the options, with the effort as Ollama's `think`
  const options =
    kind !== "ollama" ? apiParams : ollamaParams || effort !== null ? { ...(ollamaParams ?? {}), ...(effort !== null ? { think: effort } : {}) } : undefined;
  return {
    target,
    apiConfig,
    baseUrl: kind === "ollama" ? await getOllamaUrl(userId) : "",
    modelInfo,
    capabilities,
    tools,
    vision: !!capabilities?.includes("vision"),
    maxToolCalls,
    systemPrompt,
    apiParams,
    ollamaParams,
    useResponses,
    effort: choices && effort !== null ? { value: effort, values: choices.values } : null,
    contextTokens,
    window: typeof contextTokens === "number" && contextTokens > 0 ? contextTokens : null,
    stored: {
      ...(systemPrompt !== null ? { systemPrompt: secrets.redactor.text(systemPrompt) } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(tools.length ? { tools: toFunctionTools(tools) } : {}),
    },
    secrets,
    skills,
    subagents,
  };
}

/**
 * The messages without the user's secrets: their text and their tool calls'
 * arguments. What a provider needs back (`extra`) is left as it is.
 */
export function redactView(messages: ViewMessage[], redactor: Redactor): ViewMessage[] {
  if (!redactor.active) return messages;
  return messages.map((m) =>
    m.role === "assistant"
      ? { ...m, content: redactor.text(m.content), ...(m.calls ? { calls: redactor.deep(m.calls) } : {}) }
      : { ...m, content: redactor.text(m.content) }
  );
}

export function fileOptions({ target, tools, vision, contextTokens, subagents }: ChatSetup) {
  if (!target.agent) return undefined;
  const has = (name: string) => tools.some((t) => t.name === name);
  // Keep uploaded documents available by path for delegated reading, without first inlining them.
  const readFile = has("read_file");
  const delegates = has("call_subagent");
  const reader = delegates && !readFile ? [...subagents].find(([, child]) => child.readsFiles)?.[0] : undefined;
  const textBudget = delegates && (readFile || reader) ? 0 : fileTextBudget(contextTokens);
  return { vision, textBudget, readFile, reader, viewPages: has("view_pdf_pages") };
}

/**
 * The conversation as the model of `setup` gets it, read from the database,
 * with its system prompt. Like the system prompt, it comes from the server,
 * never from the client. Without the user's secrets: also what was said before
 * a secret was saved.
 */
export async function chatView(conversationId: string, setup: ChatSetup): Promise<ViewMessage[]> {
  const { tools, systemPrompt } = setup;
  const history = await loadView(conversationId, {
    files: fileOptions(setup),
    tools: tools.map((t) => t.name),
  });
  return redactView([...(systemPrompt !== null ? [{ role: "system" as const, content: systemPrompt }] : []), ...history], setup.secrets.redactor);
}

/**
 * The context window of the chat's model, outside a reply: the one of
 * `setup`, or for a chat on Ollama without one, the window Ollama has the
 * model loaded with. Null when it is not known.
 */
export async function chatWindow(setup: ChatSetup): Promise<number | null> {
  if (setup.window) return setup.window;
  return setup.target.kind === "ollama" ? loadedWindow(setup.baseUrl, setup.target.model) : null;
}

/**
 * One request to the model of `setup` outside a reply, without tools: the
 * text it wrote. On OpenAI and OpenRouter, `saveCost` gets what it cost.
 */
export function askModel(setup: ChatSetup, view: ViewMessage[], signal: AbortSignal, saveCost: (usd: number) => Promise<void>): Promise<string> {
  const { kind, model } = setup.target;
  if (kind === "ollama") return askOllama({ baseUrl: setup.baseUrl, model, options: setup.ollamaParams, think: setup.effort?.value }, view, signal);
  return askApiModel(
    { provider: kind, model, params: setup.apiParams, useResponses: setup.useResponses },
    setup.apiConfig!,
    view,
    { signal, saveCost }
  );
}
