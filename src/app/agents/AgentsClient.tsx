"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import {
  BrainIcon,
  CheckIcon,
  CloudIcon,
  HelpIcon,
  KeyIcon,
  PlusIcon,
  RobotIcon,
  HouseIcon,
  SkillsIcon,
  SpannerIcon,
  TrashIcon,
} from "@/components/icons";
import form from "@/components/Form.module.css";
import Slider from "@/components/Slider";
import ModelPicker, { type PickerItem } from "@/components/sidebar/ModelPicker";
import { useConversationList } from "@/hooks/useConversationList";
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
  AGENT_TOOL_INFO,
  AGENT_TOOLS,
  DEFAULT_MAX_TOOL_CALLS,
  contextWindowHint,
  MAX_TOOL_CALLS_LIMIT,
  TOOL_REQUIRES,
  validateAgentSecrets,
  validateAgentTools,
  validateMaxToolCalls,
  type AgentToolName,
} from "@/lib/agentTools";
import { DEFAULT_MODELS, hasModel, isProviderReady, PROVIDER_LABELS, PROVIDERS, type ProviderId } from "@/lib/providers";
import { DEFAULT_SELECTION, parseBaseModel, toSelection } from "@/lib/selection";
import { validateAgentSkills } from "@/lib/skills";
import type { AgentSummary, SecretSummary, SessionUser } from "@/lib/types";
import chatStyles from "../chat/Chat.module.css";
import styles from "./Agents.module.css";
import CheckRow from "./CheckRow";
import Collapsible from "./Collapsible";
import HelpDialog, { HelpList } from "./HelpDialog";
import OptionsPanel from "./OptionsPanel";
import SkillChips from "./SkillChips";
import { useBaseModelInfo } from "./useBaseModelInfo";
import { ToolStepIcon } from "../chat/components/ToolLine";

const MAX_TOOL_CALLS_HELP = "After this many tool calls, the agent answers with what it has found. 0 means no limit.";

// In the base model list, entries for agents are selections of agents, so they
// cannot be mistaken for a model. This one starts a new agent.
const NEW_AGENT = toSelection("agent", "new");
const AGENT_PREFIX = toSelection("agent", "");


// How long the check mark stays after saving
const SAVED_MS = 1500;

// Each kind of provider keeps its own values, so trying another provider loses nothing
const newOptions = (): Record<OptionFamily, AgentSettings> => ({ ollama: DEFAULT_SETTINGS.ollama, api: DEFAULT_SETTINGS.api });

