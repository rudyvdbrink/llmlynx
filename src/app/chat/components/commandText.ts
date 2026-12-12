// The text in the composer, with its slash commands as chips. A textarea only
// holds text, so a chip is drawn over the command in it (see Composer.tsx), and
// the room the chip takes around the command is in the text: figure spaces, one
// before it, and three after it for its remove button. They are as wide as a
// digit in any font, and no line breaks at them. So the text wraps, scrolls and
// moves the cursor around chips by itself, with any keyboard. The composer's
// own text, and what is sent, has no such spaces.

import { cutOut, findCommands } from "@/lib/skills";

const BEFORE = "\u2007";
export const AFTER = "\u2007\u2007\u2007";
const WITH_ROOM = /\u2007(\/[a-z0-9][a-z0-9_-]*)\u2007{3}/gi;

/** A command shown as a chip: where it is in the text, and in the shown text with the room around it. */
export type Chip = { command: string; start: number; end: number; shownStart: number; shownEnd: number };

/** The text as the textarea has it. */
export type ShownText = { text: string; chips: Chip[] };

/** Shows the commands in `text` as chips, but not one the text ends with, which may still be being typed. */
export function showCommands(text: string, known: readonly string[]): ShownText {
  const chips: Chip[] = [];
  let shown = "";
  let from = 0;
  for (const { command, start, end } of findCommands(text, known)) {
    if (end === text.length) break;
    shown += text.slice(from, start);
    const shownStart = shown.length;
    shown += BEFORE + text.slice(start, end) + AFTER;
    chips.push({ command, start, end, shownStart, shownEnd: shown.length });
    from = end;
  }
  return { text: shown + text.slice(from), chips };
}

/** The text of what a textarea shows, or of a part copied from it: without the room around the commands. */
export const plainText = (shown: string) => shown.replace(WITH_ROOM, "$1");

/** Where the position `at` in the shown text is in the text. */
export function toPlain(chips: Chip[], at: number): number {
  let room = 0;
  for (const chip of chips) {
    if (at <= chip.shownStart) break;
    if (at < chip.shownEnd) return Math.min(chip.end, chip.start + Math.max(0, at - chip.shownStart - BEFORE.length));
    room += BEFORE.length + AFTER.length;
  }
  return at - room;
}

/** Where the position `at` in the text is in the shown text: right after a command, that is after its chip. */
export function toShown(chips: Chip[], at: number): number {
  let room = 0;
  for (const chip of chips) {
    if (at <= chip.start) break;
    if (at < chip.end) return chip.shownStart + BEFORE.length + at - chip.start;
    room += BEFORE.length + AFTER.length;
  }
  return at + room;
}

/**
 * The text after the user changed what the textarea shows from `shown` (of
 * `text`) to `next`, with the cursor now at `cursor` in it: the changed text,
 * and where the cursor is in that. What deletes a part of a chip deletes all
 * of it; what is typed into one makes it text again.
 */
export function editText(text: string, shown: ShownText, next: string, cursor: number): { text: string; cursor: number } {
  const old = shown.text;
  // What is the same after the cursor, and then before it, did not change
  let tail = 0;
  const mostTail = Math.min(next.length - cursor, old.length);
  while (tail < mostTail && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  let start = 0;
  const mostStart = Math.min(old.length, next.length) - tail;
  while (start < mostStart && old[start] === next[start]) start++;
  const end = old.length - tail;

  const typed = plainText(next.slice(start, next.length - tail));
  const from = toPlain(shown.chips, start);
  const to = toPlain(shown.chips, end);
  // The chips that lost a part
  const broken = end > start ? shown.chips.filter((c) => c.shownStart < end && c.shownEnd > start) : [];
  const first = Math.min(from, broken[0]?.start ?? from);
  const last = Math.max(to, broken.at(-1)?.end ?? to);
  if (broken.length && !typed) return { text: cutOut(text, first, last), cursor: first };
  const upToCursor = plainText(next.slice(start, Math.max(start, Math.min(cursor, next.length - tail))));
  return { text: text.slice(0, first) + typed + text.slice(last), cursor: first + upToCursor.length };
}

/** A command being typed: where its slash is, and the part of its name before the cursor. */
export type TypedCommand = { start: number; word: string };

/** The command the user is typing with the cursor at `cursor`, anywhere in the text; null when they are not. */
export function typedCommand(text: string, shown: ShownText, cursor: number | null): TypedCommand | null {
  if (cursor === null || shown.chips.some((c) => c.start < cursor && cursor <= c.end)) return null;
  const match = /(?<!\S)\/([^\s/]*)$/.exec(text.slice(0, cursor));
  return match && { start: match.index, word: match[1].toLowerCase() };
}

/** Puts `command` in the place of what was typed for it, with a space after it, and the cursor after that. */
export function completeCommand(text: string, typed: TypedCommand, command: string): { text: string; cursor: number } {
  let rest = text.slice(typed.start + 1 + typed.word.length);
  // The rest of the word goes too when it is the command's; otherwise the command was typed right before other text
  const after = /^\S*/.exec(rest)![0];
  if (command.startsWith(typed.word + after.toLowerCase())) rest = rest.slice(after.length);
  const before = `${text.slice(0, typed.start)}/${command}`;
  return { text: before + (/^\s/.test(rest) ? "" : " ") + rest, cursor: before.length + 1 };
}
