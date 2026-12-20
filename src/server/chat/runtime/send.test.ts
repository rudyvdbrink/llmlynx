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
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "test:latest" }] });
    if (!url.endsWith("/api/chat")) throw Error("Unexpected request " + url);
    return new Response(new ReadableStream({ start(controller) { responses.push(controller); } }));
  });
  const send = (message: string, retry = false) =>
    sendMessage({ userId, conversationId, model: "ollama:test", message, requestId: message, uploads: [], retry });
  const finish = async (index: number) => {
    await vi.waitFor(() => expect(responses[index]).toBeDefined());
    responses[index].enqueue(new TextEncoder().encode(JSON.stringify({ message: { content: "Answer" }, done: true }) + "\n"));
    responses[index].close();
  };
  return { userId, conversationId, send, finish };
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
