"use client";

import { useEffect, useState } from "react";
import styles from "./Sidebar.module.css";
import ModelPicker, { type PickerItem } from "./ModelPicker";
import { BrainIcon, CloudIcon, RobotIcon, ServerIcon } from "@/components/icons";
import { useAgentList, useAgentStatuses, useProviderModels, useProviderSettings } from "@/hooks/useModelCatalog";
import { DEFAULT_MODELS, isKeyProvider, isProviderReady, PROVIDER_LABELS, PROVIDERS } from "@/lib/providers";
import {
  normalizeSelection,
  parseBaseModel,
  parseSelection,
  shortModelName,
  toSelection,
  type SelectionKind,
} from "@/lib/selection";

// The provider dropdown lists the model providers, then the user's agents.
const KINDS: SelectionKind[] = [...PROVIDERS, "agent"];
const KIND_LABELS: Record<SelectionKind, string> = { ...PROVIDER_LABELS, agent: "Agents" };

// The model last used per provider, so switching back to a provider restores it.
const lastUsed = new Map<SelectionKind, string>();

export default function ModelSection({
  model,
  onChangeModel,
  disabled,
}: {
  // A selection string (see lib/selection.ts); plain model names are also accepted.
  model: string;
  onChangeModel: (v: string) => void;
  disabled?: boolean;
}) {
  const value = normalizeSelection(model);
  const current = parseSelection(value);
  const isAgent = current.kind === "agent";

  const settings = useProviderSettings();
  const [agents] = useAgentList();
  const { statuses, refresh: refreshStatuses } = useAgentStatuses();
  const { models, loading, error } = useProviderModels(current.kind === "agent" ? null : current.kind);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [kindOpen, setKindOpen] = useState(false);

  // A provider that was down may be back by the time the user opens the list
  useEffect(() => {
    if (pickerOpen && isAgent) refreshStatuses();
  }, [pickerOpen, isAgent, refreshStatuses]);

  function unavailableReason(kind: SelectionKind): string | null {
    if (kind === "agent") return agents.length > 0 ? null : "None yet";
    // Until the settings have loaded, every provider is offered.
    return !settings || isProviderReady(settings, kind) ? null : "No API key";
  }

  const kinds: PickerItem[] = KINDS.map((kind) => {
    const reason = kind === current.kind ? null : unavailableReason(kind);
    return { value: kind, label: KIND_LABELS[kind], detail: reason ?? undefined, disabled: !!reason };
  });

  function changeKind(kind: SelectionKind) {
    if (kind === current.kind) return;
    lastUsed.set(current.kind, current.value);
    const firstAgent = agents.find((a) => !statuses[a.id]?.unavailable) ?? agents[0];
    const next = lastUsed.get(kind) ?? (kind === "agent" ? firstAgent?.id : DEFAULT_MODELS[kind]);
    if (!next) return;
    onChangeModel(toSelection(kind, next));
    setPickerOpen(true);
  }

  const items: PickerItem[] = isAgent
    ? agents.map((a) => {
        const status = statuses[a.id];
        const until = status?.expiresOn ? `until ${status.expiresOn}` : null;
        const base = parseBaseModel(a.baseModel);
        return {
          value: a.id,
          label: a.name,
          detail: status?.unavailable ?? until ?? (base ? shortModelName(base.model) : undefined),
          disabled: !!status?.unavailable,
          external: !!base && isKeyProvider(base.provider),
          group: base ? PROVIDER_LABELS[base.provider] : undefined,
          fullName: base?.model,
        };
      })
    : models.map((m) => ({ value: m, label: shortModelName(m), external: current.kind !== "ollama", fullName: m }));

  // The current selection stays visible even when it is not in the list
  // (still loading, an uninstalled model, or a deleted agent).
  const valueLabel = isAgent
    ? (agents.find((a) => a.id === current.value)?.name ?? "Unknown agent")
    : shortModelName(current.value);

  // When Ollama cannot be reached, the list holds common model names instead.
  const notice = error && models.length > 0 ? `${error}. Showing common models.` : error;

  // A conversation can reopen with an agent that cannot be used now
  const currentProblem = isAgent ? statuses[current.value]?.unavailable : null;

  // The user's own server, an outside provider, or the agents
  const KindIcon = isAgent ? RobotIcon : current.kind === "ollama" ? ServerIcon : CloudIcon;

  return (
    <div className={styles.modelBlock}>
      <ModelPicker
        icon={<KindIcon className={styles.rowIcon} />}
        triggerClassName={styles.rowSelect}
        label="Provider"
        items={kinds}
        value={current.kind}
        valueLabel={KIND_LABELS[current.kind]}
        open={kindOpen}
        onOpenChange={setKindOpen}
        onPick={(picked) => changeKind(picked as SelectionKind)}
        disabled={disabled}
      />
      <ModelPicker
        icon={<BrainIcon className={styles.rowIcon} />}
        triggerClassName={styles.rowSelect}
        label={isAgent ? "Agent" : "Model"}
        items={items}
        value={current.value}
        valueLabel={valueLabel}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onPick={(picked) => onChangeModel(toSelection(current.kind, picked))}
        loading={loading}
        notice={notice}
        noticeIsError={!!error && models.length === 0}
        emptyText={isAgent ? "No agents yet" : "No models available"}
        searchPlaceholder={isAgent ? "Search agents…" : "Search models…"}
        disabled={disabled}
      />
      {currentProblem && (
        <p className={`${styles.pickerNote} ${styles.pickerNoteError}`} role="status">
          This agent cannot be used now: {currentProblem}.
        </p>
      )}
    </div>
  );
}
