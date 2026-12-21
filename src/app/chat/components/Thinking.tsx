"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import styles from "../Timeline.module.css";
import chatStyles from "../Chat.module.css";
import messagesStyles from "../Messages.module.css";
import { ChevronRightIcon, WarningIcon } from "@/components/icons";
import CheckpointMarker from "./CheckpointMarker";
import ReasoningText from "./ReasoningText";
import { ToolStepIcon } from "@/components/ToolStepIcon";
import ToolLine from "./ToolLine";
import type { ReplyStatus, ToolStep, TraceItem } from "@/lib/types";

const LABELS: Record<ReplyStatus, string> = {
  reading: "Reading files…",
  loading: "Loading model…",
  thinking: "Thinking…",
  compacting: "Summarising earlier steps to save room…",
};

// How long the scrollbar stays visible after the user stops scrolling
const SCROLLBAR_MS = 1000;

// The reply waits for the user's choice about this step: its result, or whether its code may run (see ToolLine.tsx)
const isAsking = (item: TraceItem): boolean =>
  item.kind === "tool" &&
  (!!item.step.subagent?.trace.some(isAsking) ||
    (!!item.step.pauseId &&
      ((!!item.step.security && !item.step.security.decision) || (!!item.step.approval && !item.step.approval.decision))));

// A running step shows in the status line, unless it asks the user something: then it is in the trace
const isRunning = (item: TraceItem): item is { kind: "tool"; step: ToolStep } =>
  item.kind === "tool" && !item.step.subagent && item.step.state === "running" && !isAsking(item);

function toolPath(trace: TraceItem[], id: string): string[] | null {
  for (const item of trace) {
    if (item.kind !== "tool") continue;
    if (item.step.id === id) return [];
    const child = item.step.subagent;
    if (!child) continue;
    const path = toolPath(child.trace, id);
    if (path) return [child.runId, ...path];
  }
  return null;
}

const agentLabel = (label: string) => label === "custom" ? "Custom" : label;

function activity(step: ToolStep) {
  if (step.state === "error") return "Failed";
  if (step.state === "done") return "Done";
  const { trace, status } = step.subagent!;
  if (trace.some(isAsking)) return "Waiting for you";
  const last = trace.at(-1);
  if (last?.kind === "text") return "Writing…";
  if (last?.kind === "tool" && last.step.state === "running") return last.step.label;
  return status === "queued" ? "Queued" : LABELS[status ?? "thinking"];
}

type Toggle = (runId: string, waiting: boolean) => void;

// A trace in parts: runs of reasoning and tool calls, each in a box that scrolls on its own, and
// the batches of subagents between them. `at` is where a run starts in the trace, for stable keys.
type Part = { kind: "box"; items: TraceItem[]; at: number } | { kind: "batch"; steps: ToolStep[] };

function partsOf(items: TraceItem[]): Part[] {
  const parts: Part[] = [];
  items.forEach((item, at) => {
    const last = parts.at(-1);
    if (item.kind === "user") return;
    if (item.kind === "tool" && item.step.subagent) {
      if (last?.kind === "batch" && last.steps[0].subagent!.batch === item.step.subagent.batch) last.steps.push(item.step);
      else parts.push({ kind: "batch", steps: [item.step] });
    } else if (last?.kind === "box") {
      last.items.push(item);
    } else {
      parts.push({ kind: "box", items: [item], at });
    }
  });
  return parts;
}

/**
 * A trace, or a subagent's (`agent`), which `lead` (its query) opens. `done`: the reply is over.
 */
function Trace({ items, opened, toggle, lead, agent = false, done }: {
  items: TraceItem[]; opened: Set<string>; toggle: Toggle; lead?: ReactNode; agent?: boolean; done: boolean;
}) {
  const parts = partsOf(items);
  if (lead && parts[0]?.kind !== "box") parts.unshift({ kind: "box", items: [], at: 0 });
  return parts.map((part, n) =>
    part.kind === "batch" ? (
      <AgentBatch key={`batch-${part.steps[0].id}`} steps={part.steps} opened={opened} toggle={toggle} done={done} />
    ) : (
      <TraceBox key={`box-${part.at}`} items={part.items} at={part.at} lead={n === 0 ? lead : undefined} agent={agent} done={done} />
    )
  );
}

