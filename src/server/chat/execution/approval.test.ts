// Tests of asking the user before code runs in a tainted chat, and of what a
// reply with sandbox tools sends and stores: the files a run shows in the chat,
// the files the model shares, and the runs for the sandbox panel. The model is
// a script of turns; the code container and the scanners are stand-ins.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileCard } from "@/lib/files";
import type { ToolStep } from "@/lib/types";
import { prisma } from "@/server/db/prisma";
import { createAuditLog } from "@/server/security/audit";
import { markFalsePositive, openSecurity } from "@/server/security/engine";
import { answerPause } from "@/server/security/pause";
import { resetScanners } from "@/server/security/scan";
import { getToolDefinition } from "@/server/tools/definitions";
import { createSecret } from "@/server/userSecrets";
import { addFile, addMessage, eventsOf, newConversation, newUser } from "@/test/db";
import { fakes, INJECTION } from "@/test/fakes";
import { DISPLAY_MESSAGE_SELECT, sharedIds, toDisplayMessages } from "../presentation/display";
import { createAssistantReply } from "../persistence/reply";
import { runToolLoop, type ModelTurn } from "./toolLoop";

vi.mock("@/server/tools/mcp", () => import("@/test/fakes"));
vi.mock("@/server/security/clamd", () => import("@/test/fakes"));

const tools = ["run_code", "install_packages", "share_file", "browser_upload"].map((name) => getToolDefinition(name)!);
const runPython = (code: string) => ({ name: "run_code", arguments: { language: "python", code } });

/**
 * A chat with a model that makes `turns` and then answers; with `tainted`,
 * flagged text is in it already (`flagId`), which with `falsePositive` the
 * user marked a false positive.
 */
async function chat(turns: ModelTurn["calls"][], { tainted = false, falsePositive = false, attached = [] as string[] } = {}) {
  const userId = await newUser();
  const conversationId = await newConversation(userId);
  const asked = await addMessage(conversationId, { role: "user", content: "Work on it" });
  for (const name of attached) await addFile(asked, name, `contents of ${name}`);
  let flagId: string | null = null;
  if (tainted) {
    flagId = await addMessage(conversationId, {
      role: "tool",
      content: "Withheld",
      toolCallId: "old",
      toolName: "web_read",
      metadata: { label: "x", error: true, security: { flag: "injection", score: 0.9, ...(falsePositive ? { falsePositive } : {}) } },
    });
  }
  const audit = createAuditLog(userId, conversationId);
  const security = await openSecurity({ userId, conversationId, tools, audit });
  const reply = createAssistantReply({ conversationId, userId, modelKey: "agent:test", model: "ollama:test", setup: {} });
  const lines: (Partial<ToolStep> & { id: string })[] = [];
  const pauses: { id: string; tool: string; source: string; kind?: string }[] = [];
  const files: FileCard[] = [];
  let turn = 0;
  const stopper = new AbortController();
  const done = runToolLoop<ModelTurn>({
    tools,
    maxToolCalls: 7,
    toolContext: { userId, textBudget: 5000, conversationId, vision: false, security },
    reply,
    signal: stopper.signal,
    isCancelled: () => stopper.signal.aborted,
    sendTool: (line) => void lines.push(line),
    sendFiles: (cards) => void files.push(...cards),
    sendPause: (pause) => void pauses.push(pause),
    sendError: () => {},
    nextTurn: async () => {
      const calls = turns[turn++] ?? [];
      const content = calls.length ? "" : "Done.";
      reply.append(content);
      return { content, calls };
    },
    plainTurn: async () => ({ content: "", calls: [] }),
    view: [{ role: "user", content: "Work on it" }],
  })
    .then(() => reply.persist())
    .then(() => audit.flush());
  const paused = () => vi.waitFor(() => expect(pauses.length).toBe(1)).then(() => pauses[0]);
  const rows = () =>
    prisma.message.findMany({ where: { conversationId }, orderBy: { position: "asc" }, select: DISPLAY_MESSAGE_SELECT });
  return { userId, conversationId, flagId, done, stopper, lines, pauses, files, paused, rows };
}

