"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./Chat.module.css";
import column from "@/components/PageColumn.module.css";
import AppShell from "@/components/AppShell";
import { useAgentList, useProviderModels } from "@/hooks/useModelCatalog";
import { rememberChat } from "@/hooks/useLastChat";
import { useSkillList } from "@/hooks/useSkillList";
import { DEFAULT_MODELS, hasModel } from "@/lib/providers";
import { DEFAULT_MAX_TOOL_CALLS } from "@/lib/agentTools";
import { parseSelection, toSelection } from "@/lib/selection";
import { hasSandboxContent } from "@/lib/sandboxContent";
import { BUILTIN_COMMANDS, type SlashCommand } from "@/lib/skills";
import type { SessionUser } from "@/lib/types";
import { useConversations } from "./hooks/useConversations";
import { useChat, type Returned } from "./hooks/useChat";
import { useEffort } from "./hooks/useEffort";
import { useAttachAccept } from "./hooks/useAttachAccept";
import { useComposerGlide } from "./hooks/useComposerGlide";
import MessageList from "./components/MessageList";
import Composer from "./components/Composer";
import SandboxPanel from "./components/sandbox/SandboxPanel";
import { SHOW_FILE_EVENT } from "./components/FileCards";

// What the chat says when a conversation could not be opened
const OPEN_FAILED = "The chat could not be opened. Check your connection and try again.";

