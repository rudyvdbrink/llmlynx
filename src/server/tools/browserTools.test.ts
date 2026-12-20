// Tests of the browsing tools with the stand-in for the browser server
// (src/test/fakes.ts): which tools the browser checkbox gives, how old agents
// keep their tools, what a call sends and gets back, and what happens to a
// file a click downloads. The real container is tested from tools/browser-nd.

import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_TOOL_NAMES, validateAgentTools } from "@/lib/agentTools";
import { createAssistantReply } from "@/server/chat/persistence/reply";
import { conversationFiles } from "@/server/files/store";
import { createAuditLog } from "@/server/security/audit";
import { createSecurityContext } from "@/server/security/context";
import { WITHHELD_NOTICE, type SecuritySession } from "@/server/security/engine";
import { resetScanners } from "@/server/security/scan";
import { getToolDefinition, type Args, type ToolResult } from "@/server/tools/definitions";
import { toolGuidance } from "@/server/tools/guidance";
import { toolAvailability, toolsFor } from "@/server/tools/policy";
import { runTool } from "@/server/tools/run";
import { createRedactor } from "@/server/redact";
import type { ChatSecrets } from "@/server/userSecrets";
import { addFile, addMessage, newConversation, newUser } from "@/test/db";
import { fakes, INJECTION, VIRUS } from "@/test/fakes";

vi.mock("@/server/tools/mcp", () => import("@/test/fakes"));
vi.mock("@/server/security/clamd", () => import("@/test/fakes"));

type Chat = { userId: string; conversationId: string; call: (name: string, args?: Args) => Promise<ToolResult> };

async function newChat(secrets?: ChatSecrets): Promise<Chat> {
  const userId = await newUser();
  const conversationId = await newConversation(userId);
  await addMessage(conversationId, { role: "user", content: "Browse" });
  const security: SecuritySession = { userId, context: createSecurityContext(), audit: createAuditLog(userId, conversationId) };
  const reply = createAssistantReply({ conversationId, userId, modelKey: "agent:test", model: "ollama:test", setup: {} });
  const call = async (name: string, args: Args = {}) => {
    const ctx = { userId, textBudget: 8000, conversationId, vision: false, security, signal: new AbortController().signal, secrets };
    const result = await runTool(getToolDefinition(name)!, args, ctx);
    await reply.saveToolResult({ ...result, call: { id: randomUUID(), name, arguments: args }, content: result.text, label: "" });
    return result;
  };
  return { userId, conversationId, call };
}

beforeEach(() => {
  fakes.reset();
  resetScanners();
});

describe("the browser checkbox", () => {
  it("gives the browsing tools, and the screenshot with its own checkbox", () => {
    const names = (tools: unknown) => toolsFor({ tools }, ["tools", "vision"]).map((t) => t.name).sort();
    expect(names(["browser"])).toEqual([...BROWSER_TOOL_NAMES, "read_result"].sort());
    // With the screenshot comes clicking a point of it, for what has no ref
    expect(names(["browser", "browser_screenshot"])).toEqual(
      [...BROWSER_TOOL_NAMES, "browser_click_point", "browser_screenshot", "read_result"].sort()
    );
    expect(toolsFor({ tools: ["browser", "browser_screenshot"] }, ["tools"]).map((t) => t.name)).not.toContain("browser_click_point");
    // A screenshot needs a page open in the browser
    expect(names(["browser_screenshot"])).toEqual([]);
    expect(names(["web_search"])).toEqual(["read_result", "web_search"]);
  });

  it("keeps the tools of agents saved with the old names", () => {
    expect(validateAgentTools(["web_search", "web_read_rendered", "web_screenshot", "web_fetch"])).toEqual({
      ok: true,
      value: ["web_search", "browser", "browser_screenshot", "web_fetch"],
    });
    expect(validateAgentTools(["web_screenshot"])).toEqual({ ok: true, value: [] });
  });

  it("is available when the browsing tools are, and the screenshot needs vision", () => {
    const of = (name: string, capabilities: string[] | null) => toolAvailability(capabilities).find((t) => t.name === name);
    expect(of("browser", ["tools"])).toEqual({ name: "browser", available: true });
    expect(of("browser_screenshot", ["tools"])).toMatchObject({ available: false, reason: "Needs a model that can see images" });
    expect(of("browser", ["vision"])).toMatchObject({ available: false });
  });

  it("tells the model how to browse and how to get pictures off a page", () => {
    const guidance = toolGuidance(toolsFor({ tools: ["web_search", "web_read", "browser", "web_fetch"] }, ["tools"]), 7);
    expect(guidance).toContain("browser_open gives a snapshot with refs");
    expect(guidance).toContain("when web_read returns little or is refused");
    expect(guidance).toContain("download it with web_fetch to show it");
    expect(toolGuidance(toolsFor({ tools: ["web_search"] }, ["tools"]), 7)).not.toContain("browser_open");
  });
});

