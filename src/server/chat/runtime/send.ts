// What starts the jobs of a conversation (see jobs.ts): a message the user
// sends (POST /api/chat) starts a reply, or, while a job of the conversation
// runs, waits in its queue until a tool batch or the job ends. /compact starts a
// compaction. When a job ends, the next queued message of the user's
// conversations is sent, as far as MAX_REPLIES_PER_USER allows. All of this
// happens in turn per user, so two sends never both start a reply, and a
// queued message is never sent twice.

import { prisma } from "@/server/db/prisma";
import { MAX_REPLIES_PER_USER } from "@/server/config";
import { currentFiles } from "@/server/files/store";
import { prepareMessageFiles } from "@/server/files/prepare";
import { UploadRefused } from "@/server/files/uploads";
import { roomError } from "@/server/sandbox/room";
import { createAuditLog } from "@/server/security/audit";
import { openSecurity } from "@/server/security/engine";
import { textBudget } from "@/server/tools/definitions";
import { attachAccept, hasFileTools } from "@/server/tools/policy";
import { fileProblem, type FileCard } from "@/lib/files";
import { parseSelection, toSelection } from "@/lib/selection";
import type { Checkpoint, Interjection, JobInfo, QueueItem } from "@/lib/types";
import { interjectionView } from "../context/view";
import type { StreamRequest } from "../providers/stream";
import { createBudget } from "../context/budget";
import { makeCheckpoint, SummaryFailed } from "../context/checkpoint";
import type { ContextConfig } from "../context/context";
import { commandSkills } from "@/server/skills";
import { conversationControls, preferredEffort, saveEffort } from "../persistence/controls";
import {
  messageFiles,
  resolveConversation,
  saveCheckpointStep,
  saveCommandSkills,
  saveMemory,
  saveUserMessage,
} from "../persistence/conversation";
import { createAssistantReply } from "../persistence/reply";
import { addConversationCost } from "../persistence/cost";
import { isRunning, lastReplyWent, ndjsonLine, runningCount, runningJob, startJob, stopJob, takeFailure } from "./jobs";
import { memoryInView, workingMemory } from "../context/memory";
import { streamOllamaChat } from "../providers/ollama";
import { streamOpenAIChat } from "../providers/openai";
import {
  addToQueue,
  announceQueue,
  findQueued,
  hasQueue,
  holdQueued,
  nextQueued,
  queuedConversations,
  takeQueue,
  takeQueued,
  type Queued,
} from "./queue";
import { askModel, chatSetup, chatView, chatWindow, fileOptions, redactView, resolveTarget, type ChatSetup, type Target } from "./target";
import type { EffortValue } from "@/lib/effort";

/** Why a send or a compaction was refused, with its HTTP status. */
export type Refusal = { error: string; status: number };

const TOO_MANY = `You have ${MAX_REPLIES_PER_USER} replies running. Send this when one of them is done.`;
const RUNNING = "A reply is running. Compact the conversation when it is done.";
const AFTER_FAILURE = "Not sent, as the reply before it failed.";

// On globalThis: the routes that send, stop and take back may each get their own copy of this module
const store = globalThis as { llmlynxSendTurns?: Map<string, Promise<unknown>> };
const turns = (store.llmlynxSendTurns ??= new Map<string, Promise<unknown>>());

/** Runs `work` once the user's work before it is done; the user's sends, stops and drains take turns. */
function inTurn<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const before = turns.get(userId) ?? Promise.resolve();
  const result = before.then(work, work);
  const after = result.catch(() => {});
  turns.set(userId, after);
  void after.then(() => {
    if (turns.get(userId) === after) turns.delete(userId);
  });
  return result;
}

/**
 * A chat's NDJSON stream that starts with the `first` lines, then gets the
 * rest of its work done (`start`, such as reading the user's files) before the
 * reply itself streams. Cancelling it stops that work, or cancels the reply.
 */
function afterPreparing(
  first: object[],
  start: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>
): ReadableStream<Uint8Array> {
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const line of first) controller.enqueue(ndjsonLine(line));
      try {
        const reply = await start(abort.signal);
        if (abort.signal.aborted) return void (await reply.cancel());
        reader = reply.getReader();
      } catch (err) {
        if (abort.signal.aborted) return;
        console.error(`Preparing the chat failed: ${(err as Error)?.message || err}`);
        controller.enqueue(ndjsonLine({ error: "The attached files could not be read." }));
        controller.close();
      }
    },
    async pull(controller) {
      if (!reader) return controller.close();
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      abort.abort();
      await reader?.cancel(reason);
    },
  });
}

