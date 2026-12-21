import { CUSTOM_SUBAGENT } from "@/lib/agentTools";
import type { ProviderId } from "@/lib/providers";
import { toSelection } from "@/lib/selection";
import type { SecuritySession } from "@/server/security/engine";
import { endChatSession } from "@/server/tools/browserSessions";
import { textBudget, type Args, type ToolResult } from "@/server/tools/definitions";
import { hasFileTools } from "@/server/tools/policy";
import type { ViewMessage } from "../context/view";
import type { JobCosts } from "../persistence/cost";
import { createAssistantReply, type AssistantReply } from "../persistence/reply";
import { streamOllamaChat } from "../providers/ollama";
import { streamOpenAIChat } from "../providers/openai";
import type { StreamRequest } from "../providers/stream";
import { streamOutput } from "../runtime/jobs";
import { chatSetup, redactView, resolveTarget, type ChatSetup } from "../runtime/target";

type Send = (event: object) => void;

export type AgentScope = {
  costs: JobCosts;
  usedBrowser: boolean;
  delegate(runId: string, args: Args, signal: AbortSignal, send: Send): Promise<ToolResult>;
  // A sequential provider must be available to a nested call while its caller waits.
  release(): void;
  acquire(): Promise<void>;
  drain(): Promise<void>;
  checkWrites(result: ToolResult): ToolResult;
  saved(result: ToolResult): void;
};

const failure = (text: string): ToolResult => ({ error: true, text: `Error: ${text}`, files: [], images: [] });

export function parallelSubagents(provider: ProviderId): boolean {
  const setting = process.env[`${provider.toUpperCase()}_PARALLEL_SUBAGENTS`]?.trim().toLowerCase();
  if (setting === "false" || setting === "0") return false;
  if (setting === "true" || setting === "1") return true;
  return provider !== "ollama";
}

const paths = (result: ToolResult) => [...result.files.map((file) => file.name), ...(result.deletions ?? [])];

/** A run may change its own writes or a sibling's version it has since read. */
export function watchWrites(versions: Map<string, number>) {
  const seen = new Map(versions);
  return {
    checkWrites(result: ToolResult) {
      const conflicts = paths(result).filter((path) => {
        const key = path.toLowerCase();
        return (versions.get(key) ?? 0) !== (seen.get(key) ?? 0);
      });
      if (!conflicts.length) return result;
      const text = `stale_version: another agent changed ${conflicts.join(", ")}. Nothing was saved. Read the current file before editing or choose another path.`;
      return { ...failure(text), note: "files changed meanwhile", security: result.security };
    },
    saved(result: ToolResult) {
      if (result.read && !result.error) {
        const key = result.read.name.toLowerCase();
        seen.set(key, versions.get(key) ?? 0);
      }
      for (const path of paths(result)) {
        const key = path.toLowerCase();
        const version = (versions.get(key) ?? 0) + 1;
        versions.set(key, version);
        seen.set(key, version);
      }
    },
  };
}

