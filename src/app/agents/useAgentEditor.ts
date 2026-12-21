"use client";

import { useEffect, useRef, useState } from "react";
import type { PickerItem } from "@/components/sidebar/ModelPicker";
import { useSkillList } from "@/hooks/useSkillList";
import {
  notifyAgentsChanged,
  useAgentList,
  useAgentStatuses,
  useProviderModels,
  useProviderSettings,
} from "@/hooks/useModelCatalog";
import {
  DEFAULT_SETTINGS,
  defaultContextWindow,
  optionFamily,
  type AgentSettings,
  type OptionFamily,
  type OptionValue,
} from "@/lib/agentSettings";
import {
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_SUBAGENTS,
  subagentIds,
  validMaxSubagents,
  contextWindowHint,
  validateAgentSecrets,
  validateAgentTools,
  validateMaxToolCalls,
  type AgentToolName,
} from "@/lib/agentTools";
import { DEFAULT_MODELS, hasModel, isProviderReady, PROVIDER_LABELS, PROVIDERS, type ProviderId } from "@/lib/providers";
import { parseBaseModel, toSelection } from "@/lib/selection";
import { validateAgentSkills } from "@/lib/skills";
import type { AgentSummary, SecretSummary } from "@/lib/types";
import { useBaseModelInfo } from "./useBaseModelInfo";

// In the base model list, entries for agents are selections of agents, so they
// cannot be mistaken for a model. This one starts a new agent.
const NEW_AGENT = toSelection("agent", "new");
const AGENT_PREFIX = toSelection("agent", "");

// How long the check mark stays after saving
const SAVED_MS = 1500;

// Each kind of provider keeps its own values, so trying another provider loses nothing
const newOptions = (): Record<OptionFamily, AgentSettings> => ({ ollama: DEFAULT_SETTINGS.ollama, api: DEFAULT_SETTINGS.api });

