"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isNarrowViewport } from "@/lib/viewport";
import { cutOut, type SlashCommand } from "@/lib/skills";
import { completeCommand, editText, showCommands, toPlain, toShown, typedCommand, type Chip } from "../components/commandText";

export function useComposerCommands(draft: string, commands: SlashCommand[]) {
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const [input, setInput] = useState(draft);
  // Where the cursor is in it; null while text is selected
  const [cursor, setCursor] = useState<number | null>(null);
  const known = useMemo(() => commands.map((c) => c.command), [commands]);
  // What the textarea has: the text with room for the chips
  const shown = useMemo(() => showCommands(input, known), [input, known]);
  // Where the cursor goes in that, after a change that the textarea did not make itself
  const moveTo = useRef<number | null>(null);
  // The command the arrow keys picked in the bubble, and the text at which Escape closed it
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const typing = dismissed === input ? null : typedCommand(input, shown, cursor);
  const bubble = typing ? commands.filter((c) => c.command.startsWith(typing.word)) : [];
  const active = Math.min(picked, bubble.length - 1);
  const bubbleRef = useRef<HTMLDivElement | null>(null);

  // The command the arrow keys are at stays in view
  useEffect(() => {
    bubbleRef.current?.children[picked]?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  useLayoutEffect(() => {
    if (moveTo.current !== null) textAreaRef.current?.setSelectionRange(moveTo.current, moveTo.current);
    moveTo.current = null;
  });

  /** Changes the text, with the cursor at `at` in it. */
  function changeText(text: string, at: number) {
    setInput(text);
    setCursor(at);
    setPicked(0);
    const next = showCommands(text, known);
    // Where the textarea already has it, such as while typing, the cursor is there too
    if (next.text !== textAreaRef.current?.value) moveTo.current = toShown(next.chips, at);
  }

  /** Puts the command in place of what was typed for it, which makes it a chip. */
  function pick(command: SlashCommand) {
    if (!typing) return;
    const done = completeCommand(input, typing, command.command);
    changeText(done.text, done.cursor);
    textAreaRef.current?.focus();
  }

  function removeChip(chip: Chip) {
    changeText(cutOut(input, chip.start, chip.end), chip.start);
    // Not on mobile, where focus opens the keyboard
    if (!isNarrowViewport()) textAreaRef.current?.focus();
  }

  /** The bubble's keys: arrows pick a command, Tab (and Enter, for a word that is not a command yet) puts it in, Escape closes it. */
  function onCommandKey(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!bubble.length) return false;
    if (e.key === "Escape") {
      setDismissed(input);
      return true;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && bubble.length > 1) {
      setPicked((active + (e.key === "ArrowDown" ? 1 : bubble.length - 1)) % bubble.length);
      return true;
    }
    const whole = bubble.some((c) => c.command === typing?.word);
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !whole && !e.nativeEvent.isComposing)) {
      pick(bubble[active]);
      return true;
    }
    return false;
  }

  function onChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const edited = editText(input, shown, e.target.value, e.target.selectionStart);
    changeText(edited.text, edited.cursor);
  }

  function onSelect(e: React.SyntheticEvent<HTMLTextAreaElement>) {
    const { selectionStart: at, selectionEnd } = e.currentTarget;
    if (at !== selectionEnd) return setCursor(null);
    // The cursor does not stop in a chip: it goes on to the side it did not come from
    const inside = shown.chips.find((c) => c.shownStart < at && at < c.shownEnd);
    const to = !inside ? at : cursor !== null && cursor >= inside.end ? inside.shownStart : inside.shownEnd;
    if (inside) e.currentTarget.setSelectionRange(to, to);
    setCursor(toPlain(shown.chips, to));
  }

  return {
    textAreaRef, input, setInput, known, shown, setCursor, onSelect, onChange,
    bubbleRef, bubble, active, pick, removeChip, onCommandKey,
  };
}