async function draftsFor(userId: string, conversationId: string, setup: ChatSetup, ids: string[]) {
  if (!ids.length) return null;
  const accept = attachAccept(setup.capabilities);
  const current = await currentFiles(conversationId);
  return {
    userId, ids,
    problem: (file: { name: string; size: number }) => fileProblem(accept, file),
    room: (files: { name: string; size: number }[]) => roomError(current, files),
  };
}

async function attachMemory(conversationId: string, messageId: string, setup: ChatSetup) {
  const memory = await workingMemory(conversationId, setup.tools);
  await saveMemory(messageId, memory && memory !== (await memoryInView(conversationId, messageId)) ? memory : null);
}

/** Take messages in order, serialised with sends, cancellation and Stop. A change of agent
 * starts a separate reply. File conversion runs outside the lock so it can be stopped. */
function interjections(userId: string, conversationId: string, setup: ChatSetup): NonNullable<StreamRequest["afterTools"]> {
  return async ({ signal, send }) => {
    const ids: string[] = [];
    while (!signal.aborted) {
      const delivered = await inTurn(userId, async () => {
        if (signal.aborted) return null;
        const next = await nextQueued(conversationId);
        if (!next || next.error || next.model !== setup.target.modelKey) return null;
        const drafts = await draftsFor(userId, conversationId, setup, next.files.map((file) => file.id));
        const content = setup.secrets.redactor.text(next.content);
        const skills = await commandSkills(userId, content);
        let messageId: string;
        try {
          const saved = await saveUserMessage(conversationId, content, next.model, next.requestId, drafts, undefined, {
            queueId: next.id, skills,
          });
          messageId = saved.messageId;
        } catch (error) {
          if (!(error instanceof UploadRefused)) throw error;
          await prisma.queuedMessage.update({ where: { id: next.id }, data: { error: error.message } });
          await announceQueue(userId, conversationId);
          return null;
        }
        const files = drafts ? await messageFiles(messageId) : [];
        const interjection: Interjection = {
          id: next.id, content, commands: skills.map((skill) => skill.command),
          ...(next.requestId ? { requestId: next.requestId } : {}),
          ...(files.length ? { files } : {}),
        };
        send({ interjection });
        await announceQueue(userId, conversationId);
        return { messageId, files };
      });
      if (!delivered) break;
      ids.push(delivered.messageId);
      if (delivered.files.length) {
        send({ status: "reading" });
        await prepareMessageFiles(delivered.messageId, setup.vision, signal);
        send({ status: "thinking" });
      }
    }
    if (!ids.length || signal.aborted) return [];
    await attachMemory(conversationId, ids[ids.length - 1], setup);
    return redactView(await interjectionView(ids, fileOptions(setup)), setup.secrets.redactor);
  };
}

/**
 * Stores the user's message and starts the reply to it. Throws UploadRefused
 * when one of its drafts may not be sent. Runs in the user's turn, with no
 * job running for the conversation.
 */
