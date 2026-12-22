import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NEW_REPLY, readReplyLine } from "@/app/chat/hooks/streamedReply";
import { traceText } from "@/lib/trace";
import { subagentSettings } from "@/server/agents";
import { prisma } from "@/server/db/prisma";
import { currentFiles, fileData } from "@/server/files/store";
import { runTool } from "@/server/tools/run";
import { getToolDefinition } from "@/server/tools/definitions";
import { saveApiKey } from "@/server/providers";
import { createSecret } from "@/server/userSecrets";
import { addFile, addMessage, newConversation, newUser } from "@/test/db";
import { fakes } from "@/test/fakes";
import { makeCheckpoint } from "../context/checkpoint";
import { loadView } from "../context/view";
import { DISPLAY_MESSAGE_SELECT, toDisplayMessages } from "../presentation/display";
import type { OllamaMessage } from "../providers/ollama";
import { isRunning, watchJob } from "../runtime/jobs";
import { sendMessage, stopConversation } from "../runtime/send";
import { parallelSubagents, runQueue, watchWrites } from "./subagents";

const external = vi.hoisted(() => ({ active: 0, peak: 0 }));
vi.mock("@/server/tools/mcp", () => import("@/test/fakes"));
vi.mock("@/server/security/clamd", () => import("@/test/fakes"));
vi.mock("openai", () => ({
  default: class {
    chat = { completions: { async *create() {
      external.peak = Math.max(external.peak, ++external.active);
      await new Promise((resolve) => setTimeout(resolve, 80));
      external.active--;
      yield { choices: [{ delta: { content: "paid answer" }, finish_reason: "stop" }], usage: { cost: 0.125 } };
    } } };
  },
}));

type Body = { model: string; messages: OllamaMessage[]; options: { temperature?: number }; tools?: { function: { name: string } }[] };
const call = (name: string, args: object) => ({ function: { name, arguments: args } });
const delegate = (agent: string, query: string) => call("call_subagent", { agent, query });

beforeEach(() => {
  fakes.reset();
  vi.stubEnv("SECRETS_KEY", "a".repeat(64));
  vi.stubEnv("OLLAMA_PARALLEL_SUBAGENTS", undefined);
  vi.stubEnv("OPENROUTER_PARALLEL_SUBAGENTS", undefined);
  vi.stubEnv("OPENAI_PARALLEL_SUBAGENTS", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function scenario(answer: (body: Body, index: number, signal: AbortSignal) => object | Promise<object>, maxSubagents = 3) {
  const userId = await newUser();
  const conversationId = await newConversation(userId);
  const own = await createSecret(userId, { handle: "PARENT", description: "parent account", value: "private-parent-value" });
  const special = await createSecret(userId, { handle: "CHILD", description: "child account", value: "private-child-value" });
  const child = await prisma.agent.create({ data: {
    userId, name: "Analyst", baseModel: "ollama:analyst", systemPrompt: "Specialist role", settings: { temperature: 0.3 },
    tools: ["browser", "read_file"], secrets: [special.id],
  } });
  const parent = await prisma.agent.create({ data: {
    userId, name: "Lead", baseModel: "ollama:lead", systemPrompt: "Lead role", settings: { temperature: 0.7 },
    tools: ["browser", "read_file", "edit_file"], secrets: [own.id], subagents: [child.id, "custom"], maxSubagents,
  } });
  const requests: Body[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: "lead" }, { name: "analyst" }] });
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["tools"] });
    if (url.endsWith("/models")) return Response.json({ data: [] });
    if (!url.endsWith("/api/chat")) throw new Error("Unexpected request");
    const body = JSON.parse(String(init?.body)) as Body;
    const i = requests.push(body) - 1;
    const message = await answer(body, i, init!.signal!);
    return new Response(JSON.stringify({ message, done: true }) + "\n");
  });
  const send = async () => {
    const sent = await sendMessage({ userId, conversationId, agentId: parent.id, message: "Parent only", uploads: [], requestId: null });
    if (!("job" in sent)) throw Error(JSON.stringify(sent));
    return sent.job;
  };
  const finish = async () => {
    const job = await send();
    await vi.waitFor(() => expect(isRunning(conversationId)).toBe(false), { timeout: 3500 });
    const lines: Record<string, unknown>[] = [];
    watchJob(conversationId, job.id, 0, (line) => lines.push(JSON.parse(line)));
    const live = lines.reduce(readReplyLine, NEW_REPLY);
    const rows = await prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: DISPLAY_MESSAGE_SELECT });
    return { lines, live, rows, shown: toDisplayMessages(rows) };
  };
  return { userId, conversationId, parent, child, requests, send, finish };
}

