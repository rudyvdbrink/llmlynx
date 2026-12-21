import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { saveCheckpointStep } from "@/server/chat/persistence/conversation";
import { prisma } from "@/server/db/prisma";
import { addMessage, newConversation, newUser } from "@/test/db";
import { DELETE as undoCompact } from "./compact/route";
import { GET } from "./route";

let currentUser: { id: string } | null = null;
vi.mock("@/server/auth/session", () => ({ getCurrentUser: async () => currentUser }));

const get = (id: string) => GET(new Request(`http://pi:3000/api/conversations/${id}`), { params: Promise.resolve({ id }) });

it("reopens a conversation with its original messages after undoing compaction", async () => {
  const userId = await newUser();
  currentUser = { id: userId };
  const id = await newConversation(userId);
  const messages = [
    { role: "user", content: "Hey Jeff" },
    { role: "assistant", content: "Hello!" },
  ] as const;
  for (const message of messages) await addMessage(id, message);
  await saveCheckpointStep(id, "The user greeted Jeff.", { by: "user", upTo: 1 });

  const request = new Request(`http://pi:3000/api/conversations/${id}/compact`, { method: "DELETE" });
  const undone = await undoCompact(request, { params: Promise.resolve({ id }) });
  expect(undone.status).toBe(204);

  const reopened = await get(id);
  expect(reopened.status).toBe(200);
  const { conversation } = await reopened.json();
  expect(conversation.messages).toHaveLength(messages.length);
  expect(conversation.messages).toMatchObject(messages);
  expect(conversation.maxToolCalls).toBeNull();
});

it("opens a conversation of more than 999 messages, with each message's files in the order they were attached", async () => {
  const userId = await newUser();
  currentUser = { id: userId };
  const conversationId = await newConversation(userId);
  const ids = Array.from({ length: 1100 }, () => randomUUID());
  await prisma.message.createMany({
    data: ids.map((id, position) => ({ id, conversationId, position, role: "user", content: `message ${position}` })),
  });

  // Files on messages before and after the 999th, stored newest first, so that the order they
  // were stored in is not the order they were attached in
  const withFiles = [3, 500, 998, 999, 1099];
  const start = Date.now();
  await prisma.messageAttachment.createMany({
    data: withFiles.flatMap((position) =>
      [2, 1, 0].map((i) => {
        const data = Buffer.from(`file ${i}`);
        return { messageId: ids[position], name: `${position}-${i}.txt`, mimeType: "text/plain", data, size: data.length, createdAt: new Date(start + i) };
      })
    ),
  });

  const res = await get(conversationId);
  expect(res.status).toBe(200);
  const { conversation } = (await res.json()) as { conversation: { messages: { files?: { name: string }[] }[] } };
  expect(conversation.messages).toHaveLength(1100);
  for (const [position, message] of conversation.messages.entries()) {
    const expected = withFiles.includes(position) ? [0, 1, 2].map((i) => `${position}-${i}.txt`) : undefined;
    expect(message.files?.map((f) => f.name)).toEqual(expected);
  }
});
