// Skills (see server/skills.ts) and the chat's slash commands: shared by the
// skills page, the agents page, the composer and the server.

// Most characters of a skill's parts
export const MAX_SKILL_NAME = 80;
export const MAX_SKILL_DESCRIPTION = 500;
export const MAX_SKILL_BODY = 20_000;
export const MAX_SKILL_COMMAND = 32;

/** A slash command as the composer offers it: without its slash, and what it does. `alone`: it takes nothing after it. */
export type SlashCommand = { command: string; description: string; alone?: boolean };

// The commands the chat has itself: a skill cannot take their names
export const BUILTIN_COMMANDS: readonly SlashCommand[] = [
  { command: "compact", description: "Summarises the conversation so far, so that the model has room to go on." },
  { command: "clear", description: "Starts a new chat.", alone: true },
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

/** The command a message starts with, without its slash, such as "review" for "/review this code"; null when none. */
export function leadingCommand(message: string): string | null {
  const match = /^\/([^\s/]+)(?:\s|$)/.exec(message.trimStart());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Splits the composer's text into the one of `commands` that will be applied,
 * once a space follows it, and the text after that space. Without one, all of
 * it is text: also after a command that takes none, which then is not applied.
 */
export function splitCommand(text: string, commands: readonly SlashCommand[]): { command: SlashCommand | null; rest: string } {
  const word = /^\/(\S+)\s/.exec(text);
  const command = word && commands.find((c) => c.command === word[1].toLowerCase());
  if (!command) return { command: null, rest: text };
  const rest = text.slice(word[0].length);
  return command.alone && rest.trim() ? { command: null, rest: text } : { command, rest };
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