it("keeps attachments out of the parent prompt when only a saved subagent can read them", async () => {
  const { conversationId, parent, child, requests, finish } = await scenario((body, i) => {
    if (!i) return { tool_calls: [delegate("Analyst", "Read data.txt")] };
    if (body.model === "lead") return { content: "Parent answer" };
    return body.messages.length === 2 ? { tool_calls: [call("read_file", { file: "data.txt" })] } : { content: "Summary" };
  });
  await prisma.agent.update({ where: { id: parent.id }, data: { tools: [], subagents: [child.id] } });
  await addFile(await addMessage(conversationId, { role: "user", content: "Earlier" }), "data.txt", "long raw document");
  await finish();
  const prompts = requests.filter((r) => r.model === "lead").flatMap((r) => r.messages.map((m) => m.content)).join("\n");
  expect(prompts).not.toContain("long raw document");
  expect(prompts).toContain("data.txt");
  expect(prompts).toContain("Analyst");
  expect(prompts).toContain("Summary");
  expect(requests[2].messages.at(-1)?.content).toContain("long raw document");
});

it("isolates delegated file reads, reasoning, tool output and intermediate text during the job, on reload and in compaction", async () => {
  const { conversationId, userId, requests, parent, finish } = await scenario((body, i) => {
    if (!i) return { tool_calls: [delegate("Analyst", "Read data.txt"), delegate("custom", "Review independently")] };
    if (body.model === "analyst") return body.messages.length === 2
      ? { thinking: "child reasoning", content: "intermediate", tool_calls: [call("read_file", { file: "data.txt" })] }
      : { content: "short summary", thinking: "private-child-value" };
    if (body.messages[1].content === "Review independently") return { content: "second opinion" };
    return { content: "Parent answer" };
  });
  await addFile(await addMessage(conversationId, { role: "user", content: "Old chat" }), "data.txt", "long raw document");
  const { live, rows, shown, lines } = await finish();
  expect(live.error).toBeUndefined();
  const analyst = requests.filter((r) => r.model === "analyst");
  expect(analyst[0].messages).toEqual([
    { role: "system", content: expect.stringContaining("Specialist role") },
    { role: "user", content: "Read data.txt" },
  ]);
  expect(analyst[0].messages[0].content).toContain("CHILD");
  expect(analyst[0].messages[0].content).not.toContain("PARENT");
  expect(analyst[0].options.temperature).toBe(0.3);
  expect(analyst[1].messages.at(-1)?.content).toContain("long raw document");
  expect(requests[1].model).toBe("analyst");
  const custom = requests.find((r) => r.messages[1].content === "Review independently")!;
  expect(custom.messages).toEqual([requests[0].messages[0], { role: "user", content: "Review independently" }]);
  expect(custom.messages[0].content).toContain("PARENT");
  expect(custom.options.temperature).toBe(0.7);
  expect(custom.tools).toEqual(requests[0].tools);
  const final = requests.at(-1)!.messages;
  expect(final.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["short summary", "second opinion"]);
  const privateDetails = /long raw document|child reasoning|intermediate|private-child-value/;
  expect(JSON.stringify(final)).not.toMatch(privateDetails);
  expect(JSON.stringify([rows, lines])).not.toContain("private-child-value");
  expect(rows.filter((r) => r.subagentRunId)).toHaveLength(4);
  const read = rows.find((r) => r.toolName === "read_file")!;
  const recall = await runTool(getToolDefinition("read_result")!, { result: read.position }, {
    userId, conversationId, signal: new AbortController().signal, textBudget: 5000, vision: false,
  });
  expect(recall.error).toBe(true);
  expect(new Set(rows.flatMap((r) => r.subagentRunId ?? [])).size).toBe(2);
  expect(shown.at(-1)?.content).toBe("Parent answer");
  for (const trace of [live.trace, shown.at(-1)!.trace!]) {
    expect(traceText(trace)).toBe("Parent answer");
    expect(trace[0]).toMatchObject({ kind: "tool", step: { label: "Analyst", state: "done", subagent: {
      query: "Read data.txt", trace: [
        { kind: "reasoning", text: "child reasoning" }, { kind: "text", text: "intermediate" },
        { kind: "tool", step: { name: "read_file" } }, { kind: "reasoning" }, { kind: "text", text: "short summary" },
      ],
    } } });
  }
  expect((await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } })).model).toBe(`agent:${parent.id}`);
  const view = await loadView(conversationId, { tools: ["call_subagent"] });
  expect(JSON.stringify(view)).not.toMatch(privateDetails);
  expect(JSON.stringify(view)).toContain("short summary");
  let summary = "";
  await makeCheckpoint({
    conversationId, view, budget: null, by: "user", tools: [getToolDefinition("read_file")!], security: null, signal: new AbortController().signal,
    ask: async (messages) => { summary += JSON.stringify(messages); return "summary"; },
    store: async (text, meta) => { summary += JSON.stringify([text, meta]); return null; },
  });
  expect(summary).toContain("short summary");
  expect(summary).not.toMatch(privateDetails);
});

