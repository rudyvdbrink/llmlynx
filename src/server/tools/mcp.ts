// Calls tools on the MCP servers over Streamable HTTP.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolServer } from "./config";

export type ToolImage = { mimeType: string; data: string }; // data: base64

/**
 * A file a tool made, such as a document the model asked for, to store in the
 * chat's sandbox under `name` (its path there). `origin` says it came from
 * code or the internet (see FileOrigin in server/files/store.ts); `text` and
 * `info` are what converting it gave, when that was done already.
 * `restoredFrom` is the older version an undo copied it from.
 */
export type ToolFile = {
  name: string;
  mimeType: string;
  data: string; // base64
  origin?: "code" | "internet";
  text?: string | null;
  info?: object | null;
  restoredFrom?: string;
  scans?: Record<string, { flagged: boolean; score: number }>; // what is remembered of its scans (see checkFileRead)
};

/** What a tool returned: its text, any images and files, and whether it reported an error. */
export type ToolOutput = { text: string; images: ToolImage[]; files: ToolFile[]; isError: boolean };

type ContentItem = {
  type?: string;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
  resource?: { uri?: unknown; mimeType?: unknown; blob?: unknown };
};

/**
 * A file sent as an embedded resource, named by the path in its URI
 * ("file:///report.docx", "file:///out/plot.png"). Callers check the path.
 */
function toFile(item: ContentItem): ToolFile | null {
  const { uri, mimeType, blob } = item.resource ?? {};
  if (item.type !== "resource" || typeof uri !== "string" || typeof mimeType !== "string" || typeof blob !== "string") return null;
  let name: string;
  try {
    name = decodeURIComponent(uri.replace(/^file:\/\/\//, ""));
  } catch {
    return null;
  }
  return name ? { name, mimeType, data: blob } : null;
}

/**
 * Sends a file to `path` on `server` (beside its /mcp), as the body of a PUT
 * with `query`, without a size limit, and returns its JSON answer. For a file
 * a tool then works with by the id the server answers, such as one the
 * browser gives a page (browser_upload). Throws with the server's error.
 */
export async function putToolFile(
  server: ToolServer,
  path: string,
  query: Record<string, string>,
  data: Uint8Array,
  { signal }: { signal: AbortSignal }
): Promise<Record<string, unknown>> {
  const url = new URL(path, server.url);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", ...(server.token ? { Authorization: `Bearer ${server.token}` } : {}) },
    // A file's bytes from the database: never a shared buffer
    body: data as Uint8Array<ArrayBuffer>,
    signal,
  });
  const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof answer.error === "string" ? answer.error : `status ${res.status}`);
  return answer;
}

/**
 * Calls the tool `name` on `server`. Each call has a connection of its own:
 * the servers are stateless and on the same machine, so this costs little.
 * Throws when the server cannot be reached or does not answer within `timeoutMs`.
 */
export async function callMcpTool(
  server: ToolServer,
  name: string,
  args: Record<string, unknown>,
  { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number }
): Promise<ToolOutput> {
  const client = new Client({ name: "llmlynx", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.token ? { Authorization: `Bearer ${server.token}` } : {} },
  });
  try {
    await client.connect(transport, { signal, timeout: timeoutMs });
    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: timeoutMs });
    const content: ContentItem[] = Array.isArray(result.content) ? result.content : [];
    return {
      text: content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("\n\n"),
      images: content
        .filter((c) => c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string")
        .map((c) => ({ mimeType: c.mimeType as string, data: c.data as string })),
      files: content.map(toFile).filter((f): f is ToolFile => f !== null),
      isError: result.isError === true,
    };
  } finally {
    await client.close().catch(() => {});
  }
}
