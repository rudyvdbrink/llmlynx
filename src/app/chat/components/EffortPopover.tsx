"use client";

import { useEffect, useRef, type RefObject } from "react";
import styles from "../Composer.module.css";
import { FoldIcon, SpannerIcon, ThinkingIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import Slider from "@/components/Slider";
import { MAX_TOOL_CALLS_LIMIT } from "@/lib/agentTools";
import { effortControl, effortLabel, validEffort, type EffortChoices, type EffortValue } from "@/lib/effort";
import type { ContextFill } from "@/lib/types";
import { ContextRing, contextShare } from "./ContextIndicator";

/** The chat's effort as the composer shows it: what its model takes, and what the user set. */
export type EffortProps = {
  choices: EffortChoices | null; // null while not known, or when the model has no such setting
  value: EffortValue | null; // null: the model's default
  onChange: (value: EffortValue) => void;
};

export type ToolLimitProps = {
  value: number | null;
  onChange: (value: number) => void;
};

// The ring in the pop-over, larger than the one in the button
const PANEL_RING = 28;
const PANEL_STROKE = 2.5;
const ICON_SIZE = 18;

const LABEL = "Context and effort";

/**
 * The ring that shows how full the model's context window is, as the button
 * that opens the effort pop-over (EffortPanel), among the composer's buttons.
 */
export function EffortButton({
  context,
  open,
  panelId,
  onToggle,
  buttonRef,
}: {
  context: ContextFill | null;
  open: boolean;
  panelId: string;
  onToggle: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={styles.composerButton}
      aria-label={LABEL}
      title={LABEL}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      onClick={onToggle}
    >
      <ContextRing share={contextShare(context)} />
    </button>
  );
}

/**
 * The pop-over of the context ring, above the composer. It shows context use,
 * the compaction action, the tool limit, and the model's effort control.
 * A press elsewhere, or Escape, closes it.
 */
export function EffortPanel({
  id,
  context,
  effort,
  toolLimit,
  canCompact,
  buttonRef,
  onClose,
  onCompact,
}: {
  id: string;
  context: ContextFill | null;
  effort: EffortProps;
  toolLimit: ToolLimitProps;
  canCompact: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>; // the button that opened it, whose presses are its own
  onClose: () => void;
  onCompact: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panelRef.current?.contains(target) && !buttonRef.current?.contains(target)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [buttonRef, onClose]);

  const { choices } = effort;
  // What the control shows: what the user set, else the model's default
  const shown = choices ? (validEffort(choices, effort.value) ?? choices.default) : null;
  const control = choices ? effortControl(choices) : null;
  const share = contextShare(context);
  const percent = Math.round((share ?? 0) * 100);
  const toolLimitLabel = toolLimit.value === null ? undefined : toolLimit.value === 0 ? "No limit" : String(toolLimit.value);
  const toolLimitHelp = toolLimit.value === null
    ? "Select an agent to set a tool call limit"
    : "Maximum tool calls per reply. Zero means no limit.";

  return (
    <div ref={panelRef} id={id} role="dialog" aria-label={LABEL} className={styles.effortPanel}>
      <div className={styles.effortHeader}>
        <button
          type="button"
          className={`${form.button} ${styles.compactButton}`}
          title="Compact conversation"
          disabled={!canCompact}
          onClick={onCompact}
        >
          <FoldIcon />
          Compact
        </button>
        <div className={styles.effortContext} title="Context window used">
          <ContextRing share={share} size={PANEL_RING} stroke={PANEL_STROKE} />
          <span className={styles.effortPercent}>{percent}% context</span>
        </div>
      </div>
      <div className={styles.effortSlider} title={toolLimitHelp}>
        <SpannerIcon size={ICON_SIZE} className={styles.effortIcon} />
        <div className={styles.effortRange}>
          <Slider
            min={0}
            max={MAX_TOOL_CALLS_LIMIT}
            step={1}
            value={toolLimit.value ?? 0}
            aria-label="Max tool calls per reply"
            aria-valuetext={toolLimitLabel}
            disabled={toolLimit.value === null}
            onChange={(e) => toolLimit.onChange(Number(e.target.value))}
          />
        </div>
        <span className={styles.effortLevel} aria-hidden="true">{toolLimitLabel}</span>
      </div>
      {choices && control === "toggle" && (
        <button
          type="button"
          role="switch"
          aria-checked={shown === true}
          aria-label="Effort"
          title="Effort"
          className={styles.effortSwitch}
          onClick={() => effort.onChange(shown !== true)}
        >
          <ThinkingIcon size={ICON_SIZE} />
          <span className={styles.effortTrack} aria-hidden="true">
            <span className={styles.effortKnob} />
          </span>
        </button>
      )}
      {choices && control === "slider" && <EffortSlider choices={choices} shown={shown} onChange={effort.onChange} />}
    </div>
  );
}

/** A slider over the model's levels, from least to most: a dot per level under it, and the name of the one it is at. */
function EffortSlider({ choices, shown, onChange }: { choices: EffortChoices; shown: EffortValue | null; onChange: (value: EffortValue) => void }) {
  const { values } = choices;
  // Where the thumb is; at the least while the model's default is not known and nothing is set
  const index = values.findIndex((v) => v === shown);
  const last = values.length - 1;
  const name = index >= 0 ? effortLabel(values[index]) : "";
  return (
    <div className={styles.effortSlider} title="Effort">
      <ThinkingIcon size={ICON_SIZE} className={styles.effortIcon} />
      <div className={styles.effortRange}>
        <Slider
          min={0}
          max={last}
          step={1}
          value={Math.max(0, index)}
          aria-label="Effort"
          aria-valuetext={name || undefined}
          onChange={(e) => onChange(values[Number(e.target.value)])}
        />
        <div className={styles.effortStops} aria-hidden="true">
          {values.map((v, i) => (
            <span key={String(v)} className={i === index ? styles.effortStopCurrent : undefined} style={{ left: `${(i / last) * 100}%` }} />
          ))}
        </div>
      </div>
      <span className={styles.effortLevel} aria-hidden="true">
        {name}
      </span>
    </div>
  );
}