it("keeps browser pages separate and sends an upload to its own run's browser", async () => {
  const { conversationId, finish } = await scenario((body, i) => {
    if (!i) return { tool_calls: [delegate("Analyst", "a"), delegate("custom", "b")] };
    if (body.messages[1].content === "Work") return { content: "parent answer" };
    if (body.messages.length === 2) return { tool_calls: [
      call("browser_open", { url: "https://example.com/" }),
      call("browser_upload", { files: ["sample.txt"] }),
    ] };
    return { content: "finished" };
  });
  await addFile(await addMessage(conversationId, { role: "user", content: "Work" }), "sample.txt", "Example");
  const { rows } = await finish();
  const runs = rows.filter((r) => r.toolName === "browser_open").map((r) => r.subagentRunId);
  expect(new Set(runs).size).toBe(2);
  expect(fakes.sentFiles.map((file) => file.query.session)).toEqual(runs);
  for (const name of ["browser_open", "browser_upload", "session_end"]) {
    expect(fakes.browserArgs.filter((a) => a.name === name).map((a) => a.session)).toEqual(runs);
  }
});

it("keeps a failed provider's diagnostics inside the delegated run", async () => {
  const { requests, finish } = await scenario((_, i) => {
    if (!i) return { tool_calls: [delegate("custom", "summary")] };
    if (i === 1) throw Error("child request contents");
    return { content: "handled" };
  });
  const { live } = await finish();
  expect(live.error).toBeUndefined();
  expect(JSON.stringify(live.trace)).toContain("child request contents");
  expect(requests[2].messages.at(-1)?.content).toMatch(/Error/);
  expect(JSON.stringify(requests[2])).not.toContain("child request contents");
});

it("does not reattach a subagent's new version of a file the parent had read before delegation", async () => {
  const { conversationId, finish } = await scenario((body, i) => {
    if (!i) return { tool_calls: [call("read_file", { file: "shared.txt" }), delegate("custom", "Edit shared.txt")] };
    if (body.messages.length === 2) return {
      tool_calls: [call("edit_file", { file: "shared.txt", edits: [{ find: "draft", replace: "private child document" }] })],
    };
    return { content: "done" };
  });
  await addFile(await addMessage(conversationId, { role: "user", content: "Work" }), "shared.txt", "draft");
  await finish();
  const [file] = await currentFiles(conversationId);
  expect(Buffer.from(await fileData(file.id)).toString()).toBe("private child document");
  const view = await loadView(conversationId, { tools: ["read_file", "call_subagent"] });
  let checkpoint = "";
  await makeCheckpoint({
    conversationId, view, budget: null, by: "user", tools: [getToolDefinition("read_file")!], security: null, signal: new AbortController().signal,
    ask: async () => "summary",
    store: async (text, meta) => { checkpoint = JSON.stringify([text, meta]); return null; },
  });
  expect(checkpoint).toContain("summary");
  expect(checkpoint).not.toContain("private child document");
});

it("stores the first edit and reports a conflict to a concurrent writer of the same path", async () => {
  vi.stubEnv("OLLAMA_PARALLEL_SUBAGENTS", "true");
  const { conversationId, requests, finish } = await scenario((body, i) => {
    if (!i) return { tool_calls: [delegate("custom", "one"), delegate("custom", "two")] };
    const word = body.messages[1].content;
    if (body.messages.length === 2) return {
      tool_calls: [call("edit_file", { file: "shared.txt", edits: [{ find: word, replace: word.toUpperCase() }] })],
    };
    return { content: "done" };
  });
  await addFile(await addMessage(conversationId, { role: "user", content: "Work" }), "shared.txt", "one two");
  const { rows } = await finish();
  const writes = rows.filter((r) => r.toolName === "edit_file");
  expect(writes).toHaveLength(2);
  expect(writes.flatMap((r) => r.attachments)).toHaveLength(1);
  expect(requests.filter((r) => r.messages.at(-1)?.content.includes("stale_version"))).toHaveLength(1);
  const [file] = await currentFiles(conversationId);
  expect(Buffer.from(await fileData(file.id)).toString()).toMatch(/^(ONE two|one TWO)$/);
});

