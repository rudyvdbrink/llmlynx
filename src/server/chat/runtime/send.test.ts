import { afterEach, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { newConversation, newUser } from "@/test/db";
import { DISPLAY_MESSAGE_SELECT, toDisplayMessages } from "../presentation/display";
import type { OllamaMessage } from "../providers/ollama";
import { isRunning, runningJob, watchJob } from "./jobs";
import { queueOf } from "./queue";
import { sendMessage, stopConversation, takeBack } from "./send";

afterEach(() => vi.unstubAllGlobals());

async function scenario() {
  const userId = await newUser();
  const conversationId = await newConversation(userId);
  const responses: ReadableStreamDefaultController<Uint8Array>[] = [];
  const prompts: string[] = [];
  const requests: OllamaMessage[][] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "test:latest" }] });
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["tools"] });
    if (!url.endsWith("/api/chat")) throw Error("Unexpected request " + url);
    const body = JSON.parse(String(init?.body)) as { messages: OllamaMessage[] };
    requests.push(body.messages);
    prompts.push(body.messages.find((message) => message.role === "system")?.content ?? "");
    return new Response(new ReadableStream({ start(controller) { responses.push(controller); } }));
  });
  const send = (message: string, retry = false, agent?: { agentId: string; maxToolCalls?: number }) =>
    sendMessage({ userId, conversationId, model: "ollama:test", message, requestId: message, uploads: [], retry, ...agent });
  const finish = async (index: number, message: object = { content: "Answer" }) => {
    await vi.waitFor(() => expect(responses[index]).toBeDefined());
    responses[index].enqueue(new TextEncoder().encode(JSON.stringify({ message, done: true }) + "\n"));
    responses[index].close();
  };
  return { userId, conversationId, send, finish, prompts, requests };
}

const batch = {
  thinking: "Plan",
  tool_calls: ["one", "two"].map((notes) => ({ function: { name: "update_notes", arguments: { notes } } })),
};

it("delivers a queued instruction after the whole tool batch in the same live and stored reply", async () => {
  const { userId, conversationId, send, finish, requests } = await scenario();
  const agent = await prisma.agent.create({
    data: { userId, name: "Test", baseModel: "ollama:test", settings: {}, tools: ["edit_file"], maxToolCalls: 2 },
  });
  const target = { agentId: agent.id };
  await send("first", false, target);
  const job = runningJob(conversationId)!;
  await send("focus", false, target);
  await finish(0, batch);
  await vi.waitFor(() => expect(requests[1]).toBeDefined());
  expect(requests[1].slice(-4)).toMatchObject([
    { role: "assistant", thinking: "Plan" },
    { role: "tool", content: expect.stringContaining("Notes saved") },
    { role: "tool", content: expect.stringContaining("Notes saved") },
    { role: "user", content: expect.stringContaining("focus") },
  ]);
  expect(runningJob(conversationId)).toEqual(job);
  expect(await queueOf(conversationId)).toEqual([]);
  expect(await send("focus", true, target)).toEqual({ conversationId, delivered: true });
  expect(await send("focus", false, target)).toEqual({ conversationId, delivered: true });
  await finish(1);
  await vi.waitFor(() => expect(isRunning(conversationId)).toBe(false));
  expect(requests).toHaveLength(2);
  const events: Record<string, unknown>[] = [];
  watchJob(conversationId, job.id, 0, (line) => events.push(JSON.parse(line)));
  expect(events.filter((e) => e.interjection)).toMatchObject([{ interjection: { content: "focus" } }]);
  const rows = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: DISPLAY_MESSAGE_SELECT });
  expect(rows.map((r) => r.role)).toEqual(["user", "assistant", "tool", "tool", "user", "assistant"]);
  const shown = toDisplayMessages(rows);
  expect(shown.map((m) => m.content)).toEqual(["first", "Answer"]);
  expect(shown[1].trace?.map((t) => t.kind)).toEqual(["reasoning", "tool", "tool", "user", "text"]);
});

