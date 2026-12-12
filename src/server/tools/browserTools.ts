// The browsing tools: a real Chrome of the chat's own on the browser server
// (tools/browser-nd), which keeps a session per chat with its tabs, cookies
// and logins. Every tool acts on the chat's open page and returns a fresh
// snapshot of it: an outline with refs (e1, e2, ...) for the elements the
// model can click or type into, which stay with their elements while the page
// is open. A click or typing names its element in words as well as by ref:
// the server refuses a ref that does not show them. The app adds the user and
// chat ids to every call; the server binds a session to them and refuses any
// other pair. Files
// a click downloads come back with the snapshot and are stored like
// web_fetch's (see server/sandbox/webFetch.ts). Files of the sandbox go the
// other way with browser_upload: each is sent to the server as it is, then
// given to the page. See definitions.ts for what a tool definition is.

import { AGENT_TOOL_INFO } from "@/lib/agentTools";
import { baseName } from "@/lib/files";
import { conversationFiles, fileData, findFile, type ConversationFile } from "@/server/files/store";
import { serverError, storeDownload } from "@/server/sandbox/webFetch";
import { checkStart, checkUrl, shortUrl, shorten, urlParameter } from "./args";
import { getToolServer } from "./config";
import type { Args, ToolCallContext, ToolDefinition, ToolResult, ToolState } from "./definitions";
import { callMcpTool, putToolFile, type ToolFile } from "./mcp";

