// Takes the user's secrets (see userSecrets.ts) out of text: every exact
// occurrence of a secret's value becomes [secret:HANDLE], also written as a
// URL, HTML or JSON writes it (an email address in any case), and inside URLs
// once they are decoded. It runs on the server, on everything a model gets and
// everything the chat view gets, so a secret never reaches a model or the
// browser, also when an agent makes a mistake with one. Nothing like a secret
// is matched, only the secret; a placeholder is never replaced again, so
// redacting twice changes nothing.

export type SecretValue = { handle: string; value: string };

// Placeholders already in a text: kept as they are
const PLACEHOLDER = String.raw`\[secret:[A-Za-z][A-Za-z0-9_]*\]`;

export const placeholder = (handle: string) => `[secret:${handle}]`;

// The keys of the chat view's and the live stream's objects that hold text (messages, trace
// items, tool steps, checkpoints, errors, titles); ids, names and the like are left as they are
const TEXT_KEYS = new Set(["content", "thinking", "reasoning", "text", "label", "detail", "chunk", "source", "error", "summary", "title", "query", "failure"]);

/**
 * Text that streams in pieces, such as a model's reply: each piece comes out
 * at once, except an end that could be the start of a secret, which waits
 * for the next piece (or flush).
 */
export type StreamRedactor = { push(piece: string): string; flush(): string };

export type Redactor = {
  /** False when the user has no secrets: then every function returns what it gets. */
  active: boolean;
  text(text: string): string;
  /** Every string in a JSON value, such as a tool call's arguments. */
  deep<T>(value: T): T;
  /** The strings under the text keys (TEXT_KEYS) of a JSON value, at any depth, such as the chat view's messages. */
  fields<T>(value: T): T;
  stream(): StreamRedactor;
};

const same = <T>(value: T) => value;

export const NO_REDACTION: Redactor = {
  active: false,
  text: same,
  deep: same,
  fields: same,
  stream: () => ({ push: same, flush: () => "" }),
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The strings of `value` that `pick` accepts by their key, through `change`; the rest as it is. */
function mapStrings(value: unknown, change: (text: string) => string, pick: (key: string | null) => boolean, key: string | null): unknown {
  if (typeof value === "string") return pick(key) ? change(value) : value;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change, pick, key));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, change, pick, k)]));
  }
  return value;
}

/** KMP's failure function: for each prefix of `s`, the length of its longest proper prefix that is also its suffix. */
function failure(s: string): Int32Array {
  const fail = new Int32Array(s.length);
  let k = 0;
  for (let i = 1; i < s.length; i++) {
    while (k > 0 && s[i] !== s[k]) k = fail[k - 1];
    if (s[i] === s[k]) k++;
    fail[i] = k;
  }
  return fail;
}

// An email address: matched in any case, as sites change the case of its letters
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const HTML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * The forms a secret's value is written in, the value itself first: in URLs
 * (percent-encoded, as encodeURIComponent and Python's quote do it, with
 * upper or lower case hex, and as a form encodes it), in HTML and in JSON.
 * Each is the same value written another way, matched exactly. `fold`: an
 * email address, matched in any case.
 */
