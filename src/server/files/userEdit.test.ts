// Tests of the changes the user makes to sandbox files in the panel's editor:
// each is a new version, hidden from the chat and the model's view of the
// conversation, refused when the file changed since the editing began. The
// files server is a stand-in.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveUserMessage } from "@/server/chat/persistence/conversation";
import { loadView } from "@/server/chat/context/view";
import { prisma } from "@/server/db/prisma";
import { addFile, addMessage, newConversation, newUser } from "@/test/db";
import { fakes } from "@/test/fakes";
import { sandboxHistory } from "./store";
import { saveUserEdit, type UserEdit } from "./userEdit";

vi.mock("@/server/tools/mcp", () => import("@/test/fakes"));

const signal = () => new AbortController().signal;

/** A chat whose user attached `name` with the bytes `data`. */
async function chatWith(name: string, data: Buffer | string, origin?: string) {
  const conversationId = await newConversation(await newUser());
  const messageId = await addMessage(conversationId, { role: "user", content: "Here." });
  const id = await addFile(messageId, name, null);
  const bytes = Buffer.from(data);
  await prisma.messageAttachment.update({ where: { id }, data: { data: bytes, size: bytes.length, ...(origin ? { origin } : {}) } });
  return { conversationId, id };
}

const edit = (id: string, more: Partial<UserEdit> & Pick<UserEdit, "path">): UserEdit => ({ from: id, expect: id, ...more });

async function newest(conversationId: string) {
  const [versions] = await sandboxHistory(conversationId);
  const data = await prisma.messageAttachment.findUniqueOrThrow({ where: { id: versions[0].id }, select: { data: true } });
  return { versions, text: Buffer.from(data.data).toString("utf8"), bytes: Buffer.from(data.data) };
}

beforeEach(() => fakes.reset());

describe("saveUserEdit", () => {
  it("stores the new text as the file's newest version, from the user", async () => {
    const { conversationId, id } = await chatWith("notes.md", "# Notes\n");
    const out = await saveUserEdit(conversationId, edit(id, { path: "notes.md", content: "# Notes\n\nMore.\n" }), signal());
    expect("id" in out && out.id).not.toBe(id);
    const { versions, text } = await newest(conversationId);
    expect(versions.map((v) => v.id)).toEqual([("id" in out && out.id) || "", id]);
    expect(versions[0].origin).toBe("user");
    expect(text).toBe("# Notes\n\nMore.\n");
  });

  it("is in neither the model's view nor a step of the conversation it sees", async () => {
    const { conversationId, id } = await chatWith("a.txt", "one\n");
    const before = await loadView(conversationId, { tools: [] });
    await saveUserEdit(conversationId, edit(id, { path: "a.txt", content: "two\n" }), signal());
    expect(await loadView(conversationId, { tools: [] })).toEqual(before);
    const steps = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: { role: true } });
    expect(steps.map((s) => s.role)).toEqual(["user", "system"]);
  });

  it("refuses a change when the file got a newer version since the editing began, unless told to store it anyway", async () => {
    const { conversationId, id } = await chatWith("a.txt", "one\n");
    const first = await saveUserEdit(conversationId, edit(id, { path: "a.txt", content: "two\n" }), signal());
    const stale = await saveUserEdit(conversationId, edit(id, { path: "a.txt", content: "three\n" }), signal());
    expect(stale).toMatchObject({ status: 409, current: "id" in first ? first.id : "" });
    expect((await newest(conversationId)).text).toBe("two\n");
    await saveUserEdit(conversationId, { path: "a.txt", from: id, expect: null, content: "three\n" }, signal());
    expect((await newest(conversationId)).text).toBe("three\n");
  });

  it("keeps the file's \\r\\n line breaks and its byte order mark", async () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const { conversationId, id } = await chatWith("a.csv", Buffer.concat([bom, Buffer.from("a,b\r\n1,2\r\n")]));
    await saveUserEdit(conversationId, edit(id, { path: "A.CSV", content: "a,b\n1,3\n" }), signal());
    expect((await newest(conversationId)).bytes).toEqual(Buffer.concat([bom, Buffer.from("a,b\r\n1,3\r\n")]));
  });

  it("stores nothing when the text did not change", async () => {
    const { conversationId, id } = await chatWith("a.txt", "same\n");
    expect(await saveUserEdit(conversationId, edit(id, { path: "a.txt", content: "same\n" }), signal())).toEqual({ id, unchanged: true });
    expect((await newest(conversationId)).versions).toHaveLength(1);
  });

  it("keeps a file from code or the internet untrusted", async () => {
    const { conversationId, id } = await chatWith("page.html", "<p>hi</p>", "internet");
    await saveUserEdit(conversationId, edit(id, { path: "page.html", content: "<p>hello</p>" }), signal());
    expect((await newest(conversationId)).versions[0].origin).toBe("internet");
  });

  it("refuses text that is not UTF-8, and files that cannot be edited as text", async () => {
    const latin = await chatWith("old.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    expect(await saveUserEdit(latin.conversationId, edit(latin.id, { path: "old.txt", content: "café" }), signal())).toMatchObject({ status: 415 });
    const pdf = await chatWith("a.pdf", "%PDF-1.7");
    expect(await saveUserEdit(pdf.conversationId, edit(pdf.id, { path: "a.pdf", content: "x" }), signal())).toMatchObject({ status: 415 });
  });

  it("sets a workbook's cells on the files server", async () => {
    const { conversationId, id } = await chatWith("book.xlsx", "workbook");
    const cells = [{ cell: "Sheet1!B3", value: "42" }, { cell: "Sheet1!A1", value: null }];
    await saveUserEdit(conversationId, edit(id, { path: "book.xlsx", cells }), signal());
    expect(fakes.edits).toBe(1);
    expect((await newest(conversationId)).text).toBe("workbook\nSheet1!B3=42\nSheet1!A1=");
  });

  it("stays when the message before it is sent again, after its reply failed", async () => {
    const { conversationId, id } = await chatWith("a.txt", "one\n");
    const send = () => saveUserMessage(conversationId, "Go on.", "agent:test", "f".repeat(32));
    const { messageId } = await send();
    await addMessage(conversationId, { role: "assistant", content: "Half a rep" });
    await saveUserEdit(conversationId, edit(id, { path: "a.txt", content: "two\n" }), signal());
    await addMessage(conversationId, { role: "assistant", content: "more of it" });
    expect(await send()).toMatchObject({ messageId, resent: true });
    expect((await newest(conversationId)).text).toBe("two\n");
    const steps = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: { role: true } });
    expect(steps.map((s) => s.role)).toEqual(["user", "user", "system"]);
  });

  it("edits an older version into a new newest one", async () => {
    const { conversationId, id } = await chatWith("a.txt", "one\n");
    const second = await saveUserEdit(conversationId, edit(id, { path: "a.txt", content: "two\n" }), signal());
    await saveUserEdit(conversationId, { path: "a.txt", from: id, expect: "id" in second ? second.id : "", content: "one, again\n" }, signal());
    const { versions, text } = await newest(conversationId);
    expect(versions).toHaveLength(3);
    expect(text).toBe("one, again\n");
  });
});