// Images a model may get and the chat view may show; the browser server sends JPEG
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BASE64 = 6 * 1024 * 1024;
// A call may wait up to 2 minutes for a free browser session, then work (see tools/browser-nd/src/sessions.py)
const BROWSER_TIMEOUT_MS = 180_000;
const KEYS = ["Enter", "Escape", "Tab", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End", "Backspace", "Delete", "Space"];

const failure = (text: string): ToolResult => ({ text: `Error: ${text}`, images: [], files: [], error: true });

// Browsing happens on the internet; nothing runs in the sandbox
const BROWSING = { untrustedOutput: true, exec: false, sendsFiles: false };

const labels = (running: string, done: string, failed: string) => (_args: Args, state: ToolState) =>
  state === "running" ? running : state === "done" ? done : failed;

/**
 * Calls `name` on the browser server for the chat, with the ids the server
 * binds the chat's session to, the text budget and the user's secrets, which
 * it takes out of what it returns (before it cuts any text short) and covers
 * in screenshots. Stores the files it returns in the sandbox: a file that is
 * flagged for an injection takes the place of the whole result, as
 * web_fetch's would, until the user marks it fine.
 */
async function browse(name: string, args: Args, ctx: ToolCallContext): Promise<ToolResult> {
  let out;
  try {
    out = await callMcpTool(
      getToolServer("browser"),
      name,
      { ...args, user: ctx.userId, session: ctx.conversationId, max_chars: ctx.textBudget, secrets: ctx.secrets?.all ?? [] },
      { signal: ctx.signal, timeoutMs: BROWSER_TIMEOUT_MS }
    );
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    console.error(`${name} failed: ${(err as Error)?.message || err}`);
    return failure("the browser did not answer. It may be down; try again later.");
  }
  if (out.isError) return failure(serverError(out.text) || "the browser failed at this step.");
  const images = out.images.filter((i) => IMAGE_TYPES.includes(i.mimeType) && i.data.length <= MAX_IMAGE_BASE64);
  const files: ToolFile[] = [];
  const notes: string[] = [];
  const fine: string[] = [];
  const pageUrl = /^URL: (\S+)/m.exec(out.text)?.[1] ?? "";
  // The server's own line about a download says what the sandbox now has
  const text = out.text.replace(/^Downloaded: .*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

  /** The result, once the files from the one at `next` on are stored */
  async function storeFrom(next: number): Promise<ToolResult> {
    for (let i = next; i < out!.files.length; i++) {
      const file = out!.files[i];
      const stored = await storeDownload(
        { data: Buffer.from(file.data, "base64"), name: file.name, type: file.mimeType, url: pageUrl || file.name },
        ctx,
        { tool: name }
      );
      if (stored.outcome === "stored") {
        files.push(stored.file);
        notes.push(stored.text);
      } else if (stored.outcome !== "flagged") {
        notes.push(stored.outcome === "same" ? stored.text : `The file the page downloaded was not kept: ${stored.text}`);
      } else if (stored.flag === "injection") {
        return stored.withheld((kept) => {
          files.push(kept.file);
          notes.push(kept.text);
          // The page itself is still scanned
          fine.push(kept.text);
          return storeFrom(i + 1);
        });
      } else {
        notes.push(
          stored.flag === "virus"
            ? `The file the page downloaded, ${file.name}, was discarded: it was flagged as malware.`
            : `The file the page downloaded, ${file.name}, could not be checked for safety, so it was not kept.`
        );
      }
    }
    return { text: notes.length ? `${text}\n\n${notes.join("\n\n")}` : text, images, files, error: false, ...(fine.length ? { fine } : {}) };
  }
  return storeFrom(0);
}

/** The file names a browser_upload call gives: a list, or one name; each once. */
export function uploadNames(args: Args): string[] {
  const list = Array.isArray(args.files) ? args.files : typeof args.files === "string" ? [args.files] : [];
  return [...new Set(list.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
}

/**
 * browser_upload: sends the sandbox files the call names to the browser
 * server, as they are and without a size limit, then has it give them to the
 * page. Only files of the chat's own sandbox can go; the model names them.
 */
async function upload(args: Args, ctx: ToolCallContext): Promise<ToolResult> {
  const wanted = uploadNames(args);
  if (!wanted.length) return failure("files is required: the names of the files of this conversation to attach.");
  const files = await conversationFiles(ctx.conversationId);
  const chosen: ConversationFile[] = [];
  const missing: string[] = [];
  for (const name of wanted) {
    const file = findFile(files, name);
    if (!file) missing.push(name);
    else if (!chosen.some((c) => c.id === file.id)) chosen.push(file);
  }
  if (missing.length) {
    const known = files.map((f) => f.name).join(", ");
    return failure(`there is no file ${missing.map((m) => `“${m}”`).join(", ")} in this conversation. Its files are: ${known || "none"}.`);
  }
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  const element = typeof args.element === "string" ? args.element.trim() : "";
  const sent: { id: string; path: string }[] = [];
  try {
    for (const file of chosen) {
      const query = { user: ctx.userId, session: ctx.conversationId, name: baseName(file.name) };
      const answer = await putToolFile(getToolServer("browser"), "files", query, await fileData(file.id), { signal: ctx.signal });
      if (typeof answer.id !== "string") throw new Error("the browser gave no id for the file");
      sent.push({ id: answer.id, path: file.name });
    }
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const message = (err as Error)?.message || String(err);
    console.error(`browser_upload could not send a file: ${message}`);
    return failure(/^No page is open/.test(message) ? message : "the browser did not take the file. It may be down; try again later.");
  }
  return browse("browser_upload", { files: sent, ...(ref ? { ref } : {}), ...(element ? { element } : {}) }, ctx);
}

const SNAPSHOT =
  "Returns a snapshot of the page: its headings, text, links, buttons and fields. Everything you can click or type " +
  "into has a ref such as e12 for browser_click and browser_type, list rows and cards included (shown as clickable, " +
  "with what they show under them). An element keeps its ref while the page is open.";
// The model's words for the element it means: the browser refuses a ref that does not show them
const elementParameter = (what: string) => ({
  type: "string",
  description: `${what}, in words from its line in the snapshot, such as its name or text`,
});

export const BROWSER_TOOLS: ToolDefinition[] = [
  {
    name: "browser_open",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Open a web page in this chat's own real browser, which keeps its cookies and logins. Use it for pages that " +
      "need JavaScript, a login, clicking or typing, or that refuse web_read. " +
      SNAPSHOT +
      " Pictures on the page show as img with their URL: download one with web_fetch to show it to the user.",
    parameters: { type: "object", properties: { url: urlParameter }, required: ["url"] },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label(args, state) {
      const page = shortUrl(args.url);
      if (state === "running") return `Opening ${page} in the browser`;
      return state === "done" ? `Opened ${page} in the browser` : `Could not open ${page} in the browser`;
    },
    run(args, ctx) {
      const url = checkUrl(args.url);
      if ("error" in url) return Promise.resolve(failure(url.error));
      return browse("browser_open", { url: url.url }, ctx);
    },
  },
  {
    name: "browser_snapshot",
    icon: AGENT_TOOL_INFO.browser.icon,
    description: "A fresh snapshot of the page open in the browser. " + SNAPSHOT,
    parameters: { type: "object", properties: {}, required: [] },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label: labels("Looking at the page in the browser", "Looked at the page in the browser", "Could not look at the page in the browser"),
    run: (_args, ctx) => browse("browser_snapshot", {}, ctx),
  },
  {
    name: "browser_click",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Click an element of the open page and wait for the page to settle. Give its ref from the snapshot and, as " +
      "element, the words its line shows, such as its name: a ref that does not show them is not clicked. Something " +
      "without a ref can be clicked by element alone: the text the snapshot shows for it. Returns a new snapshot. A " +
      "file the click downloads goes into the sandbox.",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "The element's ref from the snapshot, such as e12. Leave it out only for something without a ref" },
        element: elementParameter("What you click"),
      },
      required: ["element"],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label(args, state) {
      const what = typeof args.element === "string" && args.element.trim() ? `“${shorten(args.element.trim(), 40)}”` : "";
      if (state === "running") return what ? `Clicking ${what} in the browser` : "Clicking in the browser";
      if (state === "done") return what ? `Clicked ${what} in the browser` : "Clicked in the browser";
      return what ? `Could not click ${what} in the browser` : "Could not click in the browser";
    },
    run(args, ctx) {
      const ref = typeof args.ref === "string" ? args.ref.trim() : "";
      const element = typeof args.element === "string" ? args.element.trim() : "";
      if (!element) return Promise.resolve(failure("element is required: what you click, in words from its line in the snapshot."));
      return browse("browser_click", ref ? { ref, element } : { element }, ctx);
    },
  },
  {
    name: "browser_type",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Type text into a field of the open page by its ref, replacing what it holds, or pick an option of a list by " +
      "its text. Give as element the field's words from its snapshot line, such as its name: a ref that does not show " +
      "them is not typed into. With submit true, Enter is pressed after. Returns a new snapshot.",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "The field's ref from the snapshot" },
        element: elementParameter("The field"),
        text: { type: "string", description: "What to type, or the option to pick" },
        submit: { type: "boolean", description: "true to press Enter after typing. Default false" },
      },
      required: ["ref", "element", "text"],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label(args, state) {
      const what = typeof args.text === "string" && args.text.trim() ? `“${shorten(args.text, 40)}”` : "text";
      if (state === "running") return `Typing ${what} in the browser`;
      return state === "done" ? `Typed ${what} in the browser` : `Could not type ${what} in the browser`;
    },
    run(args, ctx) {
      const ref = typeof args.ref === "string" ? args.ref.trim() : "";
      const element = typeof args.element === "string" ? args.element.trim() : "";
      if (!ref) return Promise.resolve(failure("ref is required: the field's ref from the snapshot."));
      if (!element) return Promise.resolve(failure("element is required: the field, in words from its line in the snapshot."));
      if (typeof args.text !== "string") return Promise.resolve(failure("text is required."));
      const submit = args.submit === true || args.submit === "true";
      return browse("browser_type", { ref, element, text: args.text, submit }, ctx);
    },
  },
  {
    name: "load_secret",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Fill one of the user's secrets, such as a password, into a field of the open page, replacing what it holds. " +
      "Give the secret's handle, the field's ref and, as element, the field's words from its snapshot line. You never " +
      "see the value: wherever it shows, it reads [secret:HANDLE]. With submit true, Enter is pressed after. Returns " +
      "a new snapshot.",
    parameters: {
      type: "object",
      properties: {
        handle: { type: "string", description: "The secret's handle, such as EMAIL_PASSWORD" },
        ref: { type: "string", description: "The field's ref from the snapshot" },
        element: elementParameter("The field"),
        submit: { type: "boolean", description: "true to press Enter after filling it in. Default false" },
      },
      required: ["handle", "ref", "element"],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label(args, state) {
      const handle = typeof args.handle === "string" && args.handle.trim() ? shorten(args.handle.trim(), 40) : "a secret";
      if (state === "running") return `Filling in ${handle} in the browser`;
      return state === "done" ? `Filled in ${handle} in the browser` : `Could not fill in ${handle} in the browser`;
    },
    run(args, ctx) {
      const handle = typeof args.handle === "string" ? args.handle.trim().replace(/^\[secret:(.*)\]$/, "$1") : "";
      const ref = typeof args.ref === "string" ? args.ref.trim() : "";
      const element = typeof args.element === "string" ? args.element.trim() : "";
      const allowed = ctx.secrets?.allowed ?? [];
      const secret = allowed.find((s) => s.handle === handle);
      if (!secret) {
        const known = allowed.map((s) => s.handle).join(", ");
        return Promise.resolve(failure(`there is no secret ${handle ? `“${handle}”` : "without a handle"}. The secrets you can use are: ${known || "none"}.`));
      }
      if (!ref) return Promise.resolve(failure("ref is required: the field's ref from the snapshot."));
      if (!element) return Promise.resolve(failure("element is required: the field, in words from its line in the snapshot."));
      const submit = args.submit === true || args.submit === "true";
      return browse("browser_type_secret", { ref, element, handle: secret.handle, value: secret.value, submit }, ctx);
    },
  },
  {
    name: "browser_key",
    icon: AGENT_TOOL_INFO.browser.icon,
    description: `Press a key on the open page: ${KEYS.join(", ")}. Returns a new snapshot.`,
    parameters: {
      type: "object",
      properties: { key: { type: "string", enum: KEYS, description: "The key to press" } },
      required: ["key"],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label(args, state) {
      const key = typeof args.key === "string" && args.key.trim() ? shorten(args.key, 20) : "a key";
      if (state === "running") return `Pressing ${key} in the browser`;
      return state === "done" ? `Pressed ${key} in the browser` : `Could not press ${key} in the browser`;
    },
    run(args, ctx) {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      if (!KEYS.includes(key)) return Promise.resolve(failure(`key must be one of ${KEYS.join(", ")}.`));
      return browse("browser_key", { key }, ctx);
    },
  },
  {
    name: "browser_scroll",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Scroll the open page one screen down or up, so that content which loads on scroll appears. Returns a " +
      "snapshot of what is visible now.",
    parameters: {
      type: "object",
      properties: { direction: { type: "string", enum: ["down", "up"], description: "down or up. Default down" } },
      required: [],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label(args, state) {
      const direction = args.direction === "up" ? "up" : "down";
      if (state === "running") return `Scrolling ${direction} in the browser`;
      return state === "done" ? `Scrolled ${direction} in the browser` : `Could not scroll ${direction} in the browser`;
    },
    run: (args, ctx) => browse("browser_scroll", { direction: args.direction === "up" ? "up" : "down" }, ctx),
  },
  {
    name: "browser_read",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Read the text of the open page from top to bottom, with its links, as web_read would: for long articles. " +
      "Long pages come in parts; the result says which start to use for the next part.",
    parameters: {
      type: "object",
      properties: {
        start: { type: "integer", description: "For long pages: the character to start reading at, as the previous result says. Default 0" },
      },
      required: [],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label: labels("Reading the page in the browser", "Read the page in the browser", "Could not read the page in the browser"),
    run(args, ctx) {
      const start = checkStart(args.start);
      if ("error" in start) return Promise.resolve(failure(start.error));
      return browse("browser_read", { start: start.start }, ctx);
    },
  },
  {
    name: "browser_screenshot",
    icon: AGENT_TOOL_INFO.browser_screenshot.icon,
    description:
      "Look at a screenshot of the screen the browser shows now. Use it when the layout, images or charts of the " +
      "open page matter. Scroll with browser_scroll to see further down.",
    parameters: { type: "object", properties: {}, required: [] },
    server: "browser",
    needs: ["tools", "vision"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label: labels("Taking a screenshot in the browser", "Took a screenshot in the browser", "Could not take a screenshot in the browser"),
    run: (_args, ctx) => browse("browser_screenshot", {}, ctx),
  },
  {
    name: "browser_click_point",
    icon: AGENT_TOOL_INFO.browser_screenshot.icon,
    description:
      "Click a point of the page, in the pixels of the last screenshot, for what the snapshot has no ref for, such " +
      "as a map or a canvas. Use browser_click for anything with a ref. Returns a new snapshot.",
    parameters: {
      type: "object",
      properties: {
        x: { type: "number", description: "Pixels from the left of the screenshot" },
        y: { type: "number", description: "Pixels from the top of the screenshot" },
      },
      required: ["x", "y"],
    },
    server: "browser",
    needs: ["tools", "vision"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label: labels("Clicking a point in the browser", "Clicked a point in the browser", "Could not click a point in the browser"),
    run(args, ctx) {
      const x = Number(args.x);
      const y = Number(args.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
        return Promise.resolve(failure("x and y are required: a point of the last screenshot, in its pixels."));
      }
      return browse("browser_click_point", { x, y }, ctx);
    },
  },
  {
    name: "browser_back",
    icon: AGENT_TOOL_INFO.browser.icon,
    description: "Go back to the previous page in the browser. Returns a new snapshot.",
    parameters: { type: "object", properties: {}, required: [] },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    effects: BROWSING,
    label: labels("Going back in the browser", "Went back in the browser", "Could not go back in the browser"),
    run: (_args, ctx) => browse("browser_back", {}, ctx),
  },
  {
    name: "browser_upload",
    icon: AGENT_TOOL_INFO.browser.icon,
    description:
      "Attach files of this conversation to the open page, such as to an email or a form, as if they were picked on a " +
      "computer. Give their names, and the ref of the page's button or field for attaching files, with its words as " +
      "element: a button is clicked and the file choice it opens gets the files; an area for dropping files gets them " +
      "dropped on it. Without a ref, they go to the file choice the page asks for, as a result said. Waits while the " +
      "page uploads them. Returns a new snapshot.",
    parameters: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" }, description: "The names of the files, as this conversation lists them" },
        ref: {
          type: "string",
          description: "The ref of the button, field or drop area for files. Leave it out when the page asks for a file already",
        },
        element: elementParameter("The button, field or area"),
      },
      required: ["files"],
    },
    server: "browser",
    needs: ["tools"],
    timeoutMs: BROWSER_TIMEOUT_MS,
    // The files leave the sandbox for a website
    effects: { ...BROWSING, sendsFiles: true },
    label(args, state) {
      const names = uploadNames(args).map(baseName).join(", ");
      const what = names ? shorten(names, 60) : "files";
      if (state === "running") return `Attaching ${what} in the browser`;
      return state === "done" ? `Attached ${what} in the browser` : `Could not attach ${what} in the browser`;
    },
    run: upload,
  },
];
