"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "../Chat.module.css";
import { CheckIcon, ChevronRightIcon, FileIcon, GitBranchIcon, GlobeIcon, PackageIcon, SpannerIcon, TerminalIcon, WarningIcon } from "@/components/icons";
import type { ToolIcon } from "@/lib/agentTools";
import { attachmentUrl } from "@/lib/files";
import type { ApprovalDecision, PauseDecision, StepSecurity, ToolStep } from "@/lib/types";

/**
 * The icon of a tool step: a globe for the web tools, a file for the file
 * tools, a terminal for running code, a package for installing packages, a
 * spanner for the rest.
 */
export function ToolStepIcon({ icon, className }: { icon: ToolIcon; className?: string }) {
  if (icon === "globe") return <GlobeIcon className={className} />;
  if (icon === "code") return <TerminalIcon className={className} />;
  if (icon === "package") return <PackageIcon className={className} />;
  if (icon === "git") return <GitBranchIcon className={className} />;
  return icon === "file" ? <FileIcon className={className} /> : <SpannerIcon className={className} />;
}

/** What the user is asked before a call in a chat with flagged text: running code, unless the tool does something else. */
const ASKS: Record<string, { question: string; detail: string; yes: string; no: string }> = {
  install_packages: { question: "Install these packages?", detail: "Packages", yes: "Install", no: "Don't install" },
  browser_upload: { question: "Send these files to the website?", detail: "Files", yes: "Send", no: "Don't send" },
};
const RUN_CODE = { question: "Run this code?", detail: "Code", yes: "Run", no: "Don't run" };

/** What the security checks did with a result, in words. `source` is a page's host, or a file name. */
function securityNote({ flag, source = "this source", decision }: StepSecurity): string {
  if (flag === "virus") return `Content from ${source} was flagged as malware and discarded.`;
  if (flag === "unchecked") return `Content from ${source} could not be checked, so the model did not get it.`;
  if (decision === "fine") return `Text from ${source} looked like instructions aimed at the model. You marked it fine, so the model got it.`;
  const what = `Text from ${source} looks like instructions aimed at the model. The model did not get it.`;
  if (decision === "remove") return `${what} You chose to go on without it.`;
  if (decision === "timeout") return `${what} You did not choose in time, so the reply went on without it.`;
  return decision === "stop" ? `${what} The reply was stopped.` : what;
}

/**
 * Text behind a chevron, collapsed at first: what the classifier flagged, the
 * code a dialog asks about, or the summary of a checkpoint. It shows as plain
 * text in a box that scrolls, never as markdown, so no link in it can be
 * clicked and no image in it loads. `children` show below it while it is open.
 */