it("returns the complete final answer even past the general tool clipping threshold", async () => {
  const text = "Detailed review. ".repeat(1000);
  const { finish, requests } = await scenario((_, i) => {
    if (!i) return { tool_calls: [delegate("custom", "Write the review")] };
    return { content: i === 1 ? text : "done" };
  });
  await finish();
  expect(requests[2].messages.at(-1)?.content === text).toBe(true);
});

it("releases a sequential provider for nested work and returns each answer only to its caller", async () => {
  const { finish, requests } = await scenario((body, i) => {
    if (!i) return { tool_calls: [delegate("custom", "Review")] };
    if (body.model === "analyst") return { content: "Detailed result" };
    if (body.messages[1].content === "Review") return body.messages.length === 2
      ? { tool_calls: [delegate("Analyst", "Check sources")] }
      : { content: "Brief review" };
    return { content: "Parent answer" };
  });
  const { live, shown } = await finish();
  expect(requests[2].messages.map((m) => m.content)).toEqual([expect.stringContaining("Specialist role"), "Check sources"]);
  expect(requests[3].messages.at(-1)?.content).toBe("Detailed result");
  expect(requests[4].messages.at(-1)?.content).toBe("Brief review");
  expect(JSON.stringify(requests[4])).not.toMatch(/Detailed result|Check sources/);
  for (const trace of [live.trace, shown.at(-1)!.trace!]) {
    expect(trace[0]).toMatchObject({ step: { state: "done", subagent: { trace: [
      { step: { state: "done", subagent: { query: "Check sources", trace: [{ text: "Detailed result" }] } } },
      { text: "Brief review" },
    ] } } });
  }
});

it("checks ownership and the allowlist, and lets a nested call use its waiting caller's place", async () => {
  const { parent, child, userId, finish, requests } = await scenario((body, i) => {
    if (!i) return { tool_calls: [delegate("Unknown", "no"), delegate("custom", "outer")] };
    if (body.messages[1].content === "outer" && body.messages.length === 2) return { tool_calls: [delegate("custom", "inner")] };
    return { content: `${body.messages[1].content} done` };
  }, 1);
  const foreign = await prisma.agent.create({ data: { userId: await newUser(), name: "Foreign", baseModel: "ollama:test", settings: {} } });
  expect(await subagentSettings(userId, { subagents: [foreign.id, child.id, parent.id, "custom", child.id] }, parent.id))
    .toEqual({ data: { subagents: [child.id, "custom"] } });
  expect(await subagentSettings(userId, { maxSubagents: 1.5 })).toHaveProperty("error");
  const { live } = await finish();
  expect(live.error).toBeUndefined();
  expect(requests).toHaveLength(5);
  expect(requests[3].messages.at(-1)?.content).toBe("inner done");
  expect(requests[4].messages.at(-2)?.content).toMatch(/enabled subagent/);
  expect(requests[4].messages.at(-1)?.content).toBe("outer done");
});

it("runs more subagents than the limit, with no more than the limit at work, nested ones included", async () => {
  vi.stubEnv("OLLAMA_PARALLEL_SUBAGENTS", "true");
  let active = 0, peak = 0;
  const { finish, requests } = await scenario(async (body, i) => {
    if (!i) return { tool_calls: ["a", "b", "nest", "c", "d"].map((query) => delegate("custom", query)) };
    const task = body.messages[1].content;
    if (task.startsWith("Parent only")) {
      return !body.messages.some((m) => m.content.startsWith("later")) ? { tool_calls: [delegate("custom", "later")] } : { content: "done" };
    }
    peak = Math.max(++active, peak);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active--;
    if (task === "nest" && body.messages.length === 2) return { tool_calls: ["x", "y", "z"].map((query) => delegate("custom", query)) };
    return { content: `${task} done` };
  }, 2);
  const { live } = await finish();
  expect(live.error).toBeUndefined();
  expect(peak).toBe(2);
  expect(requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => m.content.split("\n")[0]))
    .toEqual(["a done", "b done", "nest done", "c done", "d done", "later done"]);
  const nest = requests.find((r) => r.messages[1].content === "nest" && r.messages.length > 2)!;
  expect(nest.messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["x done", "y done", "z done"]);
});

