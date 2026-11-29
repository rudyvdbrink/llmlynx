// Ends a chat's browser session on the browser server (tools/browser-nd)
// when the chat is deleted, and all of a user's sessions when the user is,
// so their cookies and files go at once. Best effort: the server ends a
// session itself an hour after its last call.

import { getToolServer } from "./config";
import { callMcpTool } from "./mcp";

const TIMEOUT_MS = 10_000;

async function end(tool: string, args: Record<string, unknown>): Promise<void> {
  try {
    await callMcpTool(getToolServer("browser"), tool, args, { signal: AbortSignal.timeout(TIMEOUT_MS), timeoutMs: TIMEOUT_MS });
  } catch (err) {
    console.error(`${tool} failed: ${(err as Error)?.message || err}`);
  }
}

/** Ends the browser session of the conversation, if it has one. */
export const endChatSession = (userId: string, conversationId: string) => end("session_end", { user: userId, session: conversationId });

/** Ends every browser session of the user. */
export const endUserSessions = (userId: string) => end("user_end", { user: userId });