/**
 * Makes the agent tree's lines (Timeline.module.css) as wide as the reply's timeline line
 * (`.part::after` in Messages.module.css), a 1px box, at any screen scale. `line` is a box in
 * its place. Browsers round the edges of such a box to whole device pixels, so at a fractional
 * scale it covers one or two of them, depending on where it lands. Sets `--agent-stroke` on the
 * thinking to as many whole device pixels: a box that wide covers as many wherever it lands.
 */
function measureAgentLine(line: HTMLSpanElement | null) {
  if (!line || typeof ResizeObserver === "undefined") return;
  const thinking = line.parentElement!;
  const setStroke = (pixels: number, scale: number) => {
    // A little over, so that the conversion to layout units does not round it down
    const stroke = `${(pixels + 1 / 1024) / scale}px`;
    if (thinking.style.getPropertyValue("--agent-stroke") !== stroke) thinking.style.setProperty("--agent-stroke", stroke);
  };
  if (typeof ResizeObserverEntry !== "undefined" && "devicePixelContentBoxSize" in ResizeObserverEntry.prototype) {
    // The browser's own rounding, reported again when the line moves onto more or fewer pixels
    const observer = new ResizeObserver(([{ devicePixelContentBoxSize: [size], contentRect }]) => {
      if (!size?.blockSize) return;
      // Under device emulation (DevTools, Playwright), the sizes are in CSS pixels
      const emulated = Math.abs(size.blockSize - contentRect.height * devicePixelRatio) >= 1;
      setStroke(size.inlineSize, emulated ? size.blockSize / contentRect.height : devicePixelRatio);
    });
    observer.observe(line, { box: "device-pixel-content-box" });
    return () => observer.disconnect();
  }
  // Safari: round its edges as browsers do, when the page or the reply changes width or scale
  const observer = new ResizeObserver(() => {
    const dpr = devicePixelRatio;
    const x = line.getBoundingClientRect().left * dpr;
    // Halves round up. Layout positions are at least 1/64 of a device pixel apart; allow for
    // half of that in the position read back.
    const round = (v: number) => Math.floor(v + 0.5 + 1 / 128);
    setStroke(round(x + dpr) - round(x), dpr);
  });
  observer.observe(line.offsetParent ?? thinking);
  observer.observe(line.closest("main") ?? document.documentElement);
  return () => observer.disconnect();
}

