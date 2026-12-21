// Runs one tool call of a chat. Failures become an error text for the model,
// so it can try something else or tell the user, rather than ending the reply.
// The chat's security checks run around the call (see server/security/engine.ts).

import { checkRateLimit } from "@/server/limits/rateLimit";
import { checkAfterCall } from "@/server/security/engine";
import { getToolServer } from "./config";
import { callMcpTool } from "./mcp";
import type { Args, ToolCallContext, ToolDefinition, ToolResult } from "./definitions";

export type { ToolResult };

// Images a model may get and the chat view may show; the browser server sends JPEG
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BASE64 = 6 * 1024 * 1024;

const failure = (text: string): ToolResult => ({ text: `Error: ${text}`, images: [], files: [], error: true });

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[Cut off after ${max} characters.]` : text;
}

const LIMITED = "too many tool calls in the last few minutes. Answer with what you have.";

/** The result without the user's secrets (see server/redact.ts): its text, and what the chat view shows of it. */
function redacted(result: ToolResult, ctx: ToolCallContext): ToolResult {
  const redactor = ctx.secrets?.redactor;
  if (!redactor?.active) return result;
  return {
    ...result,
    text: redactor.text(result.text),
    ...(result.label !== undefined ? { label: redactor.text(result.label) } : {}),
    ...(result.note !== undefined ? { note: redactor.text(result.note) } : {}),
  };
}

/** What a tool that ran itself returned, as the model may get it: without the user's secrets, and cut to size. */
function fitted(result: ToolResult, ctx: ToolCallContext): ToolResult {
  // Secrets go first, so that cutting the text short cannot leave part of one
  const clean = redacted(result, ctx);
  // Room for the notes such a tool adds to a part of its text budget
  return { ...clean, text: clip(clean.text, ctx.textBudget + 2_000) };
}

/**
 * Calls the MCP tool behind `def`, or lets a tool that does more run itself.
 * `answered` is false when the call was not made or the tool did not answer:
 * the result is then an error text llmlynx wrote itself.
 */
async function callTool(
  def: ToolDefinition,
  args: Args,
  ctx: ToolCallContext
): Promise<{ result: ToolResult; answered: boolean }> {
  const unanswered = (text: string) => ({ result: failure(text), answered: false });
  if (def.run) {
    if (!checkRateLimit("tools", ctx.userId).allowed) return unanswered(LIMITED);
    try {
      const result = await def.run(args, ctx);
      // The final answer is the entire handoff. Normal context reduction still applies before the next request.
      return { result: def.name === "call_subagent" ? redacted(result, ctx) : fitted(result, ctx), answered: true };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      console.error(`Tool ${def.name} failed: ${(err as Error)?.message || err}`);
      return unanswered(`the ${def.name} tool failed. Try again, or answer without it.`);
    }
  }

  const call = def.toMcpCall(args, ctx.textBudget);
  if ("error" in call) return unanswered(call.error);
  const server = getToolServer(def.server);
  if (!checkRateLimit("tools", ctx.userId).allowed) return unanswered(LIMITED);

  try {
    const out = await callMcpTool(server, call.name, call.arguments, { signal: ctx.signal, timeoutMs: def.timeoutMs });
    const images = out.images.filter((i) => IMAGE_TYPES.includes(i.mimeType) && i.data.length <= MAX_IMAGE_BASE64);
    // finish() gets the text as the server cut it, so it can tell where the next part starts
    let text = clip(out.text, ctx.textBudget);
    if (!out.isError && def.finish) text = def.finish(text, args, ctx.textBudget);
    text = text.trim();
    // Last: finish() counts where the next part of a page starts in the text as the server sent it
    return {
      result: redacted({ text: text || (images.length ? "" : "(The tool returned nothing.)"), images, files: [], error: out.isError }, ctx),
      answered: true,
    };
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    console.error(`Tool ${def.name} failed: ${(err as Error)?.message || err}`);
    return unanswered(`the ${def.name} tool did not answer. It may be down; try again later or answer without it.`);
  }
}

/**
 * Runs the tool `def` with the model's `args`. With `ctx.security`, what the
 * tool returns is checked before the model gets it. Throws only when the chat
 * was stopped (`signal` aborted).
 */
export async function runTool(def: ToolDefinition, args: Args, ctx: ToolCallContext): Promise<ToolResult> {
  const security = ctx.security;
  if (!security) return (await callTool(def, args, ctx)).result;

  /**
   * The checks after the call. A result the tool withheld itself, such as a
   * flagged download, is treated as any other once the user marks it fine.
   */
  const checked = (result: ToolResult): Promise<ToolResult> => {
    const { pause } = result;
    const allow = async () => {
      let allowed: ToolResult;
      try {
        allowed = fitted(await pause!.allow(), ctx);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        console.error(`Tool ${def.name} failed: ${(err as Error)?.message || err}`);
        return failure(`the ${def.name} tool failed. Try again, or answer without it.`);
      }
      return checked(allowed);
    };
    return checkAfterCall(def, args, pause ? { ...result, pause: { ...pause, allow } } : result, security, ctx.signal);
  };

  const { result, answered } = await callTool(def, args, ctx);
  // An error llmlynx wrote itself holds nothing from the tool to check
  return answered ? checked(result) : result;
}
