// web_fetch: downloads a file from a URL into the chat's sandbox, such as a
// dataset, a report or a picture, so code can work on it or the model can
// show it. The download runs in the browser container, whose traffic goes
// through the egress proxy (see tools/browser-nd/src/fetch.py): directly, or
// through the chat's browser session when the site needs its cookies or a
// real Chrome (see tools/browser-nd/src/tools.py). Not in the app, which
// could reach the LAN, nor in the code container, which has no network.
//
// Storing what came back (storeDownload) is shared with the browsing tools,
// for the files a click downloads: a file that is not what its name says,
// such as a web page saved as photo.jpg, is not stored. The file is checked
// as a file from the internet (checkFile): a virus discards it, an injection
// withholds it and pauses the reply (it is stored once the user marks it
// fine), and one that could not be checked is not stored. Only the start of its text the model gets here is scanned for
// injections; the rest is scanned when the model reads it.

import { baseName, cleanFilePath, extensionOf, fileKind, formatSize, mimeTypeOf, typeLabel } from "@/lib/files";
import { markdownRef } from "@/lib/inlineImages";
import { sniffType } from "@/server/files/sniff";
import { currentFiles, fileData, findFile } from "@/server/files/store";
import { checkFile, flaggedResult, markedFine } from "@/server/security/engine";
import { hostOf } from "@/server/security/urls";
import { checkUrl } from "@/server/tools/args";
import { getToolServer } from "@/server/tools/config";
import type { Args, ToolCallContext, ToolResult } from "@/server/tools/definitions";
import { callMcpTool, type ToolFile } from "@/server/tools/mcp";
import { roomError } from "./room";

export const FETCH_TIMEOUT_MS = 90_000;

const failure = (text: string): ToolResult => ({ text: `Error: ${text}`, images: [], files: [], error: true });

/** An error the browser server returned, without the prefix the MCP SDK adds. */
export const serverError = (text: string) => text.replace(/^error( executing tool [\w-]+)?:\s*/i, "").trim();

/**
 * The name to store a download under, or why it is not stored. A name that
 * promises an image or a PDF must hold one: one of another of these types gets
 * the right extension, anything else is refused. A web page is only stored
 * under an HTML name. A name without an extension gets one for an image or a
 * PDF. `type` is the type the server gave.
 */
export function fitName(name: string, data: Buffer, type: string): { name: string } | { error: string } {
  const real = sniffType(data);
  const hasExtension = baseName(name).includes(".");
  const ext = hasExtension ? extensionOf(name).replace(/^jpeg$/, "jpg") : "";
  const promised = ext === "pdf" || fileKind(name) === "image";
  const notIt = (what: string) =>
    `the URL gave ${what}, not the ${typeLabel(name)} file itself, so nothing was kept. Use the URL of the file itself, ` +
    "such as the link to it on the page, which often ends in its extension.";
  if (real === "html" && ext !== "html" && ext !== "htm") return { error: notIt("a web page") };
  if (real && real !== "html" && real !== ext && (promised || !hasExtension)) {
    return { name: `${hasExtension ? name.slice(0, name.lastIndexOf(".")) : name}.${real}` };
  }
  if (promised && real !== ext) return { error: notIt(type ? `a file of type ${type}` : "another kind of file") };
  return { name };
}

/** A file the browser server returned: its bytes, the name and type the server gave, and the URL it came from. */
export type Fetched = { data: Buffer; name: string; type: string; url: string };

/**
 * What storing a fetched file gave: the file for the step and what to tell
 * the model (`stored`); the sandbox had it already (`same`); why it was not
 * kept (`refused`); or the result the model gets instead, when the checks
 * flagged it (`flagged`). For an injection, `withheld` makes that result:
 * `allow` gives the tool's own one once the user marks the file fine.
 */
export type Stored =
  | StoredFile
  | { outcome: "same"; text: string }
  | { outcome: "refused"; text: string }
  | { outcome: "flagged"; flag: "virus" | "unchecked"; result: ToolResult }
  | { outcome: "flagged"; flag: "injection"; withheld(allow: (stored: StoredFile) => Promise<ToolResult>): ToolResult };

type StoredFile = { outcome: "stored"; file: ToolFile; summary: string; text: string };

/**
 * Stores a fetched file in the chat's sandbox under `wantedName` or its own
 * name, after fitting the name to what the bytes are and checking it as a
 * file from the internet. `tool` names the tool for the audit log.
 */
