// Tests of how a reply is stored next to the conversation's other messages.

import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { addMessage, newConversation, newUser } from "@/test/db";
import { createAssistantReply } from "./reply";
import { saveUserMessage } from "./conversation";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a reply stopped while it stores a step", () => {
  it("stores that step before the conversation's next message", async () => {
    const userId = await newUser();
    const conversationId = await newConversation(userId);
    await addMessage(conversationId, { role: "user", content: "Run it" });
    const reply = createAssistantReply({ conversationId, userId, modelKey: "agent:test", model: "ollama:test", setup: {} });

    // The step takes a while to store, as one with many files does
    const transaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return transaction(...args);
    }) as typeof prisma.$transaction);
    const step = reply.saveToolResult({
      call: { id: "call_1", name: "run_code", arguments: {} },
      content: "done",
      label: "Ran code",
      error: false,
      images: [],
      files: [],
    });

    // Stopping the reply, as a new message in the conversation does, stores it whole first
    await reply.persist();
    await saveUserMessage(conversationId, "Next question", "agent:test");
    await step;

    const rows = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: { role: true } });
    expect(rows.map((r) => r.role)).toEqual(["user", "tool", "user"]);
  });
});

describe("a reply that streams", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const assistantRows = (conversationId: string) =>
    prisma.message.findMany({
      where: { conversationId, role: "assistant" },
      orderBy: { position: "asc" },
      select: { id: true, content: true, reasoning: true, toolCalls: true },
    });

  it("stores the step it writes as it goes, which the complete step then takes the place of", async () => {
    const userId = await newUser();
    const conversationId = await newConversation(userId);
    await addMessage(conversationId, { role: "user", content: "Hi" });
    const reply = createAssistantReply({ conversationId, userId, modelKey: "agent:test", model: "ollama:test", setup: {}, drafts: true, draftMs: 20 });

    reply.appendReasoning("Let me see.");
    reply.append("Hello");
    await wait(150);
    const [draft] = await assistantRows(conversationId);
    expect(draft).toMatchObject({ content: "Hello", reasoning: "Let me see.", toolCalls: null });

    reply.append(" world");
    await wait(150);
    expect(await assistantRows(conversationId)).toEqual([{ ...draft, content: "Hello world" }]);

    const call = { id: "call_1", name: "web_search", arguments: { query: "x" } };
    expect(await reply.saveToolCalls([call])).toMatchObject({ id: draft.id });
    reply.append("The answer.");
    await reply.persist();
    await wait(100);
    const rows = await assistantRows(conversationId);
    expect(rows.map((r) => [r.content, r.toolCalls])).toEqual([
      ["Hello world", [call]],
      ["The answer.", null],
    ]);
    expect(rows[0].id).toBe(draft.id);
  });

  it("stores nothing early without drafts", async () => {
    const userId = await newUser();
    const conversationId = await newConversation(userId);
    const reply = createAssistantReply({ conversationId, userId, modelKey: "agent:test", model: "ollama:test", setup: {}, draftMs: 20 });
    reply.append("Hello");
    await wait(150);
    expect(await assistantRows(conversationId)).toEqual([]);
    await reply.persist();
    expect((await assistantRows(conversationId)).map((r) => r.content)).toEqual(["Hello"]);
  });
});