async function startReply({
  userId,
  conversationId,
  target,
  setup,
  message,
  uploads,
  requestId,
  keepMaxToolCalls,
}: {
  userId: string;
  conversationId: string;
  target: Target;
  setup: ChatSetup;
  message: string;
  uploads: string[];
  requestId: string | null;
  keepMaxToolCalls?: number;
}): Promise<JobInfo> {
  const { agent, kind, model } = target;
  const { tools, vision, maxToolCalls } = setup;
  const sent = await draftsFor(userId, conversationId, setup, uploads);
  const { messageId, position } = await saveUserMessage(conversationId, message, target.modelKey, requestId, sent, keepMaxToolCalls);
  // A message with the slash commands of the user's skills gives the model those skills
  await saveCommandSkills(messageId, await commandSkills(userId, message));

  const userFiles = await messageFiles(messageId);
  const reply = createAssistantReply({
    conversationId,
    userId,
    modelKey: target.modelKey,
    model: toSelection(kind, model),
    setup: setup.stored,
    // As the tool loop sends the sandbox's image files to the chat view (see runToolLoop)
    showsImages: hasFileTools(setup.tools),
    drafts: true,
    redactor: setup.secrets.redactor,
  });

  // What the security checks log is written in one go when the reply ends
  const audit = createAuditLog(userId, conversationId);

  const startModel = async (signal: AbortSignal): Promise<ReadableStream<Uint8Array>> => {
    if (userFiles.length) await prepareMessageFiles(messageId, vision, signal);
    // The security checks of this request (see server/security/engine.ts): built
    // from the stored conversation, before the model gets any of it
    const security = agent ? await openSecurity({ userId, conversationId, tools, audit }) : null;
    const toolRun = {
      tools,
      maxToolCalls,
      forAgent: !!agent,
      afterTools: interjections(userId, conversationId, setup),
      toolContext: { userId, textBudget: textBudget(setup.contextTokens), conversationId, vision, security, secrets: setup.secrets, skills: setup.skills },
    };
    // The working memory goes out with the user's message, and stays with it. A message only gets a
    // copy when it changed: the model has the one before in view
    await attachMemory(conversationId, messageId, setup);
    // The conversation so far, ending with the new message
    const view = await chatView(conversationId, setup);
    const context: ContextConfig = { conversationId, tools, security, window: setup.window };

    return kind !== "ollama"
      ? streamOpenAIChat(
          { ...toolRun, provider: kind, model, view, context, params: setup.apiParams, useResponses: setup.useResponses },
          setup.apiConfig!,
          reply
        )
      : streamOllamaChat({ ...toolRun, baseUrl: setup.baseUrl, model, view, context, options: setup.ollamaParams, think: setup.effort?.value }, reply);
  };

  return startJob({
    kind: "reply",
    conversationId,
    userId,
    after: position,
    requestId,
    run: () => afterPreparing(userFiles.length ? [{ userFiles }, { status: "reading" }] : [], startModel),
    redactor: setup.secrets.redactor,
    onEnd: async () => {
      await audit.flush();
      await drainUser(userId);
    },
  });
}

/** The cards of the user's drafts `ids`, in order; null when one of them is not theirs (any more). */
async function draftCards(userId: string, ids: string[]): Promise<FileCard[] | null> {
  const rows = await prisma.$queryRawUnsafe<{ id: string; name: string; mimeType: string; size: number | bigint }[]>(
    `SELECT id, name, mimeType, length(data) AS size FROM "Upload" WHERE userId = ? AND id IN (${ids.map(() => "?").join(", ")})`,
    userId,
    ...ids
  );
  const byId = new Map(rows.map((r) => [r.id, { id: r.id, name: r.name, mimeType: r.mimeType, size: Number(r.size) }]));
  const cards = ids.map((id) => byId.get(id));
  return cards.every(Boolean) ? (cards as FileCard[]) : null;
}