export async function storeDownload(
  fetched: Fetched,
  ctx: ToolCallContext,
  { wantedName = null, tool }: { wantedName?: string | null; tool: string }
): Promise<Stored> {
  const security = ctx.security;
  if (!security) return { outcome: "refused", text: "the download could not be checked, so it was not kept." };
  const { data } = fetched;
  const host = hostOf(fetched.url) ?? "the internet";
  if (!data.length) return { outcome: "refused", text: "the file is empty." };
  const fitted = fitName(wantedName ?? cleanFilePath(fetched.name) ?? "download", data, fetched.type);
  if ("error" in fitted) return { outcome: "refused", text: fitted.error };
  const { name } = fitted;

  const files = await currentFiles(ctx.conversationId);
  const same = findFile(files, name);
  if (same && same.name.toLowerCase() === name.toLowerCase() && same.size === data.length && (await fileData(same.id)).equals(data)) {
    return { outcome: "same", text: `${fetched.url} has not changed since it was downloaded to ${same.name}: the sandbox has it already.` };
  }
  const full = roomError(files, [{ name, size: data.length }]);
  if (full) return { outcome: "refused", text: full };

  // The start of its text that the model gets here
  const room = Math.max(500, ctx.textBudget - 400);
  // Checked as a file from the internet: a virus, then that start for prompt injections
  const check = await checkFile({ data, name, source: "internet", audit: security.audit, signal: ctx.signal, tool, host: hostOf(fetched.url), preview: room });
  if (check.outcome === "virus") return { outcome: "flagged", flag: "virus", result: flaggedResult("virus", host) };
  if (check.outcome === "unchecked") return { outcome: "flagged", flag: "unchecked", result: flaggedResult("unchecked", host) };

  const summary = `Downloaded ${fetched.url} to ${name} in the sandbox (${formatSize(data.length)}, ${typeLabel(name)}).`;
  const lines = [summary];
  if (check.text?.trim()) {
    const start = check.text.slice(0, room);
    lines.push(
      start.length < check.text.length
        ? `The start of its text (${start.length} of ${check.text.length} characters):\n${start}`
        : `Its text:\n${start}`
    );
  } else if (fileKind(name) === "image") {
    lines.push(ctx.vision ? "It is an image: look at it with view_image." : "It is an image.");
    lines.push(`Show it in your reply with ![caption](${markdownRef(name)}).`);
  } else {
    lines.push(check.info?.error ? `Its text could not be read: ${check.info.error}` : "It has no text.");
  }
  const file: ToolFile = { name, mimeType: mimeTypeOf(name), data: data.toString("base64"), origin: "internet", text: check.text, info: check.info };
  const stored: StoredFile = { outcome: "stored", file, summary, text: lines.join("\n\n") };
  if (check.outcome !== "injection") return stored;

  security.context.tainted = true;
  const { score, chunk } = check;
  // The start the user marks fine is not asked about again when the model reads the file
  file.scans = markedFine(check.text.slice(0, room), score);
  return {
    outcome: "flagged",
    flag: "injection",
    withheld: (allow) => flaggedResult("injection", host, { score, chunk, allow: () => allow(stored) }),
  };
}

/**
 * Downloads `args.url` into the sandbox, as `args.name` or the file's own
 * name. The browser server adds the chat's session when the site needs it,
 * and never claims one for a download. Throws only when the chat is stopped.
 */
export async function webFetch(args: Args, ctx: ToolCallContext): Promise<ToolResult> {
  const checked = checkUrl(args.url);
  if ("error" in checked) return failure(checked.error);
  if (!ctx.security) return failure("the download could not be checked, so it was not kept.");
  let wantedName: string | null = null;
  if (typeof args.name === "string" && args.name.trim()) {
    wantedName = cleanFilePath(args.name);
    if (!wantedName) return failure("name must be a file name in the sandbox, such as data.csv or input/data.csv.");
  }

  let out;
  try {
    out = await callMcpTool(
      getToolServer("browser"),
      "browser_fetch",
      { url: checked.url, user: ctx.userId, session: ctx.subagentRunId ?? ctx.conversationId },
      { signal: ctx.signal, timeoutMs: FETCH_TIMEOUT_MS }
    );
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    console.error(`web_fetch failed: ${(err as Error)?.message || err}`);
    return failure("the download did not answer. It may be down; try again later.");
  }
  if (out.isError) return failure(serverError(out.text) || "the file could not be downloaded.");
  const [file] = out.files;
  if (!file) return failure("the download returned no file.");
  const about = JSON.parse(out.text) as { url?: string; type?: string; name?: string; via?: string };
  const stored = await storeDownload(
    { data: Buffer.from(file.data, "base64"), name: about.name ?? file.name, type: about.type ?? "", url: about.url ?? checked.url },
    ctx,
    { wantedName, tool: "web_fetch" }
  );
  if (stored.outcome === "refused") return failure(stored.text);
  if (stored.outcome === "same") return { text: stored.text, images: [], files: [], error: false, scanned: true };
  const via = about.via === "session" ? "\n\n(Downloaded through this chat's browser session, with its cookies.)" : "";
  const kept = ({ text, file }: StoredFile): ToolResult => ({ text: text + via, images: [], files: [file], error: false, scanned: true });
  if (stored.outcome === "stored") return kept(stored);
  return stored.flag === "injection" ? stored.withheld(async (it) => kept(it)) : stored.result;
}