export function useAgentEditor(initialAgentId: string | null, onDeleted: (id: string) => void) {
  const [agents] = useAgentList();
  const { statuses } = useAgentStatuses();
  const providerSettings = useProviderSettings();
  // Set while editing a saved agent; null while creating a new one.
  const [agentId, setAgentId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("");
  const [provider, setProvider] = useState<ProviderId>("ollama");
  const [modelPick, setModelPick] = useState(DEFAULT_MODELS.ollama);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [opts, setOpts] = useState(newOptions);
  // Tools are off until the user checks them
  const [tools, setTools] = useState<AgentToolName[]>([]);
  // Says so when the context window is small for the agent's tools
  const windowHint = provider === "ollama" ? contextWindowHint(tools, Number(opts.ollama.num_ctx ?? 0)) : null;
  const [maxToolCalls, setMaxToolCalls] = useState(DEFAULT_MAX_TOOL_CALLS);
  const [subagents, setSubagents] = useState<string[]>([]);
  const [maxSubagents, setMaxSubagents] = useState(DEFAULT_MAX_SUBAGENTS);
  // The user's secrets (null until they are in), and the ids of those the agent may use; none until checked
  const [secretList, setSecretList] = useState<SecretSummary[] | null>(null);
  const [secretIds, setSecretIds] = useState<string[]>([]);
  // The user's skills (null until they are in), and the ids of the agent's; none until checked
  const skillList = useSkillList();
  const [skillIds, setSkillIds] = useState<string[]>([]);
  // Whether the Ollama context window is the base model's default (half of what it supports), which
  // follows the model when it changes, or a value the user set
  const [numCtxAuto, setNumCtxAuto] = useState(true);
  // A saved agent that was just opened: whether its context window is its model's default is known
  // once what that model supports is in
  const [loadedNumCtx, setLoadedNumCtx] = useState<{ selection: string; value: unknown } | null>(null);

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The model last picked per provider, so switching back restores it
  const lastModelRef = useRef<Partial<Record<ProviderId, string>>>({});

  const { models, expiries, loading: modelsLoading, error: modelsError } = useProviderModels(provider);

  // The default model may not be on offer; for a new agent, fall back to the first one that is.
  const baseModel = !agentId && models.length > 0 && !hasModel(provider, models, modelPick) ? models[0] : modelPick;
  const selection = toSelection(provider, baseModel);

  const { shown: shownInfo, loading: infoLoading, info } = useBaseModelInfo(selection);
  const toolAvailability = shownInfo?.info?.tools ?? null;
  const family = optionFamily(provider);

  const providerLabel = PROVIDER_LABELS[provider];
  const modelGone = !!agentId && !modelsLoading && !modelsError && !hasModel(provider, models, baseModel);
  const expiresOn = expiries[baseModel];
  const modelNotice = modelsError
    ? models.length > 0
      ? `${modelsError}. Showing common models.`
      : modelsError
    : modelGone
      ? `${baseModel} ${provider === "ollama" ? "is not on your Ollama server" : `is no longer available on ${providerLabel}`}. Pick another model; the rest of this agent stays as it is.`
      : expiresOn
        ? `${providerLabel} retires ${baseModel} on ${expiresOn}. Pick another model before then to keep this agent working.`
        : null;

  // The context window follows the base model while the user has not set it
  const numCtx = opts.ollama.num_ctx;
  useEffect(() => {
    if (family !== "ollama" || infoLoading) return;
    const fallback = defaultContextWindow(info?.contextLength);
    if (loadedNumCtx) {
      if (loadedNumCtx.selection !== selection) return;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- known only once the model's info is in
      setLoadedNumCtx(null);
      setNumCtxAuto(loadedNumCtx.value === fallback);
      return;
    }
    if (numCtxAuto && numCtx !== fallback) setOpts((prev) => ({ ...prev, ollama: { ...prev.ollama, num_ctx: fallback } }));
  }, [family, infoLoading, info, selection, loadedNumCtx, numCtxAuto, numCtx]);

  // The user's secrets, to choose from
  useEffect(() => {
    let live = true;
    fetch("/api/secrets")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (live) setSecretList(Array.isArray(data?.secrets) ? data.secrets : []);
      })
      .catch(() => {
        if (live) setSecretList([]);
      });
    return () => {
      live = false;
    };
  }, []);

  // The check mark after saving goes away by itself
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), SAVED_MS);
    return () => clearTimeout(timer);
  }, [saved]);

  function setOpt(optionsFamily: OptionFamily, key: string, value: OptionValue | undefined) {
    if (optionsFamily === "ollama" && key === "num_ctx") setNumCtxAuto(false);
    setOpts((prev) => {
      const next = { ...prev[optionsFamily] };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return { ...prev, [optionsFamily]: next };
    });
  }

  function resetOptions(optionsFamily: OptionFamily) {
    const defaults =
      optionsFamily === "ollama"
        ? { ...DEFAULT_SETTINGS.ollama, num_ctx: defaultContextWindow(info?.contextLength) }
        : DEFAULT_SETTINGS[optionsFamily];
    setOpts((prev) => ({ ...prev, [optionsFamily]: defaults }));
    if (optionsFamily === "ollama") setNumCtxAuto(true);
    setError(null);
  }

  function changeProvider(next: ProviderId) {
    lastModelRef.current[provider] = baseModel;
    setProvider(next);
    setModelPick(lastModelRef.current[next] ?? DEFAULT_MODELS[next]);
  }

  // Keeps the provider and model: only what makes up the agent is cleared
  function startNewAgent() {
    setAgentId(null);
    setAgentName("");
    setSystemPrompt("");
    setOpts(newOptions());
    setNumCtxAuto(true);
    setLoadedNumCtx(null);
    setTools([]);
    setMaxToolCalls(DEFAULT_MAX_TOOL_CALLS);
    setSubagents([]);
    setMaxSubagents(DEFAULT_MAX_SUBAGENTS);
    setSecretIds([]);
    setSkillIds([]);
  }

  async function loadAgent(id: string) {
    try {
      const res = await fetch(`/api/agents/${id}`);
      if (!res.ok) throw new Error("Failed to load agent");
      const data = await res.json();
      const a = data?.agent;
      const base = parseBaseModel(a?.baseModel);
      if (!a || !base) throw new Error("Invalid agent payload");
      const savedFamily = optionFamily(base.provider);
      setAgentId(id);
      setAgentName(a.name ?? "");
      setProvider(base.provider);
      setModelPick(base.model);
      setSystemPrompt(a.systemPrompt ?? "");
      setOpts({
        ...newOptions(),
        [savedFamily]: { ...DEFAULT_SETTINGS[savedFamily], ...(a.settings as AgentSettings) },
      });
      // A saved agent keeps its context window; it follows a new base model only when it is its model's default
      setNumCtxAuto(false);
      setLoadedNumCtx(
        savedFamily === "ollama" ? { selection: toSelection(base.provider, base.model), value: (a.settings as AgentSettings)?.num_ctx } : null
      );
      const savedTools = validateAgentTools(a.tools);
      setTools(savedTools.ok ? savedTools.value : []);
      const savedMax = validateMaxToolCalls(a.maxToolCalls);
      setMaxToolCalls(savedMax.ok ? savedMax.value : DEFAULT_MAX_TOOL_CALLS);
      setSubagents(subagentIds(a.subagents) ?? []);
      setMaxSubagents(validMaxSubagents(a.maxSubagents) ? a.maxSubagents : DEFAULT_MAX_SUBAGENTS);
      const savedSecrets = validateAgentSecrets(a.secrets);
      setSecretIds(savedSecrets.ok ? savedSecrets.value : []);
      const savedSkills = validateAgentSkills(a.skills);
      setSkillIds(savedSkills.ok ? savedSkills.value : []);
    } catch (err) {
      setError((err as Error)?.message || "Failed to load agent");
    }
  }

  // The agent the page was opened for, such as from the skills page; the address does not keep it
  useEffect(() => {
    if (!initialAgentId) return;
    window.history.replaceState(null, "", "/agents");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address is the external system this follows
    void loadAgent(initialAgentId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the page opens
  }, []);

  function onPickBaseModel(value: string) {
    setError(null);
    if (value === NEW_AGENT) startNewAgent();
    else if (value.startsWith(AGENT_PREFIX)) loadAgent(value.slice(AGENT_PREFIX.length));
    // While editing an agent, another model is that agent's new base model
    else setModelPick(value);
  }

  const isEditingExisting = !!agentId;

  // What the model does not take is left out; while that is not known, all is kept.
  function settingsToSave(): AgentSettings {
    const settings = opts[family];
    if (family !== "api" || !info?.options) return settings;
    const { options, reasoning } = info;
    return Object.fromEntries(
      Object.entries(settings).filter(
        ([key, value]) => options.includes(key) && (key !== "reasoning" || !!reasoning?.includes(String(value)))
      )
    );
  }

  // Sends the form to the API. Returns the saved agent; throws with what went wrong.
  async function submitAgent(url: string, method: "POST" | "PATCH", failLabel: string) {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: agentName.trim(),
        baseModel: selection,
        systemPrompt,
        settings: settingsToSave(),
        tools,
        maxToolCalls,
        subagents,
        maxSubagents,
        secrets: secretIds,
        skills: skillIds,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.message || `${failLabel} failed (${res.status})`);
    return data?.agent as AgentSummary | undefined;
  }

  async function onSave() {
    setError(null);
    setSaved(false);
    if (!agentName.trim()) {
      setError("Please enter an agent name.");
      return;
    }
    if (!baseModel.trim()) {
      setError("Please select a base model.");
      return;
    }

    setSaving(true);
    try {
      const agent = isEditingExisting
        ? await submitAgent(`/api/agents/${agentId}`, "PATCH", "Update")
        : await submitAgent("/api/agents", "POST", "Save");
      // Switch to editing the newly-created agent
      if (!isEditingExisting && agent?.id) {
        setModelPick(baseModel);
        setAgentId(agent.id);
      }
      notifyAgentsChanged();
      setSaved(true);
    } catch (e) {
      setError((e as Error)?.message || "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  async function onDelete() {
    if (!agentId) return;
    setError(null);
    setSaved(false);
    const ok = window.confirm(`Delete the agent "${agentName.trim()}"? This cannot be undone. Its conversations stay.`);
    if (!ok) return;

    setSaving(true);
    try {
      const res = await fetch(`/api/agents/${agentId}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`Delete failed (${res.status})`);
      onDeleted(agentId);
      startNewAgent();
      notifyAgentsChanged();
    } catch (e) {
      setError((e as Error)?.message || "Delete failed.");
    } finally {
      setSaving(false);
    }
  }

  // The provider's agents come first in the base model list; picking one opens it.
  const providerAgents = agents.filter((a) => parseBaseModel(a.baseModel)?.provider === provider);
  const modelItems: PickerItem[] = models.map((m) => ({
    value: m,
    label: m,
    detail: expiries[m] ? `until ${expiries[m]}` : undefined,
  }));
  const pickerItems: PickerItem[] =
    providerAgents.length === 0 && !isEditingExisting
      ? modelItems
      : [
          ...(isEditingExisting ? [{ value: NEW_AGENT, label: "New agent", group: "Agents" }] : []),
          ...providerAgents.map((a) => ({
            value: toSelection("agent", a.id),
            label: a.name,
            detail: statuses[a.id]?.unavailable ?? parseBaseModel(a.baseModel)?.model,
            group: "Agents",
          })),
          ...modelItems.map((item) => ({ ...item, group: "Base models" })),
        ];

  const providerItems: PickerItem[] = PROVIDERS.map((p) => {
    const noKey = !!providerSettings && !isProviderReady(providerSettings, p);
    // Agents on a provider without a key must stay reachable, to fix or delete them
    const hasAgents = agents.some((a) => parseBaseModel(a.baseModel)?.provider === p);
    return {
      value: p,
      label: PROVIDER_LABELS[p],
      detail: noKey ? "No API key" : undefined,
      disabled: noKey && !hasAgents && p !== provider,
    };
  });

  return {
    agentId, agentName, setAgentName, isEditingExisting, systemPrompt, setSystemPrompt,
    saving, saved, error, onSave, onDelete,
    provider, providerLabel, providerItems, changeProvider, baseModel, pickerItems, onPickBaseModel,
    modelsLoading, modelsError, modelNotice, hasModels: models.length > 0, hasAgents: providerAgents.length > 0,
    shownInfo, infoLoading, opts, setOpt, resetOptions, toolAvailability,
    skillList, skillIds, setSkillIds, secretList, secretIds, setSecretIds,
    toolPanel: { provider, saving, infoLoading, tools, setTools, maxToolCalls, setMaxToolCalls, windowHint, toolAvailability, delegates: !!subagents.length },
    subagentPanel: { agents, agentId, saving, subagents, setSubagents, maxSubagents, setMaxSubagents, toolAvailability },
  };
}