it("keeps the order of interjections, prepares files and leaves a new target for its own job", async () => {
  const { userId, conversationId, send, finish, requests } = await scenario();
  const agent = await prisma.agent.create({
    data: { userId, name: "Test", baseModel: "ollama:test", settings: {}, tools: ["edit_file"] },
  });
  const target = { agentId: agent.id };
  const draft = await prisma.upload.create({
    data: { userId, name: "note.txt", mimeType: "text/plain", text: "Blue sky", data: Buffer.from("Blue sky") },
  });
  await send("first", false, target);
  await send("focus", false, target);
  await sendMessage({ userId, conversationId, ...target, message: "file", uploads: [draft.id], requestId: "file" });
  await send("later");
  await finish(0, batch);
  await vi.waitFor(() => expect(requests[1]).toBeDefined());
  expect(requests[1].slice(-2)).toMatchObject([
    { role: "user", content: "focus" },
    { role: "user", content: expect.stringContaining("Blue sky") },
  ]);
  expect((await queueOf(conversationId)).map((item) => item.content)).toEqual(["later"]);
  const rows = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: DISPLAY_MESSAGE_SELECT });
  expect(toDisplayMessages(rows)[1].trace?.at(-1)).toMatchObject({
    kind: "user", message: { content: "file", files: [{ name: "note.txt", id: expect.not.stringMatching(draft.id) }] },
  });
  expect(await stopConversation(userId, conversationId)).toEqual([{ content: "later", files: [] }]);
});

it("deduplicates sends during delivery, in the queue, and after a lost response", async () => {
  const { conversationId, send, finish } = await scenario();
  const first = await send("first");
  expect(first).toHaveProperty("job");
  expect(await send("first", true)).toEqual(first);
  const second = await send("second");
  expect(second).toHaveProperty("queued");
  expect(await send("second", true)).toEqual(second);
  expect(await queueOf(conversationId)).toHaveLength(1);
  await finish(0);
  await vi.waitFor(() => expect(runningJob(conversationId)?.requestId).toBe("second"));
  await finish(1);
  await vi.waitFor(() => expect(isRunning(conversationId)).toBe(false));
  expect(await send("first", true)).toEqual({ conversationId, delivered: true });
  const rows = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" } });
  expect(rows.map((row) => row.content)).toEqual(["first", "Answer", "second", "Answer"]);
});

it("takes back a queued send once and returns the others in order on stop", async () => {
  const { userId, conversationId, send } = await scenario();
  await send("first");
  await send("second");
  await send("third");
  await send("fourth");
  const middle = (await queueOf(conversationId))[1];
  expect(await takeBack(userId, conversationId, middle.id)).toEqual({ content: "third", files: [] });
  expect(await takeBack(userId, conversationId, middle.id)).toBeNull();
  expect(await stopConversation(userId, conversationId)).toEqual([
    { content: "second", files: [] },
    { content: "fourth", files: [] },
  ]);
  expect(await queueOf(conversationId)).toEqual([]);
  expect(isRunning(conversationId)).toBe(false);
});

it("keeps the tool limit selected for each queued reply and for reopening the conversation", async () => {
  const { userId, conversationId, send, finish, prompts } = await scenario();
  const agent = await prisma.agent.create({
    data: { userId, name: "Test agent", baseModel: "ollama:test", settings: {}, tools: ["web_search"], maxToolCalls: 9 },
  });
  const agentId = agent.id;
  expect(await send("first", false, { agentId })).toHaveProperty("job");
  expect(await send("second", false, { agentId, maxToolCalls: 2 })).toHaveProperty("queued");
  expect(await send("third", false, { agentId, maxToolCalls: 0 })).toHaveProperty("queued");
  expect(await prisma.conversation.findUnique({ where: { id: conversationId } })).toHaveProperty("maxToolCalls", 0);

  await finish(0);
  await finish(1);
  await finish(2);
  await vi.waitFor(() => expect(isRunning(conversationId)).toBe(false));
  expect(prompts[0]).toContain("You have 9 tool calls");
  expect(prompts[1]).toContain("You have 2 tool calls");
  expect(prompts[2]).toContain("There is no limit on tool calls");
  expect(await prisma.agent.findUnique({ where: { id: agentId } })).toHaveProperty("maxToolCalls", 9);
});
