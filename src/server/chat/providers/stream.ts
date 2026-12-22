import { DEFAULT_MAX_TOOL_CALLS } from "@/lib/agentTools";
import { toolStepId } from "@/lib/trace";
import type { ToolDefinition } from "@/server/tools/definitions";
import { openContext, type ContextConfig } from "../context/context";
import type { AssistantReply } from "../persistence/reply";
import { runToolLoop, type ChatToolContext, type ModelTurn } from "../execution/toolLoop";
import type { ViewMessage } from "../context/view";
import type { AgentScope } from "../execution/subagents";

export type StreamRequest = {
  model: string;
  view: ViewMessage[];
  context?: ContextConfig | null;
  tools?: ToolDefinition[];
  maxToolCalls?: number;
  toolContext?: ChatToolContext;
  scope?: AgentScope;
  onAnswer?: (text: string) => void;
  forAgent?: boolean;
  afterTools?: (output: Pick<Output, "signal" | "send">) => Promise<ViewMessage[]>;
};

type Output = {
  signal: AbortSignal;
  send: (event: object) => void;
  write: (raw: string) => void;
};

type Provider = {
  window?: number;
  ask: (messages: ViewMessage[]) => Promise<string>;
  nextTurn: (view: ViewMessage[], mayCallTools: boolean) => Promise<ModelTurn>;
  plainTurn: (view: ViewMessage[]) => Promise<ModelTurn>;
};

/** One job owns cancellation and persistence, regardless of which API streams its tokens. */
export function streamReply(
  request: StreamRequest,
  reply: AssistantReply,
  prepare: (output: Output) => Promise<Provider>,
  errorMessage: (error: unknown, hint: string) => string
): ReadableStream<Uint8Array> {
  const { view, context: config, tools = [], maxToolCalls = DEFAULT_MAX_TOOL_CALLS, toolContext, afterTools } = request;
  const abort = new AbortController();
  const { signal } = abort;
  const encoder = new TextEncoder();
  // A stop can race the last token. Both callers wait for the same final write.
  let saving: Promise<void> | undefined;
  const persist = () => (saving ??= reply.persist());

  return new ReadableStream({
    async start(controller) {
      const write = (raw: string) => {
        if (!signal.aborted) controller.enqueue(encoder.encode(raw + "\n"));
      };
      const send = (event: object) => write(JSON.stringify(event));
      try {
        const provider = await prepare({ signal, send, write });
        if (signal.aborted) return;
        const window = config?.window ?? provider.window;
        await runToolLoop({
          tools, maxToolCalls, toolContext, reply, signal, view,
          scope: request.scope,
          sendEvent: send,
          onAnswer: request.onAnswer,
          afterTools: afterTools && (() => afterTools({ signal, send })),
          isCancelled: () => signal.aborted,
          sendTool: (tool) => send({ tool: { ...tool, id: toolStepId(tool.id, toolContext?.subagentRunId) } }),
          sendFiles: (files) => send({ files }),
          sendImages: (images) => send({ images }),
          sendPause: (pause) => send({ pause: { ...pause, tool: toolStepId(pause.tool, toolContext?.subagentRunId) } }),
          sendError: (error) => send({ error }),
          context: config && window ? openContext({ config, window, reply, signal, ask: provider.ask, send }) : null,
          nextTurn: provider.nextTurn,
          plainTurn: provider.plainTurn,
        });
      } catch (error) {
        if (!signal.aborted) {
          const hint = request.forAgent ? "Pick another base model for this agent on the agents page." : "Pick another model.";
          send({ error: errorMessage(error, hint) });
        }
      } finally {
        await persist();
        if (!signal.aborted) controller.close();
      }
    },
    cancel() {
      abort.abort();
      return Promise.all([persist(), request.scope?.drain?.()]).then(() => {});
    },
  });
}