/** Whether the conversation has the user message of the send `requestId`. */
async function hasRequest(conversationId: string, requestId: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM "Message" WHERE conversationId = ? AND role = 'user' AND json_extract(metadata, '$.requestId') = ? LIMIT 1`,
    conversationId,
    requestId
  );
  return rows.length > 0;
}

/** Whether the conversation's last user message is that of the send `requestId`. */
async function isLastRequest(conversationId: string, requestId: string): Promise<boolean> {
  const last = await prisma.message.findFirst({
    where: { conversationId, role: "user" },
    orderBy: { position: "desc" },
    select: { metadata: true },
  });
  return (last?.metadata as { requestId?: unknown } | null)?.requestId === requestId;
}

export type SendOutcome =
  | { conversationId: string; job: JobInfo }
  | { conversationId: string; queued: QueueItem }
  | { conversationId: string; delivered: true };

/**
 * Sends the user's message to a conversation (a new one without
 * `conversationId`): it starts a reply, or waits in the queue while a job of
 * the conversation runs or messages wait before it. `model` or `agentId`
 * say what it goes to, as for POST /api/chat. A send with the `requestId` of
 * a reply that runs, or of a message that waits, is the same send again: it
 * gets that job or queued message. One with the `requestId` of the
 * conversation's last user message is sent again (see saveUserMessage),
 * unless `retry` says it is the same send again, made because the answer to
 * the first did not arrive: then it is `delivered` and nothing happens.
 * `effort` sets the chat's effort (see lib/effort.ts) from this message on.
 * Without one, the conversation keeps its own; one that has none starts from
 * what the user last set (see preferredEffort). Both only where the model takes
 * the same values as the one they were set for, else it gets its default.
 * The tool limit is saved when a message is accepted and captured for queued replies.
 */
export async function sendMessage({
  userId,
  conversationId: given,
  message,
  model,
  agentId,
  uploads,
  requestId,
  retry = false,
  effort,
  maxToolCalls,
}: {
  userId: string;
  conversationId?: string;
  message: string;
  model?: unknown;
  agentId?: unknown;
  uploads: string[];
  requestId: string | null;
  retry?: boolean;
  effort?: EffortValue | null;
  maxToolCalls?: number;
}): Promise<SendOutcome | Refusal> {
  const target = await resolveTarget(userId, model, agentId);
  if (!target) return { error: "Agent not found", status: 404 };
  if (!target.model) return { error: "No model selected", status: 400 };
  if (uploads.length && !target.agent) return { error: "Only agents take files.", status: 400 };
  const controls = given ? await conversationControls(userId, given) : null;
  const kept = controls?.effort ?? null;
  const keepMaxToolCalls = target.agent ? maxToolCalls : undefined;
  const toolLimit = target.agent ? maxToolCalls ?? controls?.maxToolCalls : undefined;
  const setup = await chatSetup(userId, target, { set: effort, kept: [kept, await preferredEffort(userId)], maxToolCalls: toolLimit });
  if ("error" in setup) return setup;

  const conversationId = await resolveConversation(userId, given, target.modelKey);
  if (!conversationId) return { error: "Conversation not found", status: 404 };
  // The conversation keeps the effort it got; its own stays when that is only not known, or not for this model
  const changed = setup.effort ? JSON.stringify(setup.effort) !== JSON.stringify(kept) : effort === null && !!kept;
  if (changed) await saveEffort(conversationId, setup.effort);

  return inTurn(userId, async (): Promise<SendOutcome | Refusal> => {
    const running = runningJob(conversationId);
    if (requestId) {
      if (running?.requestId === requestId) return { conversationId, job: running };
      const queued = await findQueued(conversationId, requestId);
      if (queued) return { conversationId, queued };
      // An interjection in the current job has its own request id, distinct from the job's.
      if ((retry || running) && (await hasRequest(conversationId, requestId))) return { conversationId, delivered: true };
      // The message before the queue again, after its reply failed: in its own place, before the queue
      if (!retry && !running && (await isLastRequest(conversationId, requestId))) {
        if (runningCount(userId) >= MAX_REPLIES_PER_USER) return { error: TOO_MANY, status: 429 };
        try {
          return { conversationId, job: await startReply({ userId, conversationId, target, setup, message, uploads, requestId, keepMaxToolCalls }) };
        } catch (err) {
          if (err instanceof UploadRefused) return { error: err.message, status: 400 };
          throw err;
        }
      }
    }

    // Wait for the next tool batch or the end of the job, behind any earlier sends.
    if (running || (await hasQueue(conversationId))) {
      const files = uploads.length ? await draftCards(userId, uploads) : [];
      if (!files) return { error: "A file of the message is no longer there. Attach it again.", status: 400 };
      const accept = attachAccept(setup.capabilities);
      const problem = files.map((f) => fileProblem(accept, f)).find(Boolean);
      if (problem) return { error: problem, status: 400 };
      const queued = await addToQueue({
        conversationId, userId, content: message, model: target.modelKey,
        files, requestId, maxToolCalls: toolLimit,
      }, keepMaxToolCalls);
      await announceQueue(userId, conversationId);
      return { conversationId, queued };
    }

    if (runningCount(userId) >= MAX_REPLIES_PER_USER) return { error: TOO_MANY, status: 429 };
    try {
      const job = await startReply({ userId, conversationId, target, setup, message, uploads, requestId, keepMaxToolCalls });
      return { conversationId, job };
    } catch (err) {
      if (err instanceof UploadRefused) return { error: err.message, status: 400 };
      throw err;
    }
  });
}

/**
 * Sends the conversation's next queued message, when nothing runs for it and
 * the user may start a reply. One that cannot be sent keeps why, and holds up
 * the ones after it; so does the first after a reply that failed, as it may
 * not make sense without that reply, until a reply goes well again (such as
 * that message sent again). Returns whether a reply started. Runs in the
 * user's turn.
 */
async function sendNext(userId: string, conversationId: string): Promise<boolean> {
  if (isRunning(conversationId) || runningCount(userId) >= MAX_REPLIES_PER_USER) return false;
  const next = await nextQueued(conversationId);
  if (!next) return false;
  if (next.error) {
    if (next.error !== AFTER_FAILURE || !lastReplyWent(conversationId)) return false;
    await prisma.queuedMessage.updateMany({ where: { id: next.id }, data: { error: null } });
  }
  const created = new Date();
  const hold = async (error: string) => {
    await holdQueued(conversationId, userId, next, error, created);
    await announceQueue(userId, conversationId);
    return false;
  };

  if (takeFailure(conversationId)) return hold(AFTER_FAILURE);

  const { kind, value } = parseSelection(next.model);
  const target = await resolveTarget(userId, kind === "agent" ? undefined : next.model, kind === "agent" ? value : undefined);
  if (!target) return hold("The agent no longer exists.");
  if (!target.model) return hold("No model selected");
  if (next.files.length && !target.agent) return hold("Only agents take files.");
  const { effort } = await conversationControls(userId, conversationId);
  const setup = await chatSetup(userId, target, { kept: [effort, await preferredEffort(userId)], maxToolCalls: next.maxToolCalls });
  if ("error" in setup) return hold(setup.error);

  // Out of the queue before the reply starts, so that no chat shows it twice
  const row = await prisma.queuedMessage.findUnique({ where: { id: next.id }, select: { createdAt: true } });
  if (!row || !(await takeQueued(conversationId, next.id))) return false;
  try {
    await startReply({
      userId,
      conversationId,
      target,
      setup,
      message: next.content,
      uploads: next.files.map((f) => f.id),
      requestId: next.requestId,
    });
  } catch (err) {
    if (!(err instanceof UploadRefused)) console.error(`Sending a queued message failed: ${(err as Error)?.message || err}`);
    await holdQueued(conversationId, userId, next, err instanceof UploadRefused ? err.message : "The message could not be sent.", row.createdAt);
    await announceQueue(userId, conversationId);
    return false;
  }
  await announceQueue(userId, conversationId);
  return true;
}

/** Sends the next queued messages of the user's conversations, the longest waiting first, as far as the user may start replies. */
export function drainUser(userId: string): Promise<void> {
  return inTurn(userId, async () => {
    for (const { conversationId } of await queuedConversations(userId)) {
      if (runningCount(userId) >= MAX_REPLIES_PER_USER) break;
      await sendNext(userId, conversationId);
    }
  });
}

/** Sends the queued messages that wait since the server stopped, such as for an update. */
export async function drainAll(): Promise<void> {
  const users = new Set((await queuedConversations()).map((q) => q.userId));
  for (const userId of users) await drainUser(userId);
}

/** A queued message as the user gets it back: its text and its files, which are still drafts. */
export type TakenBack = { content: string; files: FileCard[] };

const takenBack = (queued: Queued): TakenBack => ({ content: queued.content, files: queued.files });

/**
 * Takes the queued message `id` back, for the user to change and send again.
 * The ones after it go on. Null when it no longer waits, such as when its
 * turn came.
 */
export function takeBack(userId: string, conversationId: string, id: string): Promise<TakenBack | null> {
  return inTurn(userId, async () => {
    const queued = await takeQueued(conversationId, id);
    if (!queued) return null;
    await announceQueue(userId, conversationId);
    // It may have held up the ones after it
    if (queued.error) await sendNext(userId, conversationId);
    return takenBack(queued);
  });
}

/**
 * Stops the job that runs for the conversation and takes its queued messages
 * back, oldest first, for the user to change and send again. Waits until what
 * the job wrote is stored.
 */
export function stopConversation(userId: string, conversationId: string): Promise<TakenBack[]> {
  return inTurn(userId, async () => {
    const taken = await takeQueue(conversationId);
    if (taken.length) await announceQueue(userId, conversationId);
    await stopJob(conversationId);
    return taken.map(takenBack);
  });
}

/** Stops the conversation's job before it is deleted, in the user's turn, so that no queued message starts in it. */
export function whileStopped<T>(userId: string, conversationId: string, work: () => Promise<T>): Promise<T> {
  return inTurn(userId, async () => {
    await stopJob(conversationId);
    return work();
  });
}

/**
 * The output of a compaction (see startCompaction), as a stream that runs it.
 * Cancelling it waits until the summary is stored or given up.
 */
function compaction({
  userId,
  conversationId,
  keep,
  target,
  setup,
  audit,
}: {
  userId: string;
  conversationId: string;
  keep: string;
  target: Target;
  setup: ChatSetup;
  audit: ReturnType<typeof createAuditLog>;
}): (signal: AbortSignal) => ReadableStream<Uint8Array> {
  const { tools } = setup;

  async function compact(controller: ReadableStreamDefaultController<Uint8Array>, signal: AbortSignal) {
    const send = (line: object) => {
      if (!signal.aborted) controller.enqueue(ndjsonLine(line));
    };
    send({ status: "compacting" });
    try {
      const security = target.agent ? await openSecurity({ userId, conversationId, tools, audit }) : null;
      const window = await chatWindow(setup);
      const made = await makeCheckpoint({
        conversationId,
        view: await chatView(conversationId, setup),
        budget: window ? createBudget(window, tools) : null,
        by: "user",
        keep,
        tools,
        security,
        signal,
        ask: (view) => askModel(setup, view, signal, (usd) => addConversationCost(conversationId, usd)),
        store: (summary, meta) => saveCheckpointStep(conversationId, setup.secrets.redactor.text(summary), meta),
      });
      if (!made) send({ error: "There is nothing to compact yet." });
      else {
        const checkpoint: Checkpoint = { id: made.id, summary: made.summary, by: "user", canUndo: true };
        send({ compacted: checkpoint, context: made.fill ?? null });
      }
    } catch (err) {
      if (!signal.aborted) {
        if (!(err instanceof SummaryFailed)) console.error(`Compacting failed: ${(err as Error)?.message || err}`);
        const why = err instanceof SummaryFailed ? err.message : "the model could not be reached.";
        send({ error: `The conversation was not compacted: ${why}` });
      }
    }
    if (!signal.aborted) controller.close();
  }

  return (signal) => {
    let work: Promise<void> = Promise.resolve();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        work = compact(controller, signal);
      },
      cancel: () => work,
    });
  };
}

/**
 * Starts a compaction of the conversation (/compact): the model of the chat
 * (`model` or `agentId`) writes a summary of the whole conversation so far,
 * which it gets from then on in place of the steps before it (see
 * checkpoint.ts). `keep` is what the user asked to keep. Its output is a {
 * status: "compacting" } line, then { compacted: Checkpoint, context } or
 * { error }. Refused while a job of the conversation runs.
 */
export async function startCompaction({
  userId,
  conversationId,
  keep,
  model,
  agentId,
}: {
  userId: string;
  conversationId: string;
  keep: string;
  model?: unknown;
  agentId?: unknown;
}): Promise<{ job: JobInfo } | Refusal> {
  const target = await resolveTarget(userId, model, agentId);
  if (!target) return { error: "Agent not found", status: 404 };
  if (!target.model) return { error: "No model selected", status: 400 };
  const setup = await chatSetup(userId, target);
  if ("error" in setup) return setup;

  return inTurn(userId, async (): Promise<{ job: JobInfo } | Refusal> => {
    if (isRunning(conversationId)) return { error: RUNNING, status: 409 };
    if (runningCount(userId) >= MAX_REPLIES_PER_USER) return { error: TOO_MANY, status: 429 };
    const last = await prisma.message.findFirst({ where: { conversationId }, orderBy: { position: "desc" }, select: { position: true } });
    const audit = createAuditLog(userId, conversationId);
    const job = startJob({
      kind: "compact",
      conversationId,
      userId,
      after: last?.position ?? -1,
      run: compaction({ userId, conversationId, keep, target, setup, audit }),
      redactor: setup.secrets.redactor,
      onEnd: async () => {
        await audit.flush();
        await drainUser(userId);
      },
    });
    return { job };
  });
}
