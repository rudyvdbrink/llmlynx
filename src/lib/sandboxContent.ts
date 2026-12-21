// Whether a chat has anything in its sandbox, from the messages the chat view
// has: decides whether the sandbox button shows.

import { SANDBOX_TOOL_NAMES } from "./agentTools";
import type { DisplayMessage } from "./types";

/**
 * True when the chat's sandbox holds something: a file the user attached or a
 * tool made, a run of code, an install, a download, or the model's notes.
 * Decided from the chat's messages, so it also holds while a reply streams.
 */
export function hasSandboxContent(messages: Pick<DisplayMessage, "trace" | "files">[]): boolean {
  return messages.some(
    (m) => !!m.files?.length || m.trace?.some((item) =>
      item.kind === "user" ? !!item.message.files?.length : item.kind === "tool" &&
        ((SANDBOX_TOOL_NAMES as string[]).includes(item.step.name) || (!!item.step.subagent && hasSandboxContent([item.step.subagent])))
    )
  );
}
