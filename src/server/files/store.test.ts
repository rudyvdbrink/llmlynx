import { expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { addFile, addMessage, newConversation, newUser } from "@/test/db";
import { conversationFiles, fileHistories, sandboxHistory, sandboxInputs } from "./store";

it("preserves path order and fails on a missing file across input batches", async () => {
  const chat = await newConversation(await newUser());
  const message = await addMessage(chat, { role: "user", content: "" });
  const files = [];
  for (let i = 0; i < 65; i++) {
    const name = `repo/${i}.txt`;
    files.unshift({ name, id: await addFile(message, name, String(i)) });
  }
  const inputs = await sandboxInputs(files, "repo/");
  expect(inputs.map(({ path, data }) => [path, data.toString()])).toEqual(
    files.map((_, i) => [`${64 - i}.txt`, String(64 - i)])
  );
  await expect(sandboxInputs([{ id: "absent", name: "gone" }])).rejects.toThrow("gone");
});

it("lists only metadata in the panel and keeps the text available to file tools", async () => {
  const chat = await newConversation(await newUser());
  const save = async (name: string, text: string) =>
    addFile(await addMessage(chat, { role: "user", content: "" }), name, text);
  const old = await save("FIRST.txt", "old");
  const second = await save("second.txt", "second");
  const current = await save("first.txt", "new");
  await save("gone.txt", "removed");
  const deleted = await save("Gone.txt", "");
  await prisma.messageAttachment.update({ where: { id: deleted }, data: { deleted: true } });

  const history = await sandboxHistory(chat);
  expect(history.map((versions) => versions.map((v) => v.id))).toEqual([[second], [current, old]]);
  expect((await conversationFiles(chat)).map((file) => file.text)).toEqual(["second", "new"]);
  expect((await fileHistories(chat)).get("first.txt")?.map((v) => v.text)).toEqual(["old", "new"]);
  for (const version of history.flat()) {
    expect(version).not.toHaveProperty("text");
    expect(version).not.toHaveProperty("info");
  }
});
