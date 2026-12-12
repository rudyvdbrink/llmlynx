"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronRightIcon } from "@/components/icons";
import styles from "./Agents.module.css";

/** Tracks the height of what `ref` is on, so that a wrapper can animate to it. */
function useContentHeight() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setHeight(element.offsetHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, height] as const;
}

/**
 * A part of the agents page behind a line across the column that opens it, with
 * an icon, such as the tools or the generation options. It eases to the height
 * of what it holds. `busy` shows a spinner on the line, also while it is closed.
 */
export default function Collapsible({
  title,
  icon,
  busy,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  busy?: { label: string } | null;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [contentRef, contentHeight] = useContentHeight();
  const panelId = useId();

  return (
    <section className={styles.optionsSection}>
      <button
        type="button"
        className={styles.optionsToggle}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        {icon}
        {title}
        {busy && <span className={styles.spinner} role="status" aria-label={busy.label} />}
        <ChevronRightIcon size={14} className={styles.optionsChevron} />
      </button>

      <div id={panelId} className={styles.optionsCollapse} style={{ height: open ? contentHeight : 0 }} inert={!open}>
        <div ref={contentRef} className={styles.optionsContent}>
          {children}
        </div>
      </div>
    </section>
  );
}
