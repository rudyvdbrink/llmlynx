"use client";

import { useState } from "react";
import Link from "next/link";
import AppShell from "@/components/AppShell";
import {
  BrainIcon,
  CheckIcon,
  CloudIcon,
  KeyIcon,
  PlusIcon,
  RobotIcon,
  HouseIcon,
  SkillsIcon,
  TrashIcon,
} from "@/components/icons";
import form from "@/components/Form.module.css";
import ModelPicker from "@/components/sidebar/ModelPicker";
import { useSettingsSidebar } from "@/hooks/useSettingsSidebar";
import { DEFAULT_SELECTION, toSelection } from "@/lib/selection";
import { AGENT_TOOL_INFO } from "@/lib/agentTools";
import type { ProviderId } from "@/lib/providers";
import type { SessionUser } from "@/lib/types";
import column from "@/components/PageColumn.module.css";
import styles from "./Agents.module.css";
import CheckRow from "./CheckRow";
import Collapsible from "./Collapsible";
import OptionsPanel from "./OptionsPanel";
import SkillChips from "./SkillChips";
import AgentToolPanel, { SubagentPanel } from "./AgentToolPanel";
import { useAgentEditor } from "./useAgentEditor";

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
  const sidebar = useSettingsSidebar(initialUser, initialSelection);
  const [providerPickerOpen, setProviderPickerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const {
    agentId, agentName, setAgentName, isEditingExisting, systemPrompt, setSystemPrompt,
    saving, saved, error, onSave, onDelete,
    provider, providerLabel, providerItems, changeProvider, baseModel, pickerItems, onPickBaseModel,
    modelsLoading, modelsError, modelNotice, hasModels, hasAgents,
    shownInfo, infoLoading, opts, setOpt, resetOptions, toolAvailability, toolPanel, subagentPanel,
    skillList, skillIds, setSkillIds, secretList, secretIds, setSecretIds,
  } = useAgentEditor(initialAgentId, (id) => {
    if (sidebar.model === toSelection("agent", id)) sidebar.onChangeModel(DEFAULT_SELECTION);
  });

  return (
    <AppShell sidebar={sidebar}>
      <div className={`${column.pageColumn} ${styles.agentsArea}`}>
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
            noticeIsError={!!modelsError && !hasModels}
            emptyText="No models available"
            searchPlaceholder={hasAgents ? "Search agents and models…" : "Search models…"}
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

        <AgentToolPanel {...toolPanel} />

        <SubagentPanel {...subagentPanel} />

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
                    reason={toolPanel.tools.includes("browser") ? null : `Needs ${AGENT_TOOL_INFO.browser.label}`}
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
          onReset={resetOptions}
          disabled={saving}
        />
      </div>
    </AppShell>
  );
}