export function secretForms(value: string): { text: string; fold: boolean }[] {
  const fold = EMAIL.test(value);
  const encoded = encodeURIComponent(value);
  const quoted = encoded.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = json.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const forms = [
    value,
    encoded,
    quoted,
    ...[encoded, quoted].map((e) => e.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())),
    encoded.replace(/%20/g, "+"),
    value.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]),
    value.replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]).replace(/&#39;/g, "&#x27;"),
    value.replace(/@/g, "&#64;"),
    value.replace(/@/g, "&#x40;"),
    json,
    json.replace(/\//g, "\\/"),
    // As JSON encoders that keep to ASCII write it, also with slashes escaped (PHP)
    ascii,
    ascii.replace(/\//g, "\\/"),
  ];
  return [...new Set(forms.filter(Boolean))].map((text) => ({ text, fold }));
}

/** A pattern that matches `text` exactly, or in any case of its letters with `fold`. */
function formPattern(text: string, fold: boolean): string {
  if (!fold) return escapeRegExp(text);
  return [...text]
    .map((c) => {
      const lower = c.toLowerCase();
      const upper = c.toUpperCase();
      return lower !== upper && lower.length === 1 && upper.length === 1 ? `[${escapeRegExp(lower)}${escapeRegExp(upper)}]` : escapeRegExp(c);
    })
    .join("");
}

// Runs of a URL or of other text with at least one percent escape in them: what is decoded and checked again
const ENCODED_RUN = /[^\s"'<>()[\]{}`]*%[0-9A-Fa-f]{2}[^\s"'<>()[\]{}`]*/g;
// The parts of a URL between its own delimiters
const URL_DELIMITERS = /([/?&=#;,:])/;

/** `text` with its percent escapes decoded; an escape that does not decode stays as it is. */
function percentDecode(text: string, plus: boolean): string {
  const spaced = plus ? text.replace(/\+/g, " ") : text;
  return spaced.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** What `text` can mean once decoded, up to three times over (double encoding), with and without + for spaces. */
function decodings(text: string): string[] {
  const out = new Set<string>();
  for (const plus of [false, true]) {
    let current = text;
    for (let i = 0; i < 3; i++) {
      const next = percentDecode(current, plus);
      if (next === current) break;
      out.add(next);
      current = next;
    }
  }
  return [...out];
}

/**
 * A redactor for the secrets `secrets` (all of the user's). Two handles with
 * the same value: the first one names it. A secret that contains another is
 * matched first. Every form of a secret is matched (see secretForms); in
 * text, a run with percent escapes, such as a URL, is also checked decoded.
 */
export function createRedactor(secrets: SecretValue[]): Redactor {
  // Each form of each secret, and the handle it stands for; in any case for an email address
  const exact = new Map<string, string>();
  const folded = new Map<string, string>();
  const forms: { text: string; fold: boolean }[] = [];
  for (const { handle, value } of secrets) {
    if (!value) continue;
    for (const form of secretForms(value)) {
      const map = form.fold ? folded : exact;
      const key = form.fold ? form.text.toLowerCase() : form.text;
      if (map.has(key)) continue;
      map.set(key, handle);
      forms.push(form);
    }
  }
  if (!forms.length) return NO_REDACTION;
  forms.sort((a, b) => b.text.length - a.text.length);
  const handleOf = (match: string) => exact.get(match) ?? folded.get(match.toLowerCase())!;

  const pattern = new RegExp(`${PLACEHOLDER}|(${forms.map((f) => formPattern(f.text, f.fold)).join("|")})`, "g");
  const plain = (input: string) => input.replace(pattern, (match, secret?: string) => (secret === undefined ? match : placeholder(handleOf(secret))));
  const contains = (input: string) => {
    for (const match of input.matchAll(pattern)) if (match[1] !== undefined) return true;
    return false;
  };

  // What a text can mean, the most decoded first (a longer secret inside it is then whole), then as it is
  const readings = (text: string) => [...decodings(text).sort((a, b) => a.length - b.length), text];

  /**
   * A run with percent escapes, such as a URL: each part between its
   * delimiters that holds a secret, as it is or decoded, redacted in the
   * reading that has it; a secret over the delimiters, the whole run.
   */
  function decodedRun(run: string): string {
    if (!readings(run).some(contains)) return run;
    const parts = run.split(URL_DELIMITERS);
    for (let i = 0; i < parts.length; i += 2) {
      const reading = readings(parts[i]).find(contains);
      if (reading !== undefined) parts[i] = plain(reading);
    }
    const rebuilt = parts.join("");
    const whole = readings(rebuilt).find(contains);
    return whole === undefined ? rebuilt : plain(whole);
  }

  // Runs with percent escapes first: a shorter secret replaced before would split a longer one encoded in them
  const text = (input: string) => {
    if (typeof input !== "string" || !input) return input;
    return plain(input.includes("%") ? input.replace(ENCODED_RUN, decodedRun) : input);
  };

  function stream(): StreamRedactor {
    // Per form of a secret: how much of its start the text so far ends with (KMP), never all of it
    const states = forms.map((f) => {
      const value = f.fold ? f.text.toLowerCase() : f.text;
      return { value, fold: f.fold, fail: failure(value), at: 0 };
    });
    let held = "";
    return {
      push(piece) {
        if (!piece) return "";
        for (let i = 0; i < piece.length; i++) {
          const raw = piece[i];
          const lower = raw.toLowerCase();
          for (const state of states) {
            const ch = state.fold ? lower : raw;
            let at = state.at;
            while (at > 0 && state.value[at] !== ch) at = state.fail[at - 1];
            if (state.value[at] === ch) at++;
            if (at === state.value.length) at = state.fail[at - 1];
            state.at = at;
          }
        }
        const all = held + piece;
        // The longest end that could still become a secret waits; nothing before it can
        let cut = all.length - Math.min(all.length, Math.max(...states.map((s) => s.at)));
        // A secret that starts before the cut is complete: it goes out whole, replaced
        pattern.lastIndex = 0;
        for (const match of all.matchAll(pattern)) {
          if (match.index >= cut) break;
          if (match.index + match[0].length > cut) cut = match.index + match[0].length;
        }
        held = all.slice(cut);
        return text(all.slice(0, cut));
      },
      flush() {
        const out = text(held);
        held = "";
        for (const state of states) state.at = 0;
        return out;
      },
    };
  }

  return {
    active: true,
    text,
    deep: <T>(value: T) => mapStrings(value, text, () => true, null) as T,
    fields: <T>(value: T) => mapStrings(value, text, (key) => key !== null && TEXT_KEYS.has(key), null) as T,
    stream,
  };
}