/** A single job, audit log and sandbox. Each model gets its own view, provider and step writer. */
export async function streamChat(
  userId: string, conversationId: string, root: ChatSetup, reply: AssistantReply, view: ViewMessage[],
  security: SecuritySession | null, afterTools: StreamRequest["afterTools"]
) {
  const lanes = new Map<ProviderId, Promise<void>>();
  const versions = new Map<string, number>();
  const costs: JobCosts = { total: root.subagents.size ? await reply.readCost() : null, estimates: new Map() };

  // Reserve before looking up the saved agent. A custom copy has no lookup and could otherwise jump the queue.
  function slotFor(provider?: ProviderId) {
    let unlock: (() => void) | undefined;
    return {
      async acquire() {
        if (!provider || parallelSubagents(provider)) return;
        const before = lanes.get(provider);
        lanes.set(provider, new Promise<void>((resolve) => { unlock = resolve; }));
        await before;
      },
      release() {
        unlock?.();
        unlock = undefined;
      },
    };
  }

  function start(setup: ChatSetup, writer: AssistantReply, messages: ViewMessage[], scope?: AgentScope, runId?: string, onAnswer?: (text: string) => void) {
    const { target: { kind, model, agent }, tools, maxToolCalls, vision, secrets, skills } = setup;
    const request: StreamRequest = {
      model, tools, maxToolCalls, forAgent: !!agent, view: messages, scope, onAnswer,
      afterTools: runId ? undefined : afterTools,
      toolContext: { userId, conversationId, vision, security, secrets, skills, textBudget: textBudget(setup.contextTokens), subagentRunId: runId },
      context: { conversationId, tools, security, window: setup.window, subagentRunId: runId },
    };
    return kind === "ollama"
      ? streamOllamaChat({ ...request, baseUrl: setup.baseUrl, options: setup.ollamaParams, think: setup.effort?.value }, writer)
      : streamOpenAIChat({ ...request, provider: kind, params: setup.apiParams, useResponses: setup.useResponses }, setup.apiConfig!, writer);
  }

  type Limit = { left: number };
  function scopeFor(parent: ChatSetup, ancestors: Limit[], slot = slotFor(), writes = watchWrites(versions)): AgentScope {
    const limits = [...ancestors, { left: parent.target.agent!.maxSubagents }];
    const pending = new Set<Promise<ToolResult>>();

    async function run(runId: string, args: Args, signal: AbortSignal, send: Send): Promise<ToolResult> {
      const choice = typeof args.agent === "string" && parent.subagents.get(args.agent);
      if (!choice) return failure("Choose an enabled subagent from the agent list.");
      if (typeof args.query !== "string" || !args.query.trim()) return failure("Give the subagent a query.");
      // Reserve before any await. The original reply's cap also bounds cycles and custom copies.
      if (limits.some((limit) => limit.left <= 0)) return failure("Subagent limit reached for this reply. Continue without delegating.");
      for (const limit of limits) limit.left--;
      const snapshot = watchWrites(versions);
      const { id, provider } = choice;
      const childSlot = slotFor(provider);
      await childSlot.acquire();
      try {
        signal.throwIfAborted();
        const target = id === CUSTOM_SUBAGENT ? parent.target : await resolveTarget(userId, null, id);
        if (!target?.agent || target.kind !== provider) return failure("This subagent changed or is no longer available.");
        const child = id === CUSTOM_SUBAGENT ? parent : await chatSetup(userId, target);
        if ("error" in child) return failure(child.error);
        signal.throwIfAborted();
        const scope = scopeFor(child, limits, childSlot, snapshot);
        const { redactor } = child.secrets;
        const messages = redactView([
          ...(child.systemPrompt !== null ? [{ role: "system" as const, content: child.systemPrompt }] : []),
          { role: "user", content: args.query },
        ], redactor);
        const writer = createAssistantReply({
          userId, conversationId, subagentRunId: runId, modelKey: root.target.modelKey,
          model: toSelection(target.kind, target.model), setup: child.stored, redactor,
          drafts: true, showsImages: hasFileTools(child.tools),
        });
        let answer = "";
        let error = "";
        const stream = start(child, writer, messages, scope, runId, (final) => { answer = final; });
        const output = streamOutput(redactor, ({ line }) => {
          if (typeof line.error === "string") error = line.error;
          if (line.cost !== undefined || line.files) send(line);
          else if (!line.context && !line.images) send({ subagent: { runId, line } });
        });
        const reader = stream.getReader();
        let stopping: Promise<void> | undefined;
        const stop = () => { stopping = reader.cancel().catch(() => {}); };
        signal.addEventListener("abort", stop, { once: true });
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            output.push(value);
          }
          output.finish();
        } finally {
          signal.removeEventListener("abort", stop);
          await stopping;
          if (scope.usedBrowser) await endChatSession(userId, runId);
        }
        signal.throwIfAborted();
        // A provider error may quote its request, which belongs only to the child.
        if (error || !answer.trim()) return { ...failure("The subagent did not answer."), diagnostic: error };
        return { text: redactor.text(answer), error: false, images: [], files: [] };
      } finally {
        childSlot.release();
      }
    }

    return {
      costs, usedBrowser: false, ...slot, ...writes,
      delegate(...args) {
        const task = run(...args);
        pending.add(task);
        return task.finally(() => pending.delete(task));
      },
      async drain() {
        await Promise.allSettled([...pending]);
      },
    };
  }

  return start(root, reply, view, root.subagents.size ? scopeFor(root, []) : undefined);
}
