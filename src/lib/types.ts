// Types shared by the client and the API routes.

import type { AgentSettings } from "./agentSettings";
import type { KeptEffort } from "./effort";
import type { ToolAvailability, ToolIcon } from "./agentTools";
import type { FileCard } from "./files";

export type Role = "user" | "assistant" | "system";

// `images` (on the server only) are the images the model gets with the message, base64
export type ChatMessage = { role: Role; content: string; images?: { mimeType: string; data: string }[] };

// What the user chose when a reply paused over flagged content from the internet: go on without it,
// or mark it fine (the flag is a false positive), so the model gets it after all
export type PauseDecision = "remove" | "fine";

// How such a pause ended: with that choice, or without one. "timeout": nobody chose in time, so the
// reply went on without the content. "stop": the reply was stopped.
export type PauseOutcome = PauseDecision | "timeout" | "stop";

// What the user chose when a reply in a tainted chat asked before running code: run it, or go on without
export type ApprovalDecision = "run" | "skip";

// What the security checks found in a tool's result, which the model then did
// not get (unless the user marked it fine): text that looks like instructions
// aimed at the model ("injection"), malware ("virus"), or content that could
// not be checked ("unchecked").
export type StepSecurity = {
  flag: "injection" | "virus" | "unchecked";
  score?: number; // the classifier's score, 0 to 1
  source?: string; // what was flagged: a page's host, or a file name
  decision?: PauseOutcome; // how the reply's pause over it ended, once it did
  chunk?: string; // injection: the text the classifier flagged (its chunk with the highest score), for the user only
  falsePositive?: boolean; // injection: the user marked the flag a false positive, so it no longer taints the chat
};

// A tool the model called while working on a reply, as the chat view shows it.
// /api/chat sends these as { tool } lines; `label` says what the tool does or did.
export type ToolStep = {
  id: string;
  name: string;
  label: string;
  icon: ToolIcon;
  state: "running" | "done" | "error";
  subagent?: SubagentTrace;
  failure?: string;
  attachmentId?: string; // a screenshot, served by /api/attachments/:id
  security?: StepSecurity;
  // Set on a call that runs code in a tainted chat: the user is asked first, and `decision` is their
  // answer. `detail` is what would run: the code, or the packages to install
  approval?: { decision?: ApprovalDecision; detail?: string };
  pauseId?: string; // set while the reply waits for the user's choice about this step
  rowId?: string; // the stored step, on one flagged as a prompt injection: to mark the flag a false positive
};

export type SubagentTrace = {
  runId: string;
  batch: string;
  query: string;
  trace: TraceItem[];
  status?: ReplyStatus | "queued";
  error?: string;
};

// A checkpoint: from here on the model gets `summary` in place of the steps
// before it (see server/chat/context/checkpoint.ts). "user": asked for with /compact;
// "auto": made because the model's context window was full. `canUndo`: it can
// still be taken back, as nothing was said since.
export type Checkpoint = { id: string; summary: string; by: "user" | "auto"; canUndo?: boolean };

// A queued user message delivered between tool rounds. The queue id links the
// live event to the pending bubble, even when the POST response arrives late.
export type Interjection = { id: string; requestId?: string; content: string; commands: string[]; files?: FileCard[] };

// What a model did while it worked on a reply, in order: its reasoning, the
// text it wrote to the user, the tools it called, and the checkpoints that
// were made while it worked. See lib/trace.ts.
export type TraceItem =
  | { kind: "user"; message: Interjection }
  | { kind: "reasoning"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; step: ToolStep }
  | { kind: "checkpoint"; checkpoint: Checkpoint };

// A message as shown in the chat view. A reply's `trace` is everything it did,
// its text included, and its `content` that text in one piece (what its copy
// button takes). `files` are the files the user attached or the agent created,
// and `error` says why a reply failed. A reply's `imageFiles` are the image files
// the names in its text are matched against (see lib/inlineImages.ts): while
// it streams, those of the sandbox; once stored, those its text showed. A
// message with `checkpoint` is not one of the conversation: it marks where the
// user had the conversation summarised. `commands` are the slash commands of a
// user message that gave the model a skill; a message that is being sent has none yet.
export type DisplayMessage = ChatMessage & {
  commands?: string[];
  trace?: TraceItem[];
  files?: FileCard[];
  imageFiles?: FileCard[];
  error?: string;
  checkpoint?: Checkpoint;
};