it("ends an agent that keeps calling copies of itself", async () => {
  const { finish, requests } = await scenario((body) => body.messages.length === 2 || body.messages.at(-1)?.role === "user"
    ? { tool_calls: [delegate("custom", "again")] } : { content: "done" }, 50);
  const { live } = await finish();
  expect(live.error).toBeUndefined();
  // The reply and three nested runs, two requests each
  expect(requests).toHaveLength(8);
  expect(requests[4].messages.at(-1)?.content).toMatch(/nested 3 deep/);
});

it("starts a waiting run once all its limits have room, and forgets one that is released before its turn", async () => {
  const slotFor = runQueue();
  const agent = { free: 2 }, lane = { free: 1 };
  const started: string[] = [];
  const enter = (name: string, limits: { free: number }[]) => {
    const slot = slotFor(limits);
    void slot.acquire().then(() => started.push(name));
    return slot;
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve));
  const first = enter("first", [agent, lane]);
  const second = enter("second", [agent, lane]);
  // The run waiting for the provider holds no place of the agent's
  const other = enter("other", [agent]);
  const third = enter("third", [agent, lane]);
  await settled();
  expect(started).toEqual(["first", "other"]);
  second.release();
  first.release();
  first.release();
  await settled();
  expect(started).toEqual(["first", "other", "second", "third"]);
  other.release();
  third.release();
  expect([agent, lane]).toEqual([{ free: 2 }, { free: 1 }]);
});

it.each([false, true])("schedules Ollama by provider (parallel=%s) and keeps result order", async (parallel) => {
  if (parallel) vi.stubEnv("OLLAMA_PARALLEL_SUBAGENTS", "true");
  let active = 0, peak = 0;
  const { finish, requests } = await scenario(async (body, i) => {
    if (!i) return { tool_calls: [delegate("custom", "slow"), delegate("custom", "fast")] };
    if (body.messages.length > 2) return { content: "done" };
    const task = body.messages[1].content;
    peak = Math.max(++active, peak);
    await new Promise((resolve) => setTimeout(resolve, task === "slow" ? 100 : 5));
    active--;
    return { content: task };
  });
  await finish();
  expect(peak).toBe(parallel ? 2 : 1);
  expect(requests.at(-1)!.messages.slice(-2).map((m) => m.content.split("\n")[0])).toEqual(["slow", "fast"]);
});

it("charges concurrent external agents to their parent's conversation, including the live cost", async () => {
  external.peak = 0;
  const { userId, child, conversationId, finish } = await scenario((_, i) => !i
    ? { tool_calls: [delegate("Analyst", "a"), delegate("Analyst", "b")] } : { content: "done" });
  await saveApiKey(userId, "openrouter", "fake-test-key");
  await prisma.agent.update({ where: { id: child.id }, data: { baseModel: "openrouter:fake" } });
  const { lines } = await finish();
  expect(external.peak).toBe(2);
  expect(lines.filter((l) => l.cost !== undefined).at(-1)?.cost).toBe(0.25);
  expect((await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } })).cost).toBe(0.25);
  vi.stubEnv("OPENROUTER_PARALLEL_SUBAGENTS", "false");
  expect(parallelSubagents("openrouter")).toBe(false);
  expect(parallelSubagents("openai")).toBe(true);
});

it("stops a running child and discards queued siblings", async () => {
  let stopped = false;
  const { userId, conversationId, requests, send } = await scenario((_, i, signal) => !i
    ? { tool_calls: [delegate("custom", "a"), delegate("custom", "b")] }
    : new Promise<object>((_, reject) => signal.addEventListener("abort", () => { stopped = true; reject(signal.reason); })));
  await send();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  await stopConversation(userId, conversationId);
  expect(stopped).toBe(true);
  expect(requests).toHaveLength(2);
  expect(isRunning(conversationId)).toBe(false);
});

it("rejects a sibling's conflicting write until it has read the changed file", () => {
  const versions = new Map<string, number>();
  const first = watchWrites(versions), second = watchWrites(versions);
  const write = { files: [{ name: "Data.txt", data: "", mimeType: "text/plain" }], text: "", images: [], error: false };
  first.saved(write);
  expect(first.checkWrites(write).error).toBe(false);
  expect(second.checkWrites(write)).toMatchObject({ error: true, files: [], text: expect.stringContaining("stale_version") });
  second.saved({ ...write, files: [], read: { name: "data.txt", fileId: "v2", from: 1, to: 1, total: 1, unit: "lines" } });
  expect(second.checkWrites(write).error).toBe(false);
});