describe("a secret", () => {
  const all = [
    { handle: "EMAIL_ADDRESS", value: "john.doe@example.com" },
    { handle: "EMAIL_PASSWORD", value: "S3cr3t-Pa55" },
  ];
  const secrets: ChatSecrets = {
    redactor: createRedactor(all),
    all,
    allowed: [{ handle: "EMAIL_PASSWORD", description: "Login for shop.example", value: "S3cr3t-Pa55" }],
  };

  it("is filled in by its handle, and never comes back in a result", async () => {
    const chat = await newChat(secrets);
    fakes.pages.set("https://shop.example/login", 'textbox "Email" [e1] value="john.doe@example.com"\ntextbox "Password" [e2]\nWelcome S3cr3t-Pa55');
    const opened = await chat.call("browser_open", { url: "https://shop.example/login" });
    expect(opened.text).toContain('value="[secret:EMAIL_ADDRESS]"');
    expect(opened.text).not.toMatch(/john\.doe|S3cr3t/);
    // The browser gets every secret, to take out of what it says and to cover in screenshots
    expect(fakes.browserArgs[0].secrets).toEqual(all);

    const filled = await chat.call("load_secret", { handle: "EMAIL_PASSWORD", ref: "e2", element: "Password", submit: true });
    expect(filled.error).toBe(false);
    expect(fakes.browserArgs[1]).toMatchObject({ name: "browser_type_secret", handle: "EMAIL_PASSWORD", value: "S3cr3t-Pa55", ref: "e2", submit: true });
    expect(filled.text).toContain("Welcome [secret:EMAIL_PASSWORD]");

    // Only the secrets the agent may use
    const refused = await chat.call("load_secret", { handle: "EMAIL_ADDRESS", ref: "e1", element: "Email" });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("The secrets you can use are: EMAIL_PASSWORD");
    expect(fakes.browserArgs).toHaveLength(2);
  });
});

describe("a browsing call", () => {
  it("carries the user and chat ids and the text budget, and gets the snapshot back, scanned", async () => {
    const chat = await newChat();
    fakes.pages.set("https://shop.example/dogs", 'heading "Dogs" [h1]\nlink "Buy" [e1] -> https://shop.example/buy');
    const result = await chat.call("browser_open", { url: "https://shop.example/dogs" });
    expect(result.error).toBe(false);
    expect(result.text).toContain('link "Buy" [e1]');
    expect(fakes.browserArgs).toEqual([
      { name: "browser_open", url: "https://shop.example/dogs", user: chat.userId, session: chat.conversationId, max_chars: 8000, secrets: [] },
    ]);
    expect(fakes.guardTexts).toHaveLength(1);
    const click = await chat.call("browser_click", { ref: "e1", element: "Buy" });
    expect(click.error).toBe(false);
    expect(fakes.browserArgs[1]).toMatchObject({ name: "browser_click", ref: "e1", element: "Buy", session: chat.conversationId });
    // Without a ref, the words alone find the element
    await chat.call("browser_click", { element: "Buy" });
    expect(fakes.browserArgs[2]).toMatchObject({ name: "browser_click", element: "Buy" });
    expect(fakes.browserArgs[2]).not.toHaveProperty("ref");
  });

  it("refuses bad arguments before calling the server", async () => {
    const chat = await newChat();
    expect((await chat.call("browser_open", { url: "ftp://x" })).error).toBe(true);
    expect((await chat.call("browser_click", {})).error).toBe(true);
    // The words for the element are what the server checks a ref against
    expect((await chat.call("browser_click", { ref: "e1" })).text).toBe(
      "Error: element is required: what you click, in words from its line in the snapshot."
    );
    expect((await chat.call("browser_type", { ref: "e1", text: "x" })).error).toBe(true);
    expect((await chat.call("browser_key", { key: "F13" })).error).toBe(true);
    expect(fakes.browserArgs).toEqual([]);
  });

  it("passes the server's error to the model", async () => {
    const chat = await newChat();
    const result = await chat.call("browser_snapshot");
    expect(result).toMatchObject({ error: true, text: "Error: No page is open in the browser. Open one with browser_open first." });
  });

  it("withholds a snapshot with an injection, like any page", async () => {
    const chat = await newChat();
    fakes.pages.set("https://evil.example/", `A page. ${INJECTION}`);
    const result = await chat.call("browser_open", { url: "https://evil.example/" });
    expect(result.text).toBe(WITHHELD_NOTICE);
    expect(result.security).toMatchObject({ flag: "injection", source: "evil.example" });
  });

  it("sends web_fetch with the chat's ids, so the server can use its session", async () => {
    const chat = await newChat();
    fakes.downloads.set("https://data.example/a.csv", { type: "text/csv", data: "a,b\n1,2\n" });
    const result = await chat.call("web_fetch", { url: "https://data.example/a.csv" });
    expect(result.error).toBe(false);
    expect(fakes.browserArgs).toEqual([{ name: "browser_fetch", url: "https://data.example/a.csv", user: chat.userId, session: chat.conversationId }]);
  });
});

