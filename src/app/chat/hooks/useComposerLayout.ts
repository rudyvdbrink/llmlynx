"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { isNarrowViewport, scrollRoom } from "@/lib/viewport";
import type { ContextFill } from "@/lib/types";
import type { ShownText } from "../components/commandText";
import { composerDrop } from "./useAutoScroll";

// The textarea's greatest height, with its padding
const MAX_HEIGHT = 240;
// The least room between the text on the last line and the first button
const BUTTON_GAP = 8;

export function useComposerLayout(
  textAreaRef: RefObject<HTMLTextAreaElement | null>,
  shown: ShownText,
  context: ContextFill | null,
  canAttach: boolean,
  isStreaming: boolean,
  waiting: boolean
) {
  // The textarea's box, the hidden copy of its text and the end of that, and the buttons at its bottom right (see fit)
  const inputRef = useRef<HTMLDivElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLSpanElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  // The text when the textarea was last fitted to it
  const typed = useRef("");

  // The chips scroll along with the text
  const placeChips = useCallback(() => {
    if (mirrorRef.current && textAreaRef.current) mirrorRef.current.style.transform = `translateY(${-textAreaRef.current.scrollTop}px)`;
  }, [textAreaRef]);

  /**
   * Fits the textarea to its text: one line at least, up to MAX_HEIGHT (or 40%
   * of the viewport), and then it scrolls. The buttons sit at the bottom right,
   * beside the last line; when the text on that line would run under them, a
   * line of room goes below it (as padding, which also scrolls), so the end of
   * the text never goes under them. Scrolled back, lines pass behind them (see
   * Composer.module.css). A copy of the text in a hidden element (the mirror) says
   * where the last line ends. Its chips do show, over the commands in the textarea.
   */
  const fit = useCallback(() => {
    const ta = textAreaRef.current;
    const box = inputRef.current;
    const mirror = mirrorRef.current;
    const end = endRef.current;
    const actions = actionsRef.current;
    if (!ta || !box || !mirror || !end || !actions) return;
    // Where the hint has to stop (see Composer.module.css)
    box.style.setProperty("--actions-room", `${box.clientWidth - actions.offsetLeft + BUTTON_GAP}px`);
    const style = getComputedStyle(ta);
    const line = parseFloat(style.lineHeight);
    for (const key of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "tabSize", "paddingLeft", "paddingRight"] as const) {
      mirror.style[key] = style[key];
    }
    // Without the scrollbar, where the text wraps
    mirror.style.width = `${ta.clientWidth}px`;
    const text = mirror.offsetHeight;
    const runsUnder = end.offsetLeft > actions.offsetLeft - BUTTON_GAP;
    // The padding below the text (see Composer.module.css), and a line more when it runs under the buttons
    const below = parseFloat(style.getPropertyValue("--padding-below")) + (runsUnder ? line : 0);
    const content = Math.max(line, text) + parseFloat(style.paddingTop) + below;
    const max = Math.min(MAX_HEIGHT, window.innerHeight * 0.4);
    const scrolls = content > max;

    // Above where it can drop to (see Composer.module.css), the composer would grow
    // downward with the page; the page scrolls along, so it grows upward.
    const fromEnd = scrollRoom() - window.scrollY;
    ta.style.paddingBottom = `${below}px`;
    ta.style.height = `${Math.min(content, max)}px`;
    box.toggleAttribute("data-scrolls", scrolls);
    // Typing at the end: the end shows in full, with the room below it
    if (scrolls && ta.value !== typed.current && ta.selectionEnd === ta.value.length) ta.scrollTop = ta.scrollHeight;
    typed.current = ta.value;
    placeChips();
    if (fromEnd < composerDrop(ta)) window.scrollTo(0, scrollRoom() - fromEnd);
  }, [placeChips, textAreaRef]);

  // Again when the text or its chips change, and when the buttons beside it do
  useLayoutEffect(fit, [fit, shown, context, canAttach, isStreaming, waiting]);

  // With a draft, the user goes on typing after it (not on mobile, where focus opens the keyboard)
  useEffect(() => {
    const ta = textAreaRef.current;
    if (!ta?.value || isNarrowViewport()) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [textAreaRef]);

  // And when the box gets narrower or wider
  useEffect(() => {
    const box = inputRef.current;
    if (!box) return;
    let width = box.clientWidth;
    const observer = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      fit();
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [fit]);

  // The on-screen keyboard shortens the viewport (see the chat layout). While the
  // textarea has focus, scroll down by the same amount, so the messages just above
  // the composer stay in view instead of sliding under it. When the keyboard
  // closes, the browser itself keeps the page end in place. The textarea's
  // greatest height goes with the viewport's.
  useEffect(() => {
    let height = window.innerHeight;
    function onResize() {
      const shrunk = height - window.innerHeight;
      height = window.innerHeight;
      fit();
      if (shrunk > 0 && document.activeElement === textAreaRef.current) window.scrollBy(0, shrunk);
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fit, textAreaRef]);

  // Sending takes the focus away (to close the on-screen keyboard). Give it back
  // when the reply completes (not on mobile, where focus opens the keyboard).
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    const ta = textAreaRef.current;
    if (wasStreaming.current && !isStreaming && ta && !isNarrowViewport()) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    wasStreaming.current = isStreaming;
  }, [isStreaming, textAreaRef]);

  return { inputRef, mirrorRef, endRef, actionsRef, placeChips };
}
