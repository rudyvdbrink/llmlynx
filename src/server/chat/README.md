# How a chat message travels through LLMLYNX

The server owns each reply. A browser can close or reconnect while the reply continues. Three identifiers keep the two sides in sync.

| Identifier | What it tracks |
| --- | --- |
| Request ID | One send, including retries after a lost response |
| Job ID | One running reply or compaction |
| Sequence number | The last line the browser received from that job |

## From draft to reply

1. [Composer](../../app/chat/components/Composer.tsx) handles the draft. Separate hooks handle attachments, slash commands and layout. Upload checks can finish after the composer closes, so the attachment hook owns cancellation and draft cleanup.
2. [useOutbox](../../app/chat/hooks/useOutbox.ts) posts to `/api/chat` and retries offline sends. [runtime/send.ts](./runtime/send.ts) checks for duplicates, starts a job or queues the message. The server queue survives a page reload. Offline sends live in the current tab.
3. [runtime/target.ts](./runtime/target.ts) resolves the model, settings and tools. [context/view.ts](./context/view.ts) prepares the messages the model sees. The other context modules manage the token budget, memory and checkpoints.
4. [providers/stream.ts](./providers/stream.ts) handles cancellation and final storage across providers. Each provider translates its own wire format. [execution/toolLoop.ts](./execution/toolLoop.ts) finishes the entire batch of tool calls before taking queued messages for the same agent in order. These become user steps in the running job, before the next model request. A change of agent or a reply without further tool calls leaves the queue for the next job.
5. [persistence/reply.ts](./persistence/reply.ts) collects a reply. The step writer stores messages and attachments together. Tool results have their own storage logic in [toolResults.ts](./persistence/toolResults.ts).
6. [useLiveConnection](../../app/chat/hooks/useLiveConnection.ts) follows `/api/live`. [useChat](../../app/chat/hooks/useChat.ts) matches events to jobs and updates the message reducer. On reload, [presentation/display.ts](./presentation/display.ts) rebuilds the visible messages from stored steps. An interjection appears in the reply timeline as a user bubble that stays visible when the chain folds.

## Delegated work

[execution/subagents.ts](./execution/subagents.ts) runs each `call_subagent` inside the same job. A child shares the reply's call budget, security session and costs. Its own model view starts with its instructions and the query. The parent's tool result contains the final answer. Child steps carry `subagentRunId` for timeline reconstruction and stay out of parent history, checkpoints and tool recall.

## Where to make changes

- **Tools** — [agentTools.ts](../../lib/agentTools.ts) supplies shared labels and icons. [definitions.ts](../tools/definitions.ts) combines tool specifications. [policy.ts](../tools/policy.ts) controls availability and [guidance.ts](../tools/guidance.ts) supplies model instructions.
- **Sandbox files** — [store.ts](../files/store.ts) provides `currentFiles` for metadata, `conversationFiles` for current converted text, `sandboxHistory` for the panel and `sandboxInputs` for ordered file bytes.
- **Tests** — Run `npm test -- src/app/chat src/server/chat` for the chat flow or `npm test` for the full default suite. Vitest uses a temporary SQLite database. The sandbox and ClamAV live checks are opt-in. The [CI workflow](../../../.github/workflows/ci.yml) also runs the Python suites in their Linux images.