// What a model is busy with before its reply starts, sent as { status } lines by /api/chat.
// "reading": the files the user attached are read first. "compacting": it
// writes the summary of a checkpoint, as its context window is full.
export type ReplyStatus = "reading" | "loading" | "thinking" | "compacting";

// How full the model's context window is, for the chat view's indicator: `used`
// tokens of the `full` ones at which older steps are cleared or summarised.
export type ContextFill = { used: number; full: number };

// Work that runs for a conversation on the server, apart from the request that
// started it (see server/chat/runtime/jobs.ts): a reply, or a compaction the user asked
// for. `after` is the position of the conversation's last step before the
// job's own steps; `requestId` is that of the send that started it.
export type JobInfo = { id: string; kind: "reply" | "compact"; after: number; requestId?: string };

// A message waiting for a tool batch or the job to finish.
// See server/chat/runtime/queue.ts. `error` says why it
// could not be sent then: it waits until the user cancels it.
export type QueueItem = { id: string; content: string; files?: FileCard[]; error?: string; requestId?: string };

export type SessionUser = { id: string; email: string };

export type ConversationSummary = {
  id: string;
  title: string | null;
  model: string | null; // a selection string, see lib/selection.ts
  pinnedAt: string | null;
  cost: number | null; // US dollars spent at OpenAI and OpenRouter; null when no reply came from them
  createdAt: string;
  updatedAt: string;
};

export type ConversationWithMessages = ConversationSummary & {
  // The user's messages and the replies; a reply that used tools is one message
  // whose trace holds its reasoning, text and tool calls in order
  messages: {
    id: string;
    role: Role;
    content: string;
    commands?: string[]; // a user message's: the slash commands that gave the model a skill
    trace?: TraceItem[];
    files?: FileCard[];
    imageFiles?: FileCard[]; // a reply's: the image files its text shows
    checkpoint?: Checkpoint;
    createdAt: string;
  }[];
  // How full the model's context window was after its last reply; null when that is not known
  context: ContextFill | null;
  // The effort the user set for it (see lib/effort.ts); null while its model uses its own default
  effort?: KeptEffort | null;
  maxToolCalls?: number | null;
  // The job that runs for it: `messages` end with the step before it, and /api/live sends the rest
  job: JobInfo | null;
  // The messages that wait for it
  queue: QueueItem[];
};

// One of the user's secrets as the account and agents pages show it: never its value.
export type SecretSummary = {
  id: string;
  handle: string; // what agents call it by, such as EMAIL_PASSWORD
  description: string; // what it is for, which agents allowed to use it are told
  createdAt: string;
  updatedAt: string;
};

// One of the user's skills as the agents page and the chat list it: without its text.
export type SkillSummary = {
  id: string;
  name: string; // what agents load it by
  description: string; // what it is for, which agents it is chosen for are told
  command: string | null; // its slash command without the slash, such as "review"
  createdAt: string;
  updatedAt: string;
};

// A skill with its text, as the skills page edits it.
export type SkillDetail = SkillSummary & { body: string };

export type AgentSummary = {
  id: string;
  name: string;
  baseModel: string;
  systemPrompt?: string | null;
  maxToolCalls?: number;
  createdAt: string;
  updatedAt: string;
};

// What an agent can have with its base model, as GET /api/agents/base-model returns it.
export type BaseModelInfo = {
  tools: ToolAvailability[];
  contextLength: number | null; // the longest context window the model supports; null when unknown
  maxOutput: number | null; // the most tokens one reply can have; null when unknown
  options: string[] | null; // the keys of the options the model takes (lib/agentSettings.ts); null when unknown
  reasoning: string[] | null; // what its reasoning option can be set to; null when it has no such option
  defaults: AgentSettings; // the model's own values for its options, as far as they are known
};

// Whether an agent can be used now, as GET /api/agents/status returns it per agent.
export type AgentStatus = {
  unavailable: string | null; // why it cannot be used now, such as "Ollama cannot be reached"
  expiresOn: string | null; // YYYY-MM-DD when its provider has announced the end of its base model
};
