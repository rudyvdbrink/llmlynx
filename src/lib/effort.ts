// The effort of a chat: how much the model thinks before it answers. Models
// differ in what it can be set to (see server/chat/providers/models.ts): some only take
// it on or off, some take named levels, and some do not think at all. The
// chat's effort control (app/chat/components/EffortPopover.tsx) shows what the
// chosen model takes, and the value the user picks goes with each message
// (POST /api/chat). It is kept, with the conversation and for the user's next
// chats, together with the values it was picked from: a model that takes other
// values starts from its own default.

export type EffortValue = boolean | string;

/** What a model's effort can be set to, from least to most, and what it uses when nothing is set. */
export type EffortChoices = { values: EffortValue[]; default: EffortValue | null };

/** An effort the user set, as it is kept: the value, and all the values the model took that it was set for. */
export type KeptEffort = { value: EffortValue; values: EffortValue[] };

// Named levels from least to most, as Ollama's models and OpenRouter's catalog name them
const LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

// A level name is short; anything longer is not one
const MAX_NAME_LENGTH = 32;

/** True for a value the effort can be set to: on or off, or the name of a level. */
export const isEffortValue = (value: unknown): value is EffortValue =>
  typeof value === "boolean" || (typeof value === "string" && value.length > 0 && value.length <= MAX_NAME_LENGTH);

/** What the control calls a value. */
export function effortLabel(value: EffortValue): string {
  if (value === false) return "Off";
  if (value === true) return "On";
  return LABELS[value] ?? value.charAt(0).toUpperCase() + value.slice(1);
}

// Some models name on and off as levels, next to or instead of true and false
const asValue = (value: EffortValue): EffortValue => (value === "off" ? false : value === "on" ? true : value);

function rank(value: EffortValue): number {
  if (value === false) return -2;
  if (value === true) return -1;
  const at = LEVEL_ORDER.indexOf(value);
  return at >= 0 ? at : LEVEL_ORDER.length;
}

/**
 * The choices a model reports, as the control shows them: from least to most,
 * each once, with "off" and "on" as false and true. Null when there is nothing
 * to choose: a model that cannot think reports only false, or nothing.
 */
export function toEffortChoices(values: readonly EffortValue[], fallback: EffortValue | null): EffortChoices | null {
  const seen = new Set<EffortValue>();
  const choices: EffortValue[] = [];
  for (const raw of values) {
    const value = asValue(raw);
    if (seen.has(value)) continue;
    seen.add(value);
    choices.push(value);
  }
  if (choices.length < 2) return null;
  // A stable sort: levels the order does not know keep the model's order, after the known ones
  choices.sort((a, b) => rank(a) - rank(b));
  const preset = fallback === null ? null : asValue(fallback);
  return { values: choices, default: preset !== null && seen.has(preset) ? preset : null };
}

/** How the control shows the choices: a switch for on and off, a slider over levels. */
export type EffortControl = "toggle" | "slider";

export function effortControl(choices: EffortChoices): EffortControl {
  return choices.values.every((value) => typeof value === "boolean") ? "toggle" : "slider";
}

/** `value` when the model takes it, otherwise null: the model then uses its default. */
export function validEffort(choices: EffortChoices | null, value: unknown): EffortValue | null {
  if (!choices || !isEffortValue(value)) return null;
  const wanted = asValue(value);
  return choices.values.includes(wanted) ? wanted : null;
}

// More values than any model has
const MAX_VALUES = 32;

/** `raw`, such as a stored effort, as a kept effort; null when it is not one. */
export function toKeptEffort(raw: unknown): KeptEffort | null {
  const { value, values } = (raw && typeof raw === "object" ? raw : {}) as { value?: unknown; values?: unknown };
  if (!isEffortValue(value) || !Array.isArray(values) || values.length > MAX_VALUES || !values.every(isEffortValue)) return null;
  return values.includes(value) ? { value, values } : null;
}

/**
 * What a kept effort is for a model with `choices`: its value when the model
 * takes the same values as the one it was set for, otherwise null, for the
 * default. The same name does not mean the same on a model with other levels.
 */
export function carriedEffort(choices: EffortChoices | null, kept: KeptEffort | null): EffortValue | null {
  if (!choices || !kept || kept.values.length !== choices.values.length) return null;
  return choices.values.every((value) => kept.values.includes(value)) ? validEffort(choices, kept.value) : null;
}