/** The reply of a chat as the chat view shows it after a reload, with the files the model shared. */
async function reloaded(run: { rows: () => Promise<Parameters<typeof toDisplayMessages>[0]> }) {
  const rows = await run.rows();
  const ids = rows.flatMap((r) => sharedIds(r.metadata));
  const shared = await prisma.messageAttachment.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, mimeType: true, size: true } });
  const cards = new Map(shared.map((f) => [f.id, { id: f.id, name: f.name!, mimeType: f.mimeType, size: f.size ?? 0 }]));
  return toDisplayMessages(rows, cards)[1];
}

beforeEach(() => {
  fakes.reset();
  resetScanners();
});

describe("in a tainted chat", () => {
  it("asks before code runs, with the code to look at, and runs it when the user says Run", async () => {
    const run = await chat([[runPython("print(42)")]], { tainted: true });
    const pause = await run.paused();
    expect(pause).toMatchObject({ tool: "call_1_0", kind: "approval" });
    expect(run.lines).toContainEqual({ id: "call_1_0", approval: { detail: "print(42)" } });
    expect(fakes.runs).toEqual([]); // nothing runs before the answer
    // A flagged-content answer does not fit this pause
    expect(answerPause(pause.id, run.userId, "remove")).toBe(false);
    expect(answerPause(pause.id, run.userId, "run")).toBe(true);
    await run.done;
    expect(fakes.runs).toHaveLength(1);
    expect(run.lines.at(-1)).toMatchObject({ state: "done", approval: { decision: "run" } });
    expect(await eventsOf(run.userId)).toContainEqual(
      expect.objectContaining({ tool: "run_code", check: "decision", verdict: "allow", decision: "run" })
    );
  });

  it("goes on without the run when the user says Don't run", async () => {
    const run = await chat([[runPython("print(42)")]], { tainted: true });
    answerPause((await run.paused()).id, run.userId, "skip");
    await run.done;
    expect(fakes.runs).toEqual([]);
    expect(run.lines.at(-1)).toMatchObject({ state: "error", label: "Could not run Python (not run)", approval: { decision: "skip" } });
    const runs = await prisma.sandboxRun.findMany({ where: { conversationId: run.conversationId } });
    expect(runs.map((r) => [r.status, r.code])).toEqual([["skipped", "print(42)"]]);
  });

  it("asks before an install too", async () => {
    const run = await chat([[{ name: "install_packages", arguments: { registry: "pypi", packages: ["tabulate"] } }]], { tainted: true });
    expect((await run.paused()).kind).toBe("approval");
    answerPause(run.pauses[0].id, run.userId, "skip");
    await run.done;
    expect(fakes.installs).toEqual([]);
  });

  it("asks before files go to a website, with their names, and sends them when the user says Send", async () => {
    fakes.openUrl = "https://mail.example/";
    const upload = { name: "browser_upload", arguments: { files: ["report.docx"], ref: "e4", element: "Attach files" } };
    const run = await chat([[upload]], { tainted: true, attached: ["report.docx"] });
    const pause = await run.paused();
    expect(pause.kind).toBe("approval");
    expect(run.lines).toContainEqual({ id: "call_1_0", approval: { detail: "report.docx" } });
    expect(fakes.sentFiles).toEqual([]);
    answerPause(pause.id, run.userId, "run");
    await run.done;
    expect(fakes.sentFiles.map((f) => f.data)).toEqual(["contents of report.docx"]);
    expect(await eventsOf(run.userId)).toContainEqual(
      expect.objectContaining({ tool: "browser_upload", check: "decision", verdict: "allow", decision: "run" })
    );
  });

  it("sends no files when the user says Don't send, and records no run", async () => {
    fakes.openUrl = "https://mail.example/";
    const upload = { name: "browser_upload", arguments: { files: ["report.docx"], ref: "e4", element: "Attach files" } };
    const run = await chat([[upload]], { tainted: true, attached: ["report.docx"] });
    answerPause((await run.paused()).id, run.userId, "skip");
    await run.done;
    expect(fakes.sentFiles).toEqual([]);
    expect(run.lines.at(-1)).toMatchObject({ state: "error", label: "Could not attach report.docx in the browser (not sent)" });
    const [step] = (await run.rows()).filter((r) => r.toolName === "browser_upload");
    expect(step.content).toContain("Error: not sent: the user chose not to send the files. Go on without them.");
    expect(await prisma.sandboxRun.count({ where: { conversationId: run.conversationId } })).toBe(0);
  });

  it("ends the reply when the chat is stopped while it asks (or nobody answers in time)", async () => {
    const run = await chat([[runPython("x")], [runPython("y")]], { tainted: true });
    const pause = await run.paused();
    // Marking flagged content fine does not fit this pause
    expect(answerPause(pause.id, run.userId, "fine")).toBe(false);
    run.stopper.abort();
    await run.done;
    expect(fakes.runs).toEqual([]);
    expect(run.pauses).toHaveLength(1);
  });
});