export default function ChatClientPage({
  user,
  initialConversationId,
  initialSelection,
}: {
  user: SessionUser;
  initialConversationId: string | null;
  // What the user chatted with last; null when they have not chatted yet
  initialSelection: string | null;
}) {
  // Selection can be "ollama:<name>", "openai:<name>", "openrouter:<name>" or "agent:<id>"
  const [picked, setSelection] = useState<string | null>(initialSelection);
  // Until there is a choice: an Ollama model that is on the user's server
  const { models: ollamaModels } = useProviderModels(picked ? null : "ollama");
  const firstModel =
    ollamaModels.length > 0 && !hasModel("ollama", ollamaModels, DEFAULT_MODELS.ollama)
      ? ollamaModels[0]
      : DEFAULT_MODELS.ollama;
  const selection = picked ?? toSelection("ollama", firstModel);
  // Only agents take files
  const chosen = parseSelection(selection);
  const accept = useAttachAccept(chosen.kind === "agent" ? chosen.value : null);
  // Whom the composer asks: the agent by its name (not known yet while the list loads), or the app's llynx
  const [agents] = useAgentList();
  const agent = chosen.kind === "agent" ? agents.find((a) => a.id === chosen.value) : undefined;
  const asked = chosen.kind === "agent" ? agent?.name : "the llynx";
  const [maxToolCalls, setMaxToolCalls] = useState<number | null>(null);
  // The slash commands the composer offers: the chat's own, then those of the user's skills
  const skills = useSkillList();
  const commands = useMemo<SlashCommand[]>(
    () => [
      ...BUILTIN_COMMANDS,
      ...(skills ?? []).flatMap((s) => (s.command ? [{ command: s.command, description: s.description || s.name }] : [])),
    ],
    [skills]
  );
  const skillCommands = useMemo(() => (skills ?? []).flatMap((s) => s.command ?? []), [skills]);
  // The key is bumped to remount the composer, which starts it anew, with the draft.
  const [composer, setComposer] = useState({ key: 0, draft: "" });

  // Conversations (list + active + CRUD)
  const {
    conversationList,
    activeConversationId,
    refreshConversations,
    ensureConversation,
    openConversation,
    renameConversation,
    deleteConversation,
    newConversation,
  } = useConversations(selection, setSelection);

  // The chat's effort (see lib/effort.ts): what the chosen model takes, and what the user set it to
  const { choices: effortChoices, value: effortValue, setValue: setEffort, load: loadEffort, reset: resetEffort } = useEffort(selection);

  // Messages the user took back (or stopped), which go back into the composer
  const [returned, setReturned] = useState<{ key: number; items: Returned[] } | null>(null);
  const onReturned = useCallback((items: Returned[]) => setReturned((r) => ({ key: (r?.key ?? 0) + 1, items })), []);

  // Chat state (messages + streaming)
  const {
    messages,
    queue,
    isStreaming,
    replyStatus,
    toolsDone,
    context,
    send,
    compact,
    undoCompact,
    cancel,
    cancelQueued,
    loadHistory,
    noteFailure,
    reset,
  } = useChat({
    conversationId: activeConversationId,
    selection,
    effort: effortChoices ? effortValue : undefined,
    maxToolCalls: chosen.kind === "agent" ? maxToolCalls ?? undefined : undefined,
    ensureConversation,
    refreshConversations,
    setLiveCost: conversationList.setLiveCost,
    onReturned,
    // Deleted on another device: the chat starts anew, and what the user typed stays
    onRemoved: () => {
      newConversation();
      reset();
      resetEffort();
      setMaxToolCalls(null);
    },
  });

  // A conversation is being opened: the chat says so in place of the messages
  const [opening, setOpening] = useState(false);
  // Which open is the latest: an earlier one that finishes after it shows nothing
  const opens = useRef(0);
  // Opens the conversation `id` in the chat, or says that it could not be opened
  const open = useCallback(
    async (id: string) => {
      const count = ++opens.current;
      setOpening(true);
      try {
        const opened = await openConversation(id);
        if (count === opens.current) {
          loadHistory(opened);
          loadEffort(opened);
          setMaxToolCalls(opened.maxToolCalls);
        }
      } catch {
        if (count === opens.current) noteFailure(OPEN_FAILED);
      } finally {
        if (count === opens.current) setOpening(false);
      }
    },
    [openConversation, loadHistory, loadEffort, noteFailure]
  );

  // Opens the conversation picked in the sidebar on another page (/chat?conversation=<id>),
  // and takes it out of the address, which does not follow the open conversation
  useEffect(() => {
    if (!initialConversationId) return;
    window.history.replaceState(null, "", "/chat");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address is the external system this follows, and the chat says at once that it is opening
    open(initialConversationId);
  }, [initialConversationId, open]);

  // The other pages link back to this conversation
  useEffect(() => rememberChat(activeConversationId), [activeConversationId]);

  // The sandbox button shows once the chat has anything in its sandbox: a file the user attached or a
  // tool made, a run, an install, a download or notes
  const hasSandbox = useMemo(() => hasSandboxContent(messages), [messages]);
  // Every chat opens with the panel collapsed
  const [sandboxOpen, setSandboxOpen] = useState(false);
  // The file a card in the chat asked to show (a version's id): the panel opens
  // on it, also in a chat that has no runs, installs or downloads
  const [shownFile, setShownFile] = useState<{ id: string } | null>(null);
  const [panelChat, setPanelChat] = useState(activeConversationId);
  if (panelChat !== activeConversationId) {
    setPanelChat(activeConversationId);
    setSandboxOpen(false);
    setShownFile(null);
  }
  const sandboxAvailable = hasSandbox || !!shownFile;

  useEffect(() => {
    if (!activeConversationId) return;
    function onShowFile(event: Event) {
      event.preventDefault();
      setShownFile({ id: (event as CustomEvent<string>).detail });
      setSandboxOpen(true);
    }
    window.addEventListener(SHOW_FILE_EVENT, onShowFile);
    return () => window.removeEventListener(SHOW_FILE_EVENT, onShowFile);
  }, [activeConversationId]);

  const dockRef = useRef<HTMLDivElement | null>(null);
  useComposerGlide(dockRef);

  function clearChat(draft = "") {
    reset();
    resetEffort();
    setMaxToolCalls(null);
    setComposer(({ key }) => ({ key: key + 1, draft }));
  }

  // Handlers bridging conversations <> chat. A reply that runs goes on on the server meanwhile
  async function handleOpenConversation(id: string) {
    await open(id);
  }

  /** The user's last compaction is taken back: the chat shows the conversation as it is stored then. */
  async function handleUndoCompact() {
    if (isStreaming || !activeConversationId) return;
    if (await undoCompact(activeConversationId)) await open(activeConversationId);
  }

  /** Starts a new chat, with `draft` in the composer. */
  function startNew(draft = "") {
    newConversation();
    clearChat(draft);
  }

  async function handleDeleteConversation(id: string) {
    if (await deleteConversation(id)) clearChat();
  }

  return (
    <AppShell
      right={sandboxAvailable ? { open: sandboxOpen, onOpenChange: setSandboxOpen } : undefined}
      sidebar={{
        user,
        model: selection,
        onChangeModel: setSelection,
        modelDisabled: isStreaming,
        conversationList,
        activeConversationId,
        onNewConversation: () => startNew(),
        onOpenConversation: handleOpenConversation,
        onRenameConversation: renameConversation,
        onDeleteConversation: handleDeleteConversation,
      }}
    >
      {/* Inside the page, so it stays centered on the space beside the sidebar */}
      <div className={styles.fixedCenterLogo} aria-hidden="true" />
      <SandboxPanel
        conversationId={activeConversationId}
        available={sandboxAvailable}
        open={sandboxOpen}
        onOpenChange={setSandboxOpen}
        tick={toolsDone}
        reveal={shownFile}
      />
      <div className={`${column.pageColumn} ${styles.chatArea}`}>
        <MessageList
          messages={messages}
          queue={queue}
          skillCommands={skillCommands}
          onCancelQueued={cancelQueued}
          isStreaming={isStreaming}
          replyStatus={replyStatus}
          opening={opening}
          onUndoCompact={handleUndoCompact}
        />
        <div ref={dockRef} className={styles.composerDock}>
          <Composer
            key={composer.key}
            draft={composer.draft}
            isStreaming={isStreaming}
            agentId={chosen.kind === "agent" ? chosen.value : null}
            asked={asked}
            accept={accept}
            context={context}
            effort={{ choices: effortChoices, value: effortValue, onChange: setEffort }}
            toolLimit={{ value: agent ? maxToolCalls ?? agent.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS : null, onChange: setMaxToolCalls }}
            canCompact={!!activeConversationId && !opening && !isStreaming && messages.some((message) => message.role === "user")}
            returned={returned}
            onSend={send}
            commands={commands}
            onCompact={compact}
            onClear={startNew}
            onCancel={cancel}
          />
        </div>
      </div>
    </AppShell>
  );
}