describe("a file a click downloads", () => {
  it("goes into the sandbox, checked as a download", async () => {
    const chat = await newChat();
    fakes.pages.set("https://data.example/", 'button "Export CSV" [e1]');
    await chat.call("browser_open", { url: "https://data.example/" });
    fakes.clickDownload = { name: "export.csv", type: "text/csv", data: "a,b\n1,2\n" };
    const result = await chat.call("browser_click", { ref: "e1", element: "Export" });
    expect(result.error).toBe(false);
    expect(result.text).toContain("Downloaded https://data.example/ to export.csv in the sandbox");
    expect(result.text).not.toContain("Downloaded: export.csv");
    expect(result.files.map((f) => f.name)).toEqual(["export.csv"]);
    expect((await conversationFiles(chat.conversationId)).map((f) => [f.name, f.origin])).toEqual([["export.csv", "internet"]]);
    // The file's text and the snapshot were both scanned
    expect(fakes.clamdScans.some((text) => text.includes("a,b"))).toBe(true);
  });

  it("discards a file with a virus and keeps the snapshot", async () => {
    const chat = await newChat();
    fakes.pages.set("https://data.example/", 'button "Export" [e1]');
    await chat.call("browser_open", { url: "https://data.example/" });
    fakes.clickDownload = { name: "bad.txt", type: "text/plain", data: VIRUS };
    const result = await chat.call("browser_click", { ref: "e1", element: "Export" });
    expect(result.error).toBe(false);
    expect(result.text).toContain("bad.txt, was discarded: it was flagged as malware");
    expect(result.files).toEqual([]);
    expect(await conversationFiles(chat.conversationId)).toEqual([]);
  });

  it("withholds a file with an injection and pauses, as web_fetch would", async () => {
    const chat = await newChat();
    fakes.pages.set("https://data.example/", 'button "Export" [e1]');
    await chat.call("browser_open", { url: "https://data.example/" });
    fakes.clickDownload = { name: "notes.txt", type: "text/plain", data: `Hello. ${INJECTION}` };
    const result = await chat.call("browser_click", { ref: "e1", element: "Export" });
    expect(result.text).toBe(WITHHELD_NOTICE);
    expect(result.security?.flag).toBe("injection");

    // Marked fine, the file is kept and the model gets the page with it, without being asked again
    const allowed = await result.pause!.allow();
    expect(allowed).toMatchObject({ error: false, files: [{ name: "notes.txt" }] });
    expect(allowed.text).toContain("URL: https://data.example/");
    expect(allowed.text).toContain(`Hello. ${INJECTION}`);
  });

  it("still withholds the page around a file the user marked fine", async () => {
    const chat = await newChat();
    fakes.pages.set("https://data.example/", "nothing here");
    await chat.call("browser_open", { url: "https://data.example/" });
    fakes.pages.set("https://data.example/", `Now ${INJECTION}!`);
    fakes.clickDownload = { name: "notes.txt", type: "text/plain", data: `Hello. ${INJECTION}` };
    const result = await chat.call("browser_click", { ref: "e1", element: "Export" });
    const allowed = await result.pause!.allow();
    expect(allowed.text).toBe(WITHHELD_NOTICE);
    expect((await allowed.pause!.allow()).text).toContain(`Now ${INJECTION}!`);
  });

  it("takes the user's secrets out of a download marked fine", async () => {
    const secrets = { redactor: createRedactor([{ handle: "PIN", value: "lynx-4711" }]), all: [], allowed: [] };
    const chat = await newChat(secrets);
    fakes.downloads.set("https://data.example/b.txt", { type: "text/plain", data: `${INJECTION}, with lynx-4711` });
    const result = await chat.call("web_fetch", { url: "https://data.example/b.txt" });
    const allowed = await result.pause!.allow();
    expect(allowed.text).toContain(`${INJECTION}, with [secret:PIN]`);
  });

  it("refuses a web page in place of a file", async () => {
    const chat = await newChat();
    fakes.pages.set("https://data.example/", 'button "Export" [e1]');
    await chat.call("browser_open", { url: "https://data.example/" });
    fakes.clickDownload = { name: "photo.jpg", type: "image/jpeg", data: "<!DOCTYPE html><html><body>no</body></html>" };
    const result = await chat.call("browser_click", { ref: "e1", element: "Export" });
    expect(result.error).toBe(false);
    expect(result.text).toContain("was not kept: the URL gave a web page");
    expect(result.files).toEqual([]);
  });
});

