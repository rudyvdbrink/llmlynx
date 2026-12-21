import { afterEach, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { newConversation, newUser } from "@/test/db";
import { isRunning, runningJob } from "./jobs";
import { queueOf } from "./queue";
import { sendMessage, stopConversation, takeBack } from "./send";

afterEach(() => vi.unstubAllGlobals());

async function scenario() {
  const userId = await newUser();
  const conversationId = await newConversation(userId);
  const responses: ReadableStreamDefaultController<Uint8Array>[] = [];
  const prompts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "test:latest" }] });
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["tools"] });
    if (!url.endsWith("/api/chat")) throw Error("Unexpected request " + url);
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    prompts.push(body.messages.find((message) => message.role === "system")?.content ?? "");
    return new Response(new ReadableStream({ start(controller) { responses.push(controller); } }));
  });
  const send = (message: string, retry = false, agent?: { agentId: string; maxToolCalls?: number }) =>
    sendMessage({ userId, conversationId, model: "ollama:test", message, requestId: message, uploads: [], retry, ...agent });
  const finish = async (index: number) => {
    await vi.waitFor(() => expect(responses[index]).toBeDefined());
    responses[index].enqueue(new TextEncoder().encode(JSON.stringify({ message: { content: "Answer" }, done: true }) + "\n"));
    responses[index].close();
  };
  return { userId, conversationId, send, finish, prompts };
}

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
