"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { PencilIcon, XIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import { clamp } from "@/lib/drag";
import type { SkillSummary } from "@/lib/types";
import styles from "./Agents.module.css";

// How long the mouse rests on a chip before its card shows, and how long the card stays after it leaves
const OPEN_MS = 300;
const CLOSE_MS = 150;
// How long a finger rests on a chip before its card shows; from then on, moving it drags the chip
const HOLD_MS = 450;
// How far a press moves before it is a drag, or with a finger, a scroll
const MOUSE_SLOP = 5;
const TOUCH_SLOP = 10;
// Between a chip and its card, and between the card and the edge of the window
const CARD_GAP = 8;
// This near the top or the bottom of the window, a drag scrolls the page, by this much per frame
const SCROLL_EDGE = 56;
const SCROLL_STEP = 8;

type Zone = "selected" | "unselected";

const ZONES: { zone: Zone; title: string }[] = [
  { zone: "selected", title: "Selected" },
  { zone: "unselected", title: "Unselected" },
];

// A press on a chip: "held" once its card shows for a finger that rests on it, "drag" while the chip goes along
type Press = { skill: SkillSummary; x: number; y: number; lastX: number; lastY: number; touch: boolean; mode: "press" | "held" | "drag" };

function zoneAt(x: number, y: number): Zone | null {
  const zone = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-skill-zone]")?.dataset.skillZone;
  return (zone as Zone | undefined) ?? null;
}

/** What a chip holds: the skill's name, and when it is selected, a cross. The whole chip takes the click, so also the cross. */
function ChipContent({ name, on }: { name: string; on: boolean }) {
  return (
    <>
      {name}
      {on && (
        <span className={styles.skillChipRemove} aria-hidden="true">
          <XIcon size={14} />
        </span>
      )}
    </>
  );
}

/** What a chip stands for, above it, or below it where there is no room: in the top layer, so that nothing cuts it off. */
function SkillCard({ skill, editHref }: { skill: SkillSummary; editHref: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const card = ref.current;
    const chip = card?.previousElementSibling?.getBoundingClientRect();
    if (!card || !chip) return;
    card.showPopover();
    const above = chip.top - CARD_GAP - card.offsetHeight;
    card.style.left = `${clamp(chip.left, CARD_GAP, Math.max(CARD_GAP, document.documentElement.clientWidth - card.offsetWidth - CARD_GAP))}px`;
    card.style.top = `${above >= CARD_GAP ? above : chip.bottom + CARD_GAP}px`;
  }, []);
  return (
    <div ref={ref} popover="manual" role="group" aria-label={`About ${skill.name}`} className={styles.skillCard}>
      <p className={styles.skillCardText}>{skill.description || "No description."}</p>
      <div className={styles.skillCardFooter}>
        <span className={skill.command ? styles.skillCardCommand : styles.skillCardNone}>
          {skill.command ? `/${skill.command}` : "No slash command"}
        </span>
        <Link href={editHref} className={`${form.button} ${form.quiet} ${form.icon}`} title="Edit this skill" aria-label={`Edit ${skill.name}`}>
          <PencilIcon />
        </Link>
      </div>
    </div>
  );
}

/**
 * The user's skills as chips, in two boxes: those the agent has, and the
 * others. A click takes a chip to the other box, and so does dragging it there
 * (with a finger: after holding it). The mouse on a chip, a finger held on it,
 * or the keyboard's focus shows a card with what the skill is. `unavailable`
 * says why the agent cannot use skills; those it has can still be taken off.
 */
