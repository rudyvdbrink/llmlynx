import styles from "../Composer.module.css";
import type { ContextFill } from "@/lib/types";

// The ring in the composer's button: about as tall as the paperclip in the attach button next to it
const BUTTON_RING = 18;
// A little heavier than the icons' strokes (1.5px), so the share stays easy to read
const BUTTON_STROKE = 1.75;

/** The share of the model's context window that is used, 0 to 1; null while that is not known. */
export function contextShare(context: ContextFill | null): number | null {
  if (!context) return null;
  return context.full > 0 ? Math.min(1, Math.max(0, context.used / context.full)) : 0;
}

/**
 * How full the model's context window is: a ring that fills clockwise from
 * the top, by the share of the window the last request and its reply took
 * (see server/chat/context/budget.ts; older steps of the conversation are cleared or
 * summarised before it is full). Empty while the share is not known. Drawn
 * only: what it means is said by the control around it (see EffortPopover.tsx).
 */
export function ContextRing({ share, size = BUTTON_RING, stroke = BUTTON_STROKE }: { share: number | null; size?: number; stroke?: number }) {
  const center = size / 2;
  const radius = center - stroke / 2;
  const length = 2 * Math.PI * radius;
  return (
    <svg className={styles.contextRing} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle className={styles.contextTrack} cx={center} cy={center} r={radius} strokeWidth={stroke} />
      {/* Nothing for an empty window: a stroke of no length would still show its round ends */}
      {share !== null && share > 0.005 && (
        <circle
          className={styles.contextArc}
          cx={center}
          cy={center}
          r={radius}
          strokeWidth={stroke}
          strokeDasharray={`${(share * length).toFixed(2)} ${length.toFixed(2)}`}
          transform={`rotate(-90 ${center} ${center})`}
        />
      )}
    </svg>
  );
}
