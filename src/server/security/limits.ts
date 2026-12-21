// The fixed numbers of the security layer: the timeouts of the scanners, and
// how long things are kept. None of them is a setting.

// --- Scanners (scan.ts)
/**
 * How long the guard may work on the text of a tool result; text that needs
 * longer is too long. Only its own work counts: a text waits its turn behind
 * the texts of other tool calls and chats, however long that takes.
 */
export const TOOL_GUARD_BUDGET_MS = 20_000;
/** How long the guard may work on the start of a download's text, which the model gets with it: the most it allows (tools/guard) */
export const FILE_GUARD_BUDGET_MS = 170_000;
/**
 * How long the app waits for the guard's answer, the wait behind other texts
 * included. Only a guard that stopped answering takes this long.
 */
export const GUARD_ANSWER_TIMEOUT_MS = 15 * 60 * 1000;
/** How long the virus scans of a tool result may take, together */
export const TOOL_SCAN_TIMEOUT_MS = 20_000;
/** How long the virus scan of a file may take */
export const UPLOAD_VIRUS_TIMEOUT_MS = 30_000;
/** How many injection verdicts are remembered, by the hash of their text */
export const VERDICT_CACHE_SIZE = 500;

// --- Dialogs and drafts
/**
 * How long a paused reply waits for an answer. Without one, it goes on without
 * the flagged content, or stops when it asked to run code
 */
export const PAUSE_TIMEOUT_MS = 10 * 60 * 1000;
/** A file that was attached but never sent is deleted after this long */
export const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Attached files checked at once, as many as the files server converts at once */
export const MAX_UPLOADS_AT_ONCE = 2;