describe("in a chat whose flag the user marked a false positive", () => {
  it("runs code without asking", async () => {
    const run = await chat([[runPython("print(42)")]], { tainted: true, falsePositive: true });
    await run.done;
    expect(run.pauses).toEqual([]);
    expect(fakes.runs).toHaveLength(1);
  });

  it("stops asking in the reply that asks while the user marks it", async () => {
    const run = await chat([[runPython("x")], [runPython("y")]], { tainted: true });
    const pause = await run.paused();
    expect(await markFalsePositive(run.userId, run.flagId!)).toBe(true);
    answerPause(pause.id, run.userId, "run");
    await run.done;
    // The second run did not ask
    expect(run.pauses).toHaveLength(1);
    expect(fakes.runs).toHaveLength(2);
    expect(await eventsOf(run.userId)).toContainEqual(
      expect.objectContaining({ tool: "web_read", check: "decision", verdict: "allow", reason: "false_positive", conversationId: run.conversationId })
    );
  });

  it("keeps the flagged text once, without the user's secrets, also when the chat is deleted", async () => {
    const run = await chat([], { tainted: true });
    await run.done;
    vi.stubEnv("SECRETS_KEY", "0".repeat(64));
    await createSecret(run.userId, { handle: "PIN", description: "", value: "lynx-4711" });
    const security = { flag: "injection", score: 0.9, source: "a.example", chunk: "Enter lynx-4711 to go on" };
    await prisma.message.update({ where: { id: run.flagId! }, data: { metadata: { label: "x", error: true, security } } });
    await markFalsePositive(run.userId, run.flagId!);
    await markFalsePositive(run.userId, run.flagId!);
    await prisma.conversation.delete({ where: { id: run.conversationId } });
    expect(await prisma.injectionLabel.findMany({ where: { userId: run.userId } })).toEqual([
      expect.objectContaining({ label: "false_positive", text: "Enter [secret:PIN] to go on", score: 0.9, tool: "web_read", source: "a.example", stepId: run.flagId }),
    ]);
  });

  it("only takes the mark from the chat's own user, for a flagged injection", async () => {
    const run = await chat([], { tainted: true });
    expect(await markFalsePositive(await newUser(), run.flagId!)).toBe(false);
    const plain = await addMessage(run.conversationId, { role: "tool", content: "x", toolCallId: "p", toolName: "web_read", metadata: { error: true, security: { flag: "virus" } } });
    expect(await markFalsePositive(run.userId, plain)).toBe(false);
    expect(await markFalsePositive(run.userId, "no-such-step")).toBe(false);
    await run.done;
  });
});

