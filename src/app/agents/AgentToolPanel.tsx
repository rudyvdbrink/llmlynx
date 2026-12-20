"use client";

import { useRef } from "react";
import { HelpIcon, SpannerIcon } from "@/components/icons";
import { ToolStepIcon } from "@/components/ToolStepIcon";
import form from "@/components/Form.module.css";
import Slider from "@/components/Slider";
import { AGENT_TOOL_INFO, AGENT_TOOLS, MAX_TOOL_CALLS_LIMIT, TOOL_REQUIRES, type AgentToolName } from "@/lib/agentTools";
import styles from "./Agents.module.css";
import CheckRow from "./CheckRow";
import Collapsible from "./Collapsible";
import HelpDialog, { HelpList } from "./HelpDialog";
import type { useAgentEditor } from "./useAgentEditor";

const MAX_TOOL_CALLS_HELP = "After this many tool calls, the agent answers with what it has found. 0 means no limit.";

export default function AgentToolPanel({
  provider, saving, infoLoading, tools, setTools, maxToolCalls, setMaxToolCalls, windowHint, toolAvailability,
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
  );
}
