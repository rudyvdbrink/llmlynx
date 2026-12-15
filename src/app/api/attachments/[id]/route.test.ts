// Tests of serving a chat's files: the file itself, a smaller copy of an
// image for the chat view (?size=), and only to the owner of the chat.

import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { prisma } from "@/server/db/prisma";
import { addMessage, newConversation, newUser } from "@/test/db";
import { GET } from "./route";

let currentUser: { id: string } | null = null;
vi.mock("@/server/auth/session", () => ({ getCurrentUser: async () => currentUser }));

async function stored(name: string, mimeType: string, data: Buffer): Promise<string> {
  const userId = await newUser();
  currentUser = { id: userId };
  const conversationId = await newConversation(userId);
  const messageId = await addMessage(conversationId, { role: "tool", content: "", toolName: "web_fetch" });
  const file = await prisma.messageAttachment.create({ data: { messageId, name, mimeType, data: Buffer.from(data), size: data.length }, select: { id: true } });
  return file.id;
}

const photo = () =>
  sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg({ quality: 90 }).toBuffer();

const get = (id: string, query = "") => GET(new Request(`http://pi:3000/api/attachments/${id}${query}`), { params: Promise.resolve({ id }) });

const sizeOf = async (res: Response) => {
  const data = Buffer.from(await res.arrayBuffer());
  const { width, height } = await sharp(data).metadata();
  return { width, height, bytes: data.length, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition") };
};

beforeEach(() => {
  currentUser = null;
});

describe("an image of a chat", () => {
  it("is served as it is, and as a smaller copy for the chat view", async () => {
    const large = await photo();
    const id = await stored("dogs/dog.jpg", "image/jpeg", large);
    const original = await sizeOf(await get(id));
    expect(original).toMatchObject({ width: 3000, bytes: large.length, type: "image/jpeg" });
    expect(original.disposition).toContain('inline; filename="dog.jpg"');

    const thumb = await sizeOf(await get(id, "?size=thumb"));
    expect(thumb).toMatchObject({ width: 512, height: 341, type: "image/jpeg" });
    expect(thumb.bytes).toBeLessThan(large.length / 10);
    expect(thumb.disposition).toContain('inline; filename="dog.jpg"');
    const view = await sizeOf(await get(id, "?size=view"));
    expect(view).toMatchObject({ width: 1280, height: 853 });
    // Stored, and served again from the store
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(2);
    expect(await sizeOf(await get(id, "?size=thumb"))).toMatchObject({ bytes: thumb.bytes });
  });

  it("downloads as it is, whatever size is asked for", async () => {
    const large = await photo();
    const id = await stored("dog.jpg", "image/jpeg", large);
    const res = await get(id, "?download=1&size=thumb");
    expect((await sizeOf(res)).bytes).toBe(large.length);
    expect(res.headers.get("content-disposition")).toContain("attachment;");
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(0);
  });

  it("is served as it is when it is small already", async () => {
    const small = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#808080" } }).png().toBuffer();
    const id = await stored("icon.png", "image/png", small);
    expect(await sizeOf(await get(id, "?size=view"))).toMatchObject({ width: 300, bytes: small.length, type: "image/png" });
    expect(await prisma.attachmentVariant.count({ where: { attachmentId: id } })).toBe(0);
  });
});

it("serves a file that is not an image as it is, as a download, whatever size is asked for", async () => {
  const id = await stored("notes.txt", "text/plain", Buffer.from("hello"));
  const res = await get(id, "?size=thumb");
  expect(await res.text()).toBe("hello");
  expect(res.headers.get("content-type")).toBe("text/plain");
  expect(res.headers.get("content-disposition")).toContain("attachment;");
});

it("shows a PDF in the browser, and downloads it with ?download=1", async () => {
  const id = await stored("reports/report.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n"));
  const res = await get(id);
  expect(res.headers.get("content-type")).toBe("application/pdf");
  expect(res.headers.get("content-disposition")).toContain('inline; filename="report.pdf"');
  expect(res.headers.get("content-security-policy")).not.toContain("sandbox");
  const download = await get(id, "?download=1");
  expect(download.headers.get("content-disposition")).toContain("attachment;");
  expect(download.headers.get("content-security-policy")).toContain("sandbox");
});

it("serves only the user's own files", async () => {
  const id = await stored("dog.jpg", "image/jpeg", await photo());
  currentUser = { id: await newUser() };
  expect((await get(id)).status).toBe(404);
  expect((await get(id, "?size=thumb")).status).toBe(404);
  currentUser = null;
  expect((await get(id)).status).toBe(401);
});
