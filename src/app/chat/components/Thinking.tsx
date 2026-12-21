"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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

function TimelineItems({ items, opened, toggle }: {
  items: TraceItem[]; opened: Set<string>; toggle: (runId: string) => void;
}) {
  return items.map((item, i) => {
    if (item.kind === "checkpoint") return <CheckpointMarker key={item.checkpoint.id} checkpoint={item.checkpoint} inTrace />;
    if (item.kind === "user") return null;
    if (item.kind !== "tool") {
      return item.kind === "text"
        ? <div key={i} className={styles.agentReply}><ReasoningText text={item.text} /></div>
        : <ReasoningText key={`r${i}`} text={item.text} />;
    }
    const { step } = item;
    const child = step.subagent;
    if (!child) return <ToolLine key={step.id} step={step} />;
    const next = items[i + 1];
    const more = next?.kind === "tool" && next.step.subagent?.batch === child.batch;
    const waiting = isAsking(item);
    const expanded = opened.has(child.runId) || waiting;
    const action = activity(step);
    return (
      <div key={child.runId} id={`tool-${step.id}`} className={`${styles.agentBranch} ${more ? styles.moreAgents : ""}`}>
        <button
          type="button" className={styles.agentToggle} aria-expanded={expanded}
          aria-controls={`agent-${child.runId}`} aria-disabled={waiting}
          onClick={() => !waiting && toggle(child.runId)} title={child.query}
        >
          <ChevronRightIcon className={styles.thinkingChevron} />
          <span className={styles.agentName}>{agentLabel(step.label)}</span>
          <span className={step.state === "error" || waiting ? styles.agentAlert : styles.toolLabel} title={action}>{action}</span>
        </button>
        <div id={`agent-${child.runId}`} className={styles.agentTrace} hidden={!expanded}>
          {expanded && (
            <>
              <div className={styles.agentQuery}>{child.query}</div>
              <TimelineItems items={child.trace} opened={opened} toggle={toggle} />
              {(child.error || step.failure) && <div className={styles.agentAlert}>{child.error || step.failure}</div>}
            </>
          )}
        </div>
      </div>
    );
  });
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
 * a "Show thinking" toggle.
 *
 * Reasoning is rendered as markdown, prepared so that what models do not mean
 * as formatting (such as "2*3") stays as written; see ReasoningText.tsx.
 */
function Thinking({ trace = [], status }: { trace?: Exclude<TraceItem, { kind: "text" | "user" }>[]; status: ReplyStatus | "done" | null }) {
  const done = status === "done";
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  function toggle(runId: string) {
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

  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Follows the end of the reasoning until the user scrolls up
  const following = useRef(true);
  // Where following last scrolled to, so that scroll is not taken for the user's
  const followedTop = useRef(-1);
  const [scrolling, setScrolling] = useState(false);
  const scrollTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const toEnd = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !following.current) return;
    const dialog = waitingAgent && el.querySelector('[role="alertdialog"]');
    // Another agent can still stream below the pending decision.
    if (dialog) {
      el.scrollTop += dialog.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom + 24;
    } else {
      el.scrollTop = el.scrollHeight;
    }
    followedTop.current = el.scrollTop;
  }, [waitingAgent]);

  useLayoutEffect(() => toEnd(), [toEnd, trace]);

  useEffect(() => () => clearTimeout(scrollTimer.current), []);

  // The sandbox panel's link to a run: the trace that holds its call opens, and the call scrolls into view
  const showStep = useCallback((id: string) => {
    setOpen(true);
    const path = toolPath(trace, id);
    if (path?.length) setOpened((old) => new Set([...old, ...path]));
    // After the panel has opened
    setTimeout(() => document.getElementById(`tool-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 400);
  }, [trace]);
  useShowToolCall(trace, showStep);

  function onScroll() {
    const el = scrollRef.current;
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
    <div className={styles.thinking}>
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
            <div
              ref={scrollRef}
              className={`${styles.thinkingText} ${messagesStyles.reasoning} ${scrolling ? styles.scrolling : ""}`}
              onScroll={onScroll}
              // A wide formula scrolling sideways; scroll events do not bubble, but can be captured
              onScrollCapture={(e) => e.target !== e.currentTarget && showScrollbars()}
              // An image in it (a screenshot's thumbnail) loads after its step shows, and makes it longer.
              // React passes the load events of images up to here.
              onLoad={toEnd}
            >
              <TimelineItems items={items} opened={opened} toggle={toggle} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// A reply's parts are made anew with each line of its stream: one whose items did not change does not render again
const sameItems = (a: TraceItem[] = [], b: TraceItem[] = []) => a.length === b.length && a.every((item, i) => item === b[i]);

export default memo(Thinking, (a, b) => a.status === b.status && sameItems(a.trace, b.trace));