export default function SkillChips({
  skills,
  selectedIds,
  onSelect,
  unavailable,
  disabled,
  editHref,
}: {
  skills: SkillSummary[];
  selectedIds: string[];
  onSelect: (id: string, on: boolean) => void;
  unavailable: string | null;
  disabled: boolean;
  editHref: (id: string) => string;
}) {
  const [cardId, setCardId] = useState<string | null>(null);
  // The chip being dragged and where it was, and the box it is over
  const [drag, setDrag] = useState<{ skill: SkillSummary; left: number; top: number; width: number } | null>(null);
  const [over, setOver] = useState<Zone | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const press = useRef<Press | null>(null);
  // The press showed a card or dragged the chip: the click that ends it selects nothing
  const pressUsed = useRef(false);
  // Opens or closes the card after a while, or tells that a finger is held
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The chip the keyboard took to the other box, which keeps the focus
  const refocus = useRef<string | null>(null);

  const zoneOf = (id: string): Zone => (selectedIds.includes(id) ? "selected" : "unselected");
  const locked = (id: string) => disabled || (!!unavailable && zoneOf(id) === "unselected");

  function later(ms: number, run: () => void) {
    clearTimeout(timer.current);
    timer.current = setTimeout(run, ms);
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  // Once a finger is held on a chip, moving it does not scroll the page. React's own listeners cannot prevent that.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onTouchMove = (e: TouchEvent) => {
      if (press.current && press.current.mode !== "press" && e.cancelable) e.preventDefault();
    };
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => root.removeEventListener("touchmove", onTouchMove);
  }, []);

  // The card goes with a press elsewhere, Escape, or when the page moves under it
  useEffect(() => {
    if (!cardId) return;
    const close = () => setCardId(null);
    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element && e.target.closest(`.${styles.skillCard}`))) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [cardId]);

  useLayoutEffect(() => {
    if (!refocus.current) return;
    rootRef.current?.querySelector<HTMLElement>(`[data-skill="${CSS.escape(refocus.current)}"]`)?.focus();
    refocus.current = null;
  }, [selectedIds]);

  function endPress() {
    clearTimeout(timer.current);
    press.current = null;
    setDrag(null);
    setOver(null);
  }

  // While a chip is dragged: the cursor, the page scrolling at the edges of the window, and Escape to let go
  useEffect(() => {
    if (!drag) return;
    document.documentElement.dataset.dragging = "chip";
    let frame = 0;
    const step = () => {
      const p = press.current;
      if (p) {
        const by = p.lastY < SCROLL_EDGE ? -SCROLL_STEP : p.lastY > window.innerHeight - SCROLL_EDGE ? SCROLL_STEP : 0;
        if (by) {
          window.scrollBy(0, by);
          setOver(zoneAt(p.lastX, p.lastY));
        }
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") endPress();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      delete document.documentElement.dataset.dragging;
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [drag]);

  function hold(p: Press) {
    if (p.mode !== "press") return;
    clearTimeout(timer.current);
    p.mode = "held";
    pressUsed.current = true;
    setCardId(p.skill.id);
  }

  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>, skill: SkillSummary) {
    pressUsed.current = false;
    if (e.button !== 0 || !e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const touch = e.pointerType !== "mouse";
    const p: Press = { skill, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, touch, mode: "press" };
    press.current = p;
    clearTimeout(timer.current);
    if (touch) later(HOLD_MS, () => hold(p));
  }

  function onPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const p = press.current;
    if (!p) return;
    p.lastX = e.clientX;
    p.lastY = e.clientY;
    const dx = p.lastX - p.x;
    const dy = p.lastY - p.y;
    if (p.mode !== "drag") {
      if (Math.hypot(dx, dy) < (p.touch ? TOUCH_SLOP : MOUSE_SLOP)) return;
      // A finger that moves before it is held scrolls the page
      if (p.touch && p.mode === "press") clearTimeout(timer.current);
      if ((p.touch && p.mode === "press") || locked(p.skill.id)) return;
      p.mode = "drag";
      pressUsed.current = true;
      const { left, top, width } = e.currentTarget.getBoundingClientRect();
      setCardId(null);
      setDrag({ skill: p.skill, left, top, width });
    }
    if (ghostRef.current) ghostRef.current.style.transform = `translate(${dx}px, ${dy}px)`;
    setOver(zoneAt(p.lastX, p.lastY));
  }

  function onPointerUp() {
    const p = press.current;
    if (p?.mode === "drag") {
      const to = zoneAt(p.lastX, p.lastY);
      if (to && to !== zoneOf(p.skill.id)) onSelect(p.skill.id, to === "selected");
    }
    endPress();
  }

  function onClick(e: React.MouseEvent, id: string) {
    if (pressUsed.current) {
      pressUsed.current = false;
      return;
    }
    if (locked(id)) return;
    clearTimeout(timer.current);
    setCardId(null);
    // A click without a pointer is the keyboard's
    if (e.detail === 0) refocus.current = id;
    onSelect(id, zoneOf(id) === "unselected");
  }

  return (
    <div ref={rootRef} className={styles.skillZones}>
      {ZONES.map(({ zone, title }) => {
        const inZone = skills.filter((s) => zoneOf(s.id) === zone);
        const target = !!drag && zoneOf(drag.skill.id) !== zone;
        return (
          <div key={zone} className={styles.skillZone} role="group" aria-label={`${title} skills`} data-skill-zone={zone}>
            <div className={styles.skillZoneHead}>
              <h3 className={form.label}>{title}</h3>
              {zone === "unselected" && unavailable && <span className={styles.checkRowReason}>{unavailable}</span>}
            </div>
            <div
              className={`${styles.skillZoneBox} ${target ? styles.skillZoneTarget : ""} ${target && over === zone ? styles.skillZoneOver : ""}`}
            >
              {inZone.map((skill) => (
                <span
                  key={skill.id}
                  className={styles.skillItem}
                  // On a move rather than on entering: a chip that slides under a resting mouse shows no card
                  onPointerMove={(e) => {
                    if (e.pointerType !== "mouse" || press.current) return;
                    if (cardId === skill.id) clearTimeout(timer.current);
                    else later(OPEN_MS, () => setCardId(skill.id));
                  }}
                  onPointerLeave={(e) => {
                    if (e.pointerType === "mouse" && !press.current) later(CLOSE_MS, () => setCardId(null));
                  }}
                  onBlur={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget)) setCardId((id) => (id === skill.id ? null : id));
                  }}
                >
                  <button
                    type="button"
                    data-skill={skill.id}
                    aria-pressed={zone === "selected"}
                    // Not disabled, so that its card still shows
                    aria-disabled={locked(skill.id)}
                    className={`${styles.skillChip} ${zone === "selected" ? styles.skillChipOn : ""} ${drag?.skill.id === skill.id ? styles.skillChipDragged : ""}`}
                    onPointerDown={(e) => onPointerDown(e, skill)}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={endPress}
                    onContextMenu={(e) => {
                      // Android's own long press, which may come just before ours
                      if (!press.current?.touch) return;
                      e.preventDefault();
                      hold(press.current);
                    }}
                    onClick={(e) => onClick(e, skill.id)}
                    onFocus={(e) => {
                      if (e.currentTarget.matches(":focus-visible")) setCardId(skill.id);
                    }}
                  >
                    <ChipContent name={skill.name} on={zone === "selected"} />
                  </button>
                  {cardId === skill.id && <SkillCard skill={skill} editHref={editHref(skill.id)} />}
                </span>
              ))}
              {zone === "selected" && !inZone.length && <span className={styles.skillZoneEmpty}>Click a skill or drag it here</span>}
            </div>
          </div>
        );
      })}
      {drag &&
        createPortal(
          <div
            ref={ghostRef}
            aria-hidden="true"
            className={`${styles.skillChip} ${zoneOf(drag.skill.id) === "selected" ? styles.skillChipOn : ""} ${styles.skillGhost}`}
            style={{ left: drag.left, top: drag.top, width: drag.width }}
          >
            <ChipContent name={drag.skill.name} on={zoneOf(drag.skill.id) === "selected"} />
          </div>,
          document.body
        )}
    </div>
  );
}