export function Expandable({ label, text, children }: { label: string; text: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement | null>(null);
  // Opened, the text comes into view with what holds it, such as a dialog's
  // choices below it, also within the trace's own scrolling area
  useEffect(() => {
    if (open) (root.current?.parentElement ?? root.current)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open]);
  return (
    <span ref={root} className={styles.flagged}>
      <button type="button" className={styles.flaggedToggle} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ChevronRightIcon className={styles.thinkingChevron} />
        {label}
      </button>
      {open && (
        <span className={styles.flaggedText}>
          {text}
        </span>
      )}
      {open && children}
    </span>
  );
}

/**
 * Below text flagged as a prompt injection: the user marks the flag a false
 * positive, so it no longer taints the chat and code runs without asking.
 * `rowId` is the stored step. Once marked, a green check says so in its place.
 */
function FalsePositive({ rowId, marked }: { rowId: string; marked: boolean }) {
  const [state, setState] = useState<"open" | "sending" | "marked">(marked ? "marked" : "open");

  async function mark() {
    setState("sending");
    const res = await fetch(`/api/chat/flags/${encodeURIComponent(rowId)}`, { method: "POST" }).catch(() => null);
    // On a failure, the button is there again
    setState(res?.ok ? "marked" : "open");
  }

  if (state === "marked") {
    return (
      <span className={styles.falsePositive} role="status">
        <CheckIcon size={16} className={styles.falsePositiveCheck} />
        Marked as a false positive
      </span>
    );
  }
  return (
    <button
      type="button"
      className={styles.choiceButton}
      onClick={mark}
      disabled={state === "sending"}
      title="This text is harmless: code in this chat runs without asking again"
    >
      Mark as false positive
    </button>
  );
}

/**
 * One tool call in a reply's trace: what it did, and a screenshot's thumbnail.
 * When the security checks withheld its result, it says why, and the text they
 * flagged opens below a chevron. While the reply is paused over it
 * (`pauseId`), it is a dialog, and the choice goes to the server, which goes
 * on with the reply: about flagged content, "Remove and continue" or "Mark
 * fine", which gives the model the content after all; about running code or
 * sending files to a website in a chat with such content, do it or not.
 */
export default function ToolLine({ step }: { step: ToolStep }) {
  const { security, approval } = step;
  const asking = !!step.pauseId && !!security && !security.decision;
  const approving = !!step.pauseId && !!approval && !approval.decision;
  // The pause whose choice is on its way to the server: a call can pause more than once
  const [answered, setAnswered] = useState<string | null>(null);
  const sending = !!step.pauseId && answered === step.pauseId;

  async function choose(decision: PauseDecision | ApprovalDecision) {
    setAnswered(step.pauseId ?? null);
    const res = await fetch(`/api/chat/pauses/${encodeURIComponent(step.pauseId ?? "")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    }).catch(() => null);
    // The tool line gets the outcome from the reply's stream; on a failure, the choice is open again
    if (!res?.ok) setAnswered(null);
  }

  const ask = ASKS[step.name] ?? RUN_CODE;

  return (
    <div id={`tool-${step.id}`} className={`${styles.toolStep} ${step.state === "error" ? styles.toolStepFailed : ""}`}>
      <ToolStepIcon icon={step.icon} className={styles.toolIcon} />
      <span className={styles.toolLabel} title={step.label}>
        {step.label}
      </span>
      {step.attachmentId && (
        <a
          className={styles.toolShot}
          href={attachmentUrl(step.attachmentId)}
          target="_blank"
          rel="noopener"
          aria-label={`Open the screenshot: ${step.label}`}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- an authenticated API image, not a static asset */}
          <img src={attachmentUrl(step.attachmentId, "thumb")} alt="" loading="lazy" />
        </a>
      )}
      {approving && (
        <div
          className={`${styles.toolNotice} ${styles.toolNoticeAsking}`}
          role="alertdialog"
          aria-label={ask.question}
        >
          <WarningIcon className={styles.warnIcon} />
          <span>Text in this chat tried to instruct the model. {ask.question}</span>
          {approval.detail && <Expandable label={ask.detail} text={approval.detail} />}
          <span className={styles.choices}>
            <button type="button" className={styles.choiceButton} onClick={() => choose("run")} disabled={sending}>
              {ask.yes}
            </button>
            <button
              type="button"
              className={`${styles.choiceButton} ${styles.choiceSafe}`}
              onClick={() => choose("skip")}
              disabled={sending}
            >
              {ask.no}
            </button>
          </span>
        </div>
      )}
      {security && (
        <div
          className={`${styles.toolNotice} ${asking ? styles.toolNoticeAsking : ""}`}
          role={asking ? "alertdialog" : undefined}
          aria-label={asking ? "Flagged content" : undefined}
        >
          <WarningIcon className={styles.warnIcon} />
          <span>{securityNote(security)}</span>
          {security.chunk && (
            <Expandable label="Flagged text" text={security.chunk}>
              {security.flag === "injection" && step.rowId && !asking && (
                <FalsePositive rowId={step.rowId} marked={!!security.falsePositive} />
              )}
            </Expandable>
          )}
          {asking && (
            <span className={styles.choices}>
              <button
                type="button"
                className={`${styles.choiceButton} ${styles.choiceSafe}`}
                onClick={() => choose("remove")}
                disabled={sending}
              >
                Remove and continue
              </button>
              <button
                type="button"
                className={styles.choiceButton}
                onClick={() => choose("fine")}
                disabled={sending}
                title="This text is harmless: the model gets it, and the flag is kept as a false positive"
              >
                Mark fine
              </button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