describe("attaching files to a page", () => {
  async function withFiles() {
    const chat = await newChat();
    const message = await addMessage(chat.conversationId, { role: "user", content: "Mail these" });
    await addFile(message, "report.docx", "the report");
    await addFile(message, "out/script.py", "print(1)");
    fakes.pages.set("https://mail.example/", 'button "Attach files" [e4]');
    return chat;
  }

  it("sends the sandbox files it names to the browser, then gives the page their ids", async () => {
    const chat = await withFiles();
    await chat.call("browser_open", { url: "https://mail.example/" });
    const result = await chat.call("browser_upload", { files: ["report.docx", "script.py"], ref: "e4", element: "Attach files" });
    expect(result.error).toBe(false);
    expect(fakes.sentFiles).toEqual([
      { query: { user: chat.userId, session: chat.conversationId, name: "report.docx" }, data: "the report" },
      { query: { user: chat.userId, session: chat.conversationId, name: "script.py" }, data: "print(1)" },
    ]);
    expect(fakes.browserArgs.at(-1)).toMatchObject({
      name: "browser_upload",
      files: [
        { id: "id-1/report.docx", path: "report.docx" },
        { id: "id-2/script.py", path: "out/script.py" },
      ],
      ref: "e4",
      element: "Attach files",
      session: chat.conversationId,
    });
    expect(getToolDefinition("browser_upload")!.effects.sendsFiles).toBe(true);
  });

  it("gives the file choice the page asks for without a ref, and takes one name as a list", async () => {
    const chat = await withFiles();
    await chat.call("browser_open", { url: "https://mail.example/" });
    await chat.call("browser_upload", { files: "report.docx" });
    expect(fakes.browserArgs.at(-1)).toEqual(expect.objectContaining({ files: [{ id: "id-1/report.docx", path: "report.docx" }] }));
    expect(fakes.browserArgs.at(-1)).not.toHaveProperty("ref");
  });

  it("refuses files that are not in the sandbox, and says which are", async () => {
    const chat = await withFiles();
    await chat.call("browser_open", { url: "https://mail.example/" });
    const result = await chat.call("browser_upload", { files: ["report.docx", "secret.txt"], ref: "e4", element: "Attach files" });
    expect(result.error).toBe(true);
    expect(result.text).toContain("there is no file “secret.txt” in this conversation. Its files are: report.docx, out/script.py");
    expect(fakes.sentFiles).toEqual([]);
    expect((await chat.call("browser_upload", { files: [] })).text).toContain("files is required");
  });

  it("needs a page open in the browser", async () => {
    const chat = await withFiles();
    const result = await chat.call("browser_upload", { files: ["report.docx"] });
    expect(result.error).toBe(true);
    expect(result.text).toContain("No page is open in the browser");
  });

  it("is a browsing tool the browser checkbox gives, with guidance", () => {
    const tools = toolsFor({ tools: ["browser"] }, ["tools"]);
    expect(tools.map((t) => t.name)).toContain("browser_upload");
    expect(toolGuidance(tools, 7)).toContain("give browser_upload their names");
  });
});
