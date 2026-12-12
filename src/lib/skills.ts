// Skills (see server/skills.ts) and the chat's slash commands: shared by the
// skills page, the agents page, the composer and the server.

// Most characters of a skill's parts
export const MAX_SKILL_NAME = 80;
export const MAX_SKILL_DESCRIPTION = 500;
export const MAX_SKILL_BODY = 20_000;
export const MAX_SKILL_COMMAND = 32;

/** A slash command as the composer offers it: without its slash, and what it does. */
export type SlashCommand = { command: string; description: string };

// The commands the chat has itself: a skill cannot take their names
export const BUILTIN_COMMANDS: readonly SlashCommand[] = [
  { command: "compact", description: "Summarises the conversation so far, so that the model has room to go on." },
  { command: "clear", description: "Starts a new chat." },
];

// A command as typed after the slash: lowercase letters, digits, - and _, starting with a letter or digit
const COMMAND = /^[a-z0-9][a-z0-9_-]*$/;

/** The command to store: without a slash, lowercase; "" for none. */
export const normalizeCommand = (input: string) => input.trim().replace(/^\//, "").toLowerCase();

/** Returns an error message for an unusable (normalized) command, or null. "" is none, which is fine. */
export function commandError(command: string): string | null {
  if (!command) return null;
  if (command.length > MAX_SKILL_COMMAND) return `Command too long (max ${MAX_SKILL_COMMAND})`;
  if (!COMMAND.test(command)) return "A command has lowercase letters, digits, - and _ only, such as review";
  if (BUILTIN_COMMANDS.some((c) => c.command === command)) return `/${command} is a command of the chat itself`;
  return null;
}

// A command in a text: a word of its own after a slash, also with punctuation after it. Not /etc/hosts, and/or, or a URL.
const COMMAND_WORD = /(?<!\S)\/([a-z0-9][a-z0-9_-]*)(?=[.,;:!?)]*(?:\s|$))/gi;

/** A command in a text: without its slash, and where it is, with its slash. */
export type FoundCommand = { command: string; start: number; end: number };

/** Those of the commands `known` that are in `text`, anywhere, in order. */
export function findCommands(text: string, known: readonly string[]): FoundCommand[] {
  if (!known.length) return [];
  return [...text.matchAll(COMMAND_WORD)].flatMap((match) => {
    const command = match[1].toLowerCase();
    return known.includes(command) ? [{ command, start: match.index, end: match.index + match[0].length }] : [];
  });
}

/** `text` without the part from `start` to `end`, and without the space that would be left double, or at the start. */
export function cutOut(text: string, start: number, end: number): string {
  const spaced = start === 0 || /\s/.test(text[start - 1]);
  return text.slice(0, start) + text.slice(spaced && text[end] === " " ? end + 1 : end);
}

/** `text` without the command `command`. */
export function withoutCommand(text: string, command: string): string {
  return findCommands(text, [command])
    .reverse()
    .reduce((rest, found) => cutOut(rest, found.start, found.end), text)
    .trim();
}

/**
 * The skills an agent is told about, from a request: the ids of the user's
 * skills, without duplicates. null and undefined mean none. Which of them are
 * the user's own is checked on the server.
 */
export function validateAgentSkills(input: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
  if (input == null) return { ok: true, value: [] };
  if (!Array.isArray(input) || input.some((id) => typeof id !== "string" || !id || id.length > 64)) {
    return { ok: false, message: "skills must be a list of skill ids" };
  }
  return { ok: true, value: [...new Set(input as string[])] };
}