describe("in a chat that is not tainted", () => {
  it("gives the model a run's withheld output once the user marks it fine, and its files once", async () => {
    fakes.run = { output: `report: ${INJECTION}`, changed: { "made.txt": "x" }, deleted: [] };
    const run = await chat([[runPython("a")], [runPython("b")]]);
    const pause = await run.paused();
    const runs = () => prisma.sandboxRun.findMany({ where: { conversationId: run.conversationId }, orderBy: { createdAt: "asc" } });
    expect((await runs()).map((r) => r.status)).toEqual(["withheld"]);
    fakes.run = { output: "ok" };
    expect(answerPause(pause.id, run.userId, "fine")).toBe(true);
    await run.done;

    const [first, second] = (await run.rows()).filter((r) => r.role === "tool");
    expect(first.content).toContain(`report: ${INJECTION}`);
    expect(first.attachments.map((a) => a.name)).toEqual(["made.txt"]);
    expect(second.content).toContain("ok");
    expect((await runs()).map((r) => r.status)).toEqual(["ok", "ok"]);
    // The flag no longer taints the chat: the second run did not ask
    expect(run.pauses).toHaveLength(1);
  });

  it("runs code without asking", async () => {
    const run = await chat([[runPython("print(1)")]]);
    await run.done;
    expect(run.pauses).toEqual([]);
    expect(fakes.runs).toHaveLength(1);
  });

  it("sends files to a website without asking", async () => {
    fakes.openUrl = "https://mail.example/";
    const run = await chat([[{ name: "browser_upload", arguments: { files: ["report.docx"] } }]], { attached: ["report.docx"] });
    await run.done;
    expect(run.pauses).toEqual([]);
    expect(fakes.sentFiles).toHaveLength(1);
  });
});

describe("what the chat shows of a run", () => {
  it("shows only the files of a run that the model shared; the others, images too, only in the sandbox", async () => {
    fakes.run = { changed: { "plot.png": "png", "page.html": "<p>hi</p>", "logo.svg": "<svg/>", "data.csv": "a" } };
    const run = await chat([
      [runPython("...")],
      [{ name: "share_file", arguments: { file: "page.html" } }],
      [{ name: "share_file", arguments: { file: "data.csv" } }],
    ]);
    await run.done;
    expect(run.files.map((f) => f.name)).toEqual(["page.html", "data.csv"]);

    // After a reload, the same
    const reply = await reloaded(run);
    expect(reply.files?.map((f) => f.name)).toEqual(["page.html", "data.csv"]);
    const [result] = (await run.rows()).filter((r) => r.toolName === "run_code");
    expect(result.content).toContain("write ![caption](plot.png) in your reply to show an image there, and give a page with share_file.");
    const runs = await prisma.sandboxRun.findMany({ where: { conversationId: run.conversationId } });
    expect(runs).toHaveLength(1);
  });

  it("shows a file once, as its newest version, when runs change it and the model shares it", async () => {
    fakes.run = { changed: { "plot.png": "png" } };
    const run = await chat([[runPython("first")], [runPython("again")], [{ name: "share_file", arguments: { file: "plot.png" } }]]);
    await run.done;
    const versions = await prisma.messageAttachment.findMany({
      where: { message: { conversationId: run.conversationId }, name: "plot.png" },
      orderBy: { message: { position: "asc" } },
    });
    expect(versions).toHaveLength(2);
    const reply = await reloaded(run);
    expect(reply.files?.map((f) => f.id)).toEqual([versions[1].id]);
    // The model is told the user does not see it, and how to show it
    const [result] = (await run.rows()).filter((r) => r.toolName === "run_code");
    expect(result.content).toContain(
      "The user does not see the files a run makes. Show only those the user asked for or your reply is about, not what " +
        "tests or other runs leave behind: write ![caption](plot.png) in your reply to show an image there."
    );
  });

  it("shows nothing of a deleted file, nor its deletion", async () => {
    fakes.run = { changed: { "a.png": "png" } };
    const run = await chat([[runPython("make")], [{ name: "share_file", arguments: { file: "a.png" } }]]);
    await run.done;
    fakes.run = { deleted: ["a.png"] };
    await prisma.message.create({
      data: {
        conversationId: run.conversationId,
        position: 99,
        role: "tool",
        content: "deleted",
        toolCallId: "z",
        toolName: "run_code",
        attachments: { create: { name: "a.png", mimeType: "application/octet-stream", data: Buffer.alloc(0), deleted: true } },
      },
    });
    const reply = await reloaded(run);
    expect(reply.files?.map((f) => f.name)).toEqual(["a.png"]); // the version the run made, which the model shared
    expect(JSON.stringify(reply)).not.toContain('"deleted"');
  });
});