export default function AgentsClient({
  initialUser,
  initialSelection,
  initialAgentId,
}: {
  initialUser: SessionUser;
  initialSelection: string | null;
  // The agent to open, such as when the user comes back from the skills page
  initialAgentId: string | null;
}) {
  const router = useRouter();

  // Sidebar state (auth ensured by server)
  const conversationList = useConversationList();
  const [sidebarSelection, setSidebarSelection] = useState(initialSelection ?? DEFAULT_SELECTION);
  const goToChat = () => router.push("/chat");
  const openInChat = (id: string) => router.push(`/chat?conversation=${encodeURIComponent(id)}`);

  // Agent form state (UI)
  const [agents] = useAgentList();
  const { statuses } = useAgentStatuses();
  const providerSettings = useProviderSettings();
  // Set while editing a saved agent; null while creating a new one.
  const [agentId, setAgentId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("");
  const [provider, setProvider] = useState<ProviderId>("ollama");
  const [modelPick, setModelPick] = useState(DEFAULT_MODELS.ollama);
  const [providerPickerOpen, setProviderPickerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const toolsHelpRef = useRef<HTMLDialogElement | null>(null);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [opts, setOpts] = useState(newOptions);
  // Tools are off until the user checks them
  const [tools, setTools] = useState<AgentToolName[]>([]);
  // Says so when the context window is small for the agent's tools
  const windowHint = provider === "ollama" ? contextWindowHint(tools, Number(opts.ollama.num_ctx ?? 0)) : null;
  const [maxToolCalls, setMaxToolCalls] = useState(DEFAULT_MAX_TOOL_CALLS);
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

  // A tool that only works together with another goes off with it
  function toggleTool(name: AgentToolName, on: boolean) {
    setTools((prev) => {
      const next = AGENT_TOOLS.filter((t) => (t === name ? on : prev.includes(t)));
      return next.filter((t) => !TOOL_REQUIRES[t] || next.includes(TOOL_REQUIRES[t]));
    });
  }

  // Select all: every tool the base model can use, or none when they are all on already
  const usableTools = AGENT_TOOLS.filter((name) => !toolAvailability?.some((t) => t.name === name && !t.available));
  const allToolsOn = usableTools.length > 0 && usableTools.every((name) => tools.includes(name));

  function setOpt(optionsFamily: OptionFamily, key: string, value: OptionValue | undefined) {
    if (optionsFamily === "ollama" && key === "num_ctx") setNumCtxAuto(false);
    setOpts((prev) => {
      const next = { ...prev[optionsFamily] };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return { ...prev, [optionsFamily]: next };
    });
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
      if (sidebarSelection === toSelection("agent", agentId)) setSidebarSelection(DEFAULT_SELECTION);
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

  return (
    <AppShell
      sidebar={{
        user: initialUser,
        model: sidebarSelection,
        onChangeModel: setSidebarSelection,
        modelDisabled: false,
        conversationList,
        activeConversationId: null,
        onNewConversation: goToChat,
        onOpenConversation: openInChat,
      }}
    >
      <div className={`${chatStyles.chatArea} ${styles.agentsArea}`}>
        <section className={styles.headerRow}>
          <span className={form.withIcon} title="Agent name">
            <RobotIcon />
            <input
              className={form.input}
              type="text"
              aria-label="Agent name"
              placeholder="Agent name"
              value={agentName}
              onChange={(e) => setAgentName(e.target.value)}
              disabled={saving}
            />
          </span>

          <ModelPicker
            look="field"
            icon={provider === "ollama" ? <HouseIcon /> : <CloudIcon />}
            label="Provider"
            items={providerItems}
            value={provider}
            valueLabel={providerLabel}
            open={providerPickerOpen}
            onOpenChange={setProviderPickerOpen}
            onPick={(picked) => picked !== provider && changeProvider(picked as ProviderId)}
            disabled={saving}
          />

          <ModelPicker
            look="field"
            icon={<BrainIcon />}
            label="Base model"
            items={pickerItems}
            value={baseModel}
            valueLabel={baseModel || "No model selected"}
            open={modelPickerOpen}
            onOpenChange={setModelPickerOpen}
            onPick={onPickBaseModel}
            loading={modelsLoading}
            notice={modelsError}
            noticeIsError={!!modelsError && models.length === 0}
            emptyText="No models available"
            searchPlaceholder={providerAgents.length > 0 ? "Search agents and models…" : "Search models…"}
            disabled={saving}
            // The agents come first, out of sight above the current model otherwise
            openAtTop={!!pickerItems[0]?.group}
          />

          <div className={styles.actionsBlock}>
            {saved && (
              <span className={styles.savedMark} role="status" aria-label={isEditingExisting ? "Agent saved" : "Saved"}>
                <CheckIcon size={18} />
              </span>
            )}
            {isEditingExisting && (
              <button
                type="button"
                className={`${form.button} ${form.quiet} ${form.danger} ${form.icon}`}
                onClick={onDelete}
                disabled={saving}
                title="Delete this agent"
                aria-label="Delete this agent"
              >
                <TrashIcon />
              </button>
            )}
            <button
              type="button"
              className={`${form.button} ${form.primary}`}
              onClick={onSave}
              disabled={saving}
              title={isEditingExisting ? "Update this agent" : "Create a new agent"}
            >
              {saving ? (isEditingExisting ? "Updating..." : "Saving...") : isEditingExisting ? "Update" : "Save agent"}
            </button>
          </div>
        </section>
        {/* Always takes room, so that a notice or an error does not move the page */}
        <p
          className={`${styles.modelNotice} ${error ? styles.modelNoticeError : ""}`}
          role={error || modelNotice ? "status" : undefined}
        >
          {error ?? modelNotice}
        </p>

        <section className={styles.section}>
          <label className={form.label} htmlFor="system-prompt">
            System prompt
          </label>
          <textarea
            id="system-prompt"
            className={form.textarea}
            rows={8}
            placeholder="How should this agent behave?"
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            disabled={saving}
          />
        </section>

        <Collapsible title="Tools" icon={<SpannerIcon />}>
          <div className={styles.collapsibleStack}>
            <div className={`${styles.toolList} ${infoLoading ? styles.toolListLoading : ""}`}>
              <div className={styles.toolListHead}>
                <CheckRow
                  label="Select all"
                  checked={allToolsOn}
                  onChange={() => setTools(allToolsOn ? [] : usableTools)}
                  disabled={saving || usableTools.length === 0}
                />
                <button
                  type="button"
                  className={`${form.button} ${form.quiet} ${form.icon}`}
                  onClick={() => toolsHelpRef.current?.showModal()}
                  title="What the tools do"
                  aria-label="What the tools do"
                >
                  <HelpIcon />
                </button>
              </div>
              {AGENT_TOOLS.map((name) => {
                const toolInfo = AGENT_TOOL_INFO[name];
                const required = TOOL_REQUIRES[name];
                const unavailable =
                  toolAvailability?.find((t) => t.name === name && !t.available) ??
                  (required && !tools.includes(required) ? { reason: `Needs ${AGENT_TOOL_INFO[required].label}` } : undefined);
                return (
                  <CheckRow
                    key={name}
                    label={toolInfo.label}
                    icon={<ToolStepIcon icon={toolInfo.icon} />}
                    help={toolInfo.help}
                    reason={unavailable && (unavailable.reason ?? "Not available")}
                    checked={tools.includes(name)}
                    onChange={(on) => toggleTool(name, on)}
                    disabled={saving}
                  />
                );
              })}
            </div>
            <div className={`${styles.grid} ${tools.length === 0 ? styles.toolLimitOff : ""}`}>
              <div className={styles.optionRow} title={MAX_TOOL_CALLS_HELP}>
                <label className={form.label} htmlFor="max-tool-calls">
                  Max tool calls per reply
                </label>
                <div className={styles.optionControls}>
                  <Slider
                    id="max-tool-calls"
                    min={0}
                    max={MAX_TOOL_CALLS_LIMIT}
                    step={1}
                    value={maxToolCalls}
                    onChange={(e) => setMaxToolCalls(Number(e.target.value))}
                    disabled={saving || tools.length === 0}
                  />
                  <input
                    className={form.input}
                    type="number"
                    min={0}
                    max={MAX_TOOL_CALLS_LIMIT}
                    step={1}
                    value={maxToolCalls}
                    aria-label="Max tool calls per reply"
                    onChange={(e) => {
                      // Typed values are kept within the slider's range; a cleared box keeps the last value
                      const n = Math.round(Number(e.target.value));
                      if (e.target.value !== "" && Number.isFinite(n)) {
                        setMaxToolCalls(Math.min(MAX_TOOL_CALLS_LIMIT, Math.max(0, n)));
                      }
                    }}
                    disabled={saving || tools.length === 0}
                  />
                </div>
              </div>
            </div>
            {windowHint && <p className={styles.toolHint}>{windowHint}</p>}
          </div>
          <HelpDialog dialogRef={toolsHelpRef} title="Tools">
            <p className={styles.helpText}>
              A tool can only be checked when the base model can use it.
              {provider !== "ollama" && " Web pages the agent reads are sent to the provider, like the rest of the chat."}
            </p>
            <HelpList
              items={[
                ...AGENT_TOOLS.map((name) => ({ term: AGENT_TOOL_INFO[name].label, text: AGENT_TOOL_INFO[name].help })),
                { term: "Max tool calls per reply", text: MAX_TOOL_CALLS_HELP },
              ]}
            />
          </HelpDialog>
        </Collapsible>

        <Collapsible title="Skills" icon={<SkillsIcon />}>
          <div className={styles.collapsibleStack}>
            {skillList?.length === 0 && (
              <p className={styles.emptyNote}>No skills yet. A skill is instructions this agent loads when a task calls for them.</p>
            )}
            {!!skillList?.length && (
              <div className={`${styles.skillsBody} ${infoLoading ? styles.toolListLoading : ""}`}>
                <SkillChips
                  skills={skillList}
                  selectedIds={skillIds}
                  onSelect={(id, on) => setSkillIds((prev) => (on ? [...prev, id] : prev.filter((other) => other !== id)))}
                  // Loaded with a tool call: the base model must be able to call tools
                  unavailable={toolAvailability?.find((t) => t.name === "load_skill" && !t.available)?.reason ?? null}
                  disabled={saving}
                  editHref={(id) =>
                    `/skills?skill=${encodeURIComponent(id)}${agentId ? `&agent=${encodeURIComponent(agentId)}` : ""}`
                  }
                />
              </div>
            )}
            <div>
              <Link
                href={agentId ? `/skills?agent=${encodeURIComponent(agentId)}` : "/skills"}
                className={`${form.button} ${form.quiet}`}
              >
                <PlusIcon />
                New skill
              </Link>
            </div>
          </div>
        </Collapsible>

        <Collapsible title="Secrets" icon={<KeyIcon />}>
          <div className={styles.collapsibleStack}>
            {secretList?.length === 0 && (
              <p className={styles.emptyNote}>No secrets yet. A secret is a value this agent fills into web pages, such as a login.</p>
            )}
            {!!secretList?.length && (
              <div className={styles.toolList}>
                {secretList.map((secret) => (
                  <CheckRow
                    key={secret.id}
                    label={secret.handle}
                    mono
                    help={secret.description || undefined}
                    detail={secret.description}
                    // Secrets are filled into the pages the agent browses
                    reason={tools.includes("browser") ? null : `Needs ${AGENT_TOOL_INFO.browser.label}`}
                    checked={secretIds.includes(secret.id)}
                    onChange={(on) =>
                      setSecretIds((prev) => (on ? [...prev, secret.id] : prev.filter((id) => id !== secret.id)))
                    }
                    disabled={saving}
                  />
                ))}
              </div>
            )}
            <div>
              <Link href="/secrets" className={`${form.button} ${form.quiet}`}>
                <PlusIcon />
                New secret
              </Link>
            </div>
          </div>
        </Collapsible>

        <OptionsPanel
          provider={provider}
          model={baseModel}
          shown={shownInfo}
          loading={infoLoading}
          values={opts}
          onChange={setOpt}
          onReset={(optionsFamily) => {
            const defaults =
              optionsFamily === "ollama"
                ? { ...DEFAULT_SETTINGS.ollama, num_ctx: defaultContextWindow(info?.contextLength) }
                : DEFAULT_SETTINGS[optionsFamily];
            setOpts((prev) => ({ ...prev, [optionsFamily]: defaults }));
            if (optionsFamily === "ollama") setNumCtxAuto(true);
            setError(null);
          }}
          disabled={saving}
        />
      </div>
    </AppShell>
  );
}
