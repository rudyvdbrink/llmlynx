"use client";

import { useRef } from "react";
import { HelpIcon, RobotIcon, SpannerIcon } from "@/components/icons";
import { ToolStepIcon } from "@/components/ToolStepIcon";
import form from "@/components/Form.module.css";
import Slider from "@/components/Slider";
import {
  AGENT_TOOL_INFO, AGENT_TOOLS, CUSTOM_SUBAGENT, MAX_SUBAGENTS_LIMIT,
  MAX_TOOL_CALLS_LIMIT, SUBAGENT_LABEL, TOOL_REQUIRES, type AgentToolName,
} from "@/lib/agentTools";
import { parseBaseModel } from "@/lib/selection";
import styles from "./Agents.module.css";
import CheckRow from "./CheckRow";
import Collapsible from "./Collapsible";
import HelpDialog, { HelpList } from "./HelpDialog";
import type { useAgentEditor } from "./useAgentEditor";

const MAX_TOOL_CALLS_HELP = "After this many tool calls, the agent answers with what it has found. 0 means no limit.";

function CallLimit({ id, label, help, min, max, value, onChange, saving, off }: {
  id: string; label: string; help: string; min: number; max: number; value: number;
  onChange: (value: number) => void; saving: boolean; off: boolean;
}) {
  const controls = { min, max, value, step: 1, disabled: saving || off };
  return (
    <div className={`${styles.grid} ${off ? styles.toolLimitOff : ""}`}>
      <div className={styles.optionRow} title={help}>
        <label className={form.label} htmlFor={id}>{label}</label>
        <div className={styles.optionControls}>
          <Slider {...controls} id={id} onChange={(e) => onChange(Number(e.target.value))} />
          <input
            {...controls}
            className={form.input}
            type="number"
            aria-label={label}
            onChange={(e) => {
              const n = Math.round(e.target.valueAsNumber);
              if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
            }}
          />
        </div>
      </div>
    </div>
  );
}

export function SubagentPanel({
  agents, agentId, saving, subagents, setSubagents, maxSubagents, setMaxSubagents, toolAvailability,
}: ReturnType<typeof useAgentEditor>["subagentPanel"]) {
  const choices = [
    { id: CUSTOM_SUBAGENT, name: "Custom", detail: "Same settings", help: "Starts a fresh copy with this agent’s tools, settings and secrets." },
    ...agents.filter((agent) => agent.id !== agentId).map(({ id, name, baseModel }) => ({
      id, name, detail: parseBaseModel(baseModel)?.model, help: `Uses ${name}’s own tools, settings and secrets.`,
    })),
  ];
  const reason = toolAvailability?.find((t) => t.name === "call_subagent" && !t.available)?.reason;
  return (
    <Collapsible title={SUBAGENT_LABEL} icon={<RobotIcon />}>
      <div className={styles.collapsibleStack}>
        <div className={`${styles.toolList} ${styles.subagentList}`}>
          {choices.map(({ id, name, detail, help }) => (
            <CheckRow
              key={id}
              label={name}
              icon={<RobotIcon />}
              detail={detail}
              help={`${help} Only the task is sent. The sandbox is shared. It cannot call subagents itself.`}
              checked={subagents.includes(id)}
              onChange={(on) => setSubagents((ids) => on ? [...ids, id] : ids.filter((v) => v !== id))}
              disabled={saving}
              reason={reason}
            />
          ))}
        </div>
        <CallLimit
          id="max-subagents" label="Max subagents at once"
          help="Further subagents wait their turn. Each call counts toward the tool limit."
          min={1} max={MAX_SUBAGENTS_LIMIT} value={maxSubagents} onChange={setMaxSubagents}
          saving={saving} off={!choices.some(({ id }) => subagents.includes(id))}
        />
      </div>
    </Collapsible>
  );
}

export default function AgentToolPanel({
  provider, saving, infoLoading, tools, setTools, maxToolCalls, setMaxToolCalls, windowHint, toolAvailability, delegates,
}: ReturnType<typeof useAgentEditor>["toolPanel"]) {
  const toolsHelpRef = useRef<HTMLDialogElement | null>(null);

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

  return (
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
        <CallLimit
          id="max-tool-calls" label="Max tool calls per reply" help={MAX_TOOL_CALLS_HELP}
          min={0} max={MAX_TOOL_CALLS_LIMIT} value={maxToolCalls} onChange={setMaxToolCalls}
          saving={saving} off={!tools.length && !delegates}
        />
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
  );
}
