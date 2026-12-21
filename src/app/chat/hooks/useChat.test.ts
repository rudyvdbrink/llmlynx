// @vitest-environment jsdom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useChat } from "./useChat";

let root: Root;
let chat: ReturnType<typeof useChat>;
const returned = vi.fn();
const post = vi.fn();
const release = vi.fn();
const streams: { url: string; push: (line: object) => void }[] = [];
const job = { id: "job1", kind: "reply", after: 0 };
const file = new File(["hello"], "note.txt", { type: "text/plain" });
const files = [{ id: "draft1", file }];

function Page() {
  const current = useChat({
    conversationId: "chat1",
    selection: "agent:a",
    effort: null,
    ensureConversation: async () => "chat1",
    refreshConversations: async () => {},
    setLiveCost: () => {},
    onReturned: returned,
    onRemoved: () => {},
  });
  useEffect(() => { chat = current; });
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  streams.length = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:preview";
    static revokeObjectURL = release;
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/chat") return post(JSON.parse(String(init.body)));
    if (!url.startsWith("/api/live?")) throw Error("Unexpected request " + url);
    return new Response(new ReadableStream({
      start(controller) {
        streams.push({ url, push: (line) => controller.enqueue(new TextEncoder().encode(JSON.stringify(line) + "\n")) });
        init.signal?.addEventListener("abort", () => controller.close());
      },
    }));
  });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Page)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("resumes after the last line and ignores duplicate text", async () => {
  post.mockResolvedValueOnce(Response.json({ job }));
  await act(() => chat.send("Hello"));
  const line = { j: job.id, s: 1, message: { content: "Hi" } };
  await act(async () => streams.at(-1)!.push(line));
  await act(async () => { window.dispatchEvent(new Event("online")); });
  const resumed = streams.at(-1)!;
  expect(resumed.url).toContain("c=chat1&job=job1&after=1");
  await act(async () => {
    resumed.push(line);
    resumed.push({ j: job.id, s: 2, message: { content: " there" } });
    resumed.push({ j: job.id, s: 3, end: true });
  });
  expect(chat.messages.at(-1)?.content).toBe("Hi there");
  expect(chat.isStreaming).toBe(false);
});

it("keeps an interjection in the reply across replay and a late queue acknowledgement", async () => {
  const pending = Promise.withResolvers<Response>();
  post.mockResolvedValueOnce(Response.json({ job })).mockReturnValueOnce(pending.promise);
  await act(() => chat.send("Hello"));
  let sending: Promise<void>;
  await act(async () => { sending = chat.send("Focus"); });
  const queued = { id: "q", requestId: post.mock.calls[1][0].requestId, content: "Focus" };
  const interjection = { ...queued, commands: [] };
  const line = { j: job.id, s: 2, interjection };
  await act(async () => {
    const { push } = streams.at(-1)!;
    push({ queue: { conversationId: "chat1", items: [queued] } });
    push({ j: job.id, s: 1, message: { thinking: "Plan" } });
    push(line);
  });
  expect(chat.queue).toEqual([]);
  expect(chat.messages.at(-1)?.trace?.at(-1)).toEqual({ kind: "user", message: interjection });
  await act(async () => {
    pending.resolve(Response.json({ queued }));
    await sending;
    window.dispatchEvent(new Event("online"));
  });
  expect(chat.queue).toEqual([]);
  await act(async () => {
    const { push } = streams.at(-1)!;
    push(line);
    push({ j: job.id, s: 3, message: { content: "Done" } });
    push({ j: job.id, s: 4, end: true });
  });
  expect(chat.messages.map((m) => m.content)).toEqual(["Hello", "Done"]);
  expect(chat.messages[1].trace?.map((t) => t.kind)).toEqual(["reasoning", "user", "text"]);
});

it("retries a failed interjection with files under its own request id", async () => {
  post.mockResolvedValueOnce(Response.json({ job })).mockImplementationOnce((body) => Response.json({
    queued: { id: "q", content: body.message, requestId: body.requestId, files: [{ id: "draft1", name: file.name }] },
  }));
  await act(() => chat.send("Hello"));
  await act(() => chat.send("Focus", files));
  const { requestId } = post.mock.calls[1][0];
  await act(async () => {
    const { push } = streams.at(-1)!;
    push({ j: job.id, s: 1, interjection: { id: "q", content: "Focus", requestId, commands: [], files: [{ id: "stored", name: file.name }] } });
    push({ j: job.id, s: 2, error: "Could not answer" });
    push({ j: job.id, s: 3, end: true });
  });
  post.mockResolvedValueOnce(Response.json({ job: { ...job, id: "retry" } }));
  await act(() => chat.send("Focus", files));
  expect(post.mock.calls[2][0].requestId).toBe(requestId);
});

it("retries an offline send under the original request id", async () => {
  post.mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce(Response.json({ job }));
  await act(() => chat.send("Hello"));
  expect(chat.queue).toHaveLength(1);
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(post.mock.calls[1][0]).toEqual({ ...post.mock.calls[0][0], retry: true });
  expect(chat.queue).toEqual([]);
  expect(chat.messages.map((m) => m.content)).toEqual(["Hello", ""]);
});

it("returns a cancelled offline draft and releases the dropped message's preview", async () => {
  post.mockRejectedValueOnce(Error("offline"));
  await act(() => chat.send("Hello", files));
  await act(() => chat.cancelQueued(chat.queue[0]));
  expect(chat.queue).toEqual([]);
  expect(returned.mock.calls[0][0][0].files[0].file).toBe(file);
  expect(release).toHaveBeenCalledWith("blob:preview");
});

it("releases local previews when leaving a chat before the server replaces them", async () => {
  post.mockResolvedValueOnce(Response.json({ job }));
  await act(() => chat.send("Hello", files));
  expect(chat.messages[0].files?.[0].url).toBe("blob:preview");
  await act(async () => chat.reset());
  expect(release).toHaveBeenCalledWith("blob:preview");
});

it("does not keep a draft's File in a tab cache once its message is accepted", async () => {
  post.mockResolvedValueOnce(Response.json({ job }));
  // Observe only caches that received this File. React and the test runner also use maps.
  const writes = vi.spyOn(Map.prototype, "set");
  try {
    await act(() => chat.send("Hello", files));
    await act(async () => streams.at(-1)!.push({ j: job.id, s: 1, userFiles: [{ id: "stored", name: file.name }] }));
    const caches = writes.mock.contexts.filter((_, i) => writes.mock.calls[i][1] === file);
    expect(caches.some((cache) => cache instanceof Map && cache.has("draft1"))).toBe(false);
  } finally {
    writes.mockRestore();
  }
});