/** The agents of a batch, each a header with its trace below it, in boxes of its own. */
function AgentBatch({ steps, opened, toggle, done }: { steps: ToolStep[]; opened: Set<string>; toggle: Toggle; done: boolean }) {
  return (
    <div className={styles.agentBatch}>
      {steps.map((step, j) => {
        const child = step.subagent!;
        const waiting = isAsking({ kind: "tool", step });
        const expanded = opened.has(child.runId) || waiting;
        const action = activity(step);
        return (
          <div key={child.runId} id={`tool-${step.id}`} className={`${styles.agentBranch} ${j < steps.length - 1 ? styles.moreAgents : ""}`}>
            <button
              type="button" className={styles.agentToggle} aria-expanded={expanded}
              aria-controls={`agent-${child.runId}`} onClick={() => toggle(child.runId, waiting)} title={child.query}
            >
              <ChevronRightIcon className={styles.thinkingChevron} />
              <span className={styles.agentName}>{agentLabel(step.label)}</span>
              <span className={step.state === "error" || waiting ? styles.agentAlert : styles.toolLabel} title={action}>{action}</span>
            </button>
            <div id={`agent-${child.runId}`} className={styles.agentTrace} hidden={!expanded}>
              {expanded && (
                <>
                  <Trace
                    items={child.trace} opened={opened} toggle={toggle} agent done={done}
                    lead={<div className={styles.agentQuery}>{child.query}</div>}
                  />
                  {(child.error || step.failure) && <div className={styles.agentAlert}>{child.error || step.failure}</div>}
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * A run of a trace in a short area that scrolls on its own. While the reply streams in, it keeps
 * its end in view until the user scrolls up. One the user opens to read (a subagent's, or any once
 * the reply is over) shows from its start, and follows its end only once they scroll there. In a
 * subagent's, a new choice that the reply waits on brings the end into view.
 */
function TraceBox({ items, at, lead, agent, done }: { items: TraceItem[]; at: number; lead?: ReactNode; agent: boolean; done: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const fromTop = agent || done;
  // Follows the end of the reasoning until the user scrolls up
  const following = useRef(!fromTop);
  // Where following last scrolled to, so that scroll is not taken for the user's
  const followedTop = useRef(-1);
  const [scrolling, setScrolling] = useState(false);
  const scrollTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const toEnd = useCallback(() => {
    const el = ref.current;
    if (!el || !following.current) return;
    el.scrollTop = el.scrollHeight;
    followedTop.current = el.scrollTop;
  }, []);

  // Also when the reply ends: its trace folds away, to open again at its start
  useLayoutEffect(() => {
    const el = ref.current;
    if (!fromTop || !el) return;
    el.scrollTop = 0;
    followedTop.current = el.scrollTop;
    // One that does not scroll yet is at its end too
    following.current = el.scrollHeight - el.clientHeight < 8;
  }, [fromTop, done]);

  useLayoutEffect(() => toEnd(), [toEnd, items]);

  const pause = agent ? items.find(isAsking) : undefined;
  const pauseId = pause?.kind === "tool" ? pause.step.pauseId : undefined;
  useLayoutEffect(() => {
    if (!pauseId) return;
    following.current = true;
    toEnd();
  }, [pauseId, toEnd]);

  useEffect(() => () => clearTimeout(scrollTimer.current), []);

  function onScroll() {
    const el = ref.current;
    if (!el) return;
    if (el.scrollTop === followedTop.current) {
      followedTop.current = -1;
      return;
    }
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    showScrollbars();
  }

  // Scrollbars (the area's, and those of wide formulas in it) only show while the user scrolls
  function showScrollbars() {
    setScrolling(true);
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => setScrolling(false), SCROLLBAR_MS);
  }

  return (
    <div
      ref={ref}
      className={`${styles.thinkingText} ${messagesStyles.reasoning} ${scrolling ? styles.scrolling : ""}`}
      onScroll={onScroll}
      // A wide formula scrolling sideways; scroll events do not bubble, but can be captured
      onScrollCapture={(e) => e.target !== e.currentTarget && showScrollbars()}
      // An image in it (a screenshot's thumbnail) loads after its step shows, and makes it longer.
      // React passes the load events of images up to here.
      onLoad={toEnd}
    >
      {lead}
      {items.map((item, j) => {
        if (item.kind === "checkpoint") return <CheckpointMarker key={item.checkpoint.id} checkpoint={item.checkpoint} inTrace />;
        if (item.kind === "tool") return <ToolLine key={item.step.id} step={item.step} />;
        if (item.kind === "text") return <div key={at + j} className={styles.agentReply}><ReasoningText text={item.text} /></div>;
        if (item.kind === "reasoning") return <ReasoningText key={`r${at + j}`} text={item.text} />;
        return null;
      })}
    </div>
  );
}

/** Asks the reply whose trace holds the tool call `id` to show it (the sandbox panel's link to a run). */
export function showToolCall(id: string) {
  window.dispatchEvent(new CustomEvent(SHOW_TOOL_EVENT, { detail: id }));
}
const SHOW_TOOL_EVENT = "llmlynx:show-tool";

/** Calls `show` when the sandbox panel asks to show a tool call that `trace` holds. `show` must not change. */
export function useShowToolCall(trace: TraceItem[], show: (id: string) => void) {
  useEffect(() => {
    function onShow(event: Event) {
      const id = (event as CustomEvent<string>).detail;
      if (toolPath(trace, id)) show(id);
    }
    window.addEventListener(SHOW_TOOL_EVENT, onShow);
    return () => window.removeEventListener(SHOW_TOOL_EVENT, onShow);
  }, [trace, show]);
}

/**
 * Shows what the model does between the texts of its reply (see Reply.tsx),
 * with one status line that says what it is doing now: a spinner with
 * "Loading model…" or "Thinking…" (only the spinner while `status` is null),
 * or, while it uses a tool, the tool's icon pulsing next to what the tool
 * does. While the reply is paused over flagged content, it says that it waits
 * for the user's choice, which the tool line below offers.
 *
 * Below it, the trace streams in, in a short area that keeps its end in view:
 * the reasoning, each tool call once it has finished, and a marker where
 * older steps were summarised for the model, in the order they happened. Once
 * the model writes text again (`status` "done"), the trace folds away behind
 * a "Show thinking" toggle. Subagents sit between such areas, each with a
 * header that opens its own trace, in areas of its own; each area scrolls
 * on its own.
 *
 * Reasoning is rendered as markdown, prepared so that what models do not mean
 * as formatting (such as "2*3") stays as written; see ReasoningText.tsx.
 */
function Thinking({ trace = [], status }: { trace?: Exclude<TraceItem, { kind: "text" | "user" }>[]; status: ReplyStatus | "done" | null }) {
  const done = status === "done";
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  function toggle(runId: string, waiting: boolean) {
    // An agent that waits on the user stays open: its header brings the choice into view
    if (waiting) {
      document.getElementById(`agent-${runId}`)?.querySelector('[role="alertdialog"]')?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return;
    }
    setOpened((old) => {
      const next = new Set(old);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }
  const expanded = !done || open;
  // The tool that is running shows in the status line, and joins the trace when it is done
  const running = done ? undefined : trace.find(isRunning)?.step;
  const asking = !done && trace.find(isAsking);
  const waitingAgent = asking && asking.kind === "tool" && asking.step.subagent ? agentLabel(asking.step.label) : null;
  const agents = trace.flatMap((item) => item.kind === "tool" && item.step.state === "running" && item.step.subagent ? [item.step.subagent] : []);
  const queued = agents.filter((agent) => agent.status === "queued").length;
  const working = agents.length - queued;
  const items = done ? trace : trace.filter((item) => !isRunning(item));

  // The sandbox panel's link to a run: the trace that holds its call opens, and the call scrolls into view
  const showStep = useCallback((id: string) => {
    setOpen(true);
    const path = toolPath(trace, id);
    if (path?.length) setOpened((old) => new Set([...old, ...path]));
    // After the panel has opened
    setTimeout(() => document.getElementById(`tool-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 400);
  }, [trace]);
  useShowToolCall(trace, showStep);

  return (
    <div className={styles.thinking}>
      {expanded && items.some((item) => item.kind === "tool" && item.step.subagent) && (
        <span ref={measureAgentLine} className={styles.agentMeasure} aria-hidden="true" />
      )}
      {done ? (
        items.length > 0 && (
          <button
            type="button"
            className={styles.thinkingToggle}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <ChevronRightIcon className={styles.thinkingChevron} />
            {open ? "Hide thinking" : "Show thinking"}
          </button>
        )
      ) : running ? (
        <div className={`${styles.thinkingStatus} ${messagesStyles.status}`}>
          <ToolStepIcon icon={running.icon} className={`${styles.toolIcon} ${styles.toolIconRunning}`} />
          <span className={styles.toolLabel}>{running.label}</span>
        </div>
      ) : asking ? (
        <div className={`${styles.thinkingStatus} ${messagesStyles.status}`}>
          <WarningIcon className={styles.warnIcon} />
          <span className={styles.toolLabel}>{waitingAgent ? `${waitingAgent} is waiting for your choice` : "Paused: waiting for your choice"}</span>
        </div>
      ) : agents.length ? (
        <div className={`${styles.thinkingStatus} ${messagesStyles.status}`}>
          <ToolStepIcon icon="agent" className={`${styles.toolIcon} ${styles.toolIconRunning}`} />
          {working ? `${working} ${working === 1 ? "agent" : "agents"} working${queued ? ` · ${queued} queued` : ""}` : "Starting agents…"}
        </div>
      ) : (
        <div className={`${styles.thinkingStatus} ${messagesStyles.status}`}>
          <span className={chatStyles.spinner} aria-hidden="true" />
          {status && LABELS[status]}
        </div>
      )}
      {items.length > 0 && (
        <div className={`${styles.thinkingPanel} ${expanded ? styles.open : ""}`}>
          <div className={styles.thinkingClip}>
            <Trace items={items} opened={opened} toggle={toggle} done={done} />
          </div>
        </div>
      )}
    </div>
  );
}

// A reply's parts are made anew with each line of its stream: one whose items did not change does not render again
const sameItems = (a: TraceItem[] = [], b: TraceItem[] = []) => a.length === b.length && a.every((item, i) => item === b[i]);

export default memo(Thinking, (a, b) => a.status === b.status && sameItems(a.trace, b.trace));
