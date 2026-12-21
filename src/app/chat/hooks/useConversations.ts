"use client";

import { useCallback, useState } from "react";
import { useConversationList } from "@/hooks/useConversationList";
import { toKeptEffort, type KeptEffort } from "@/lib/effort";
import { normalizeSelection } from "@/lib/selection";
import type { ContextFill, ConversationWithMessages, DisplayMessage, JobInfo, QueueItem } from "@/lib/types";

/**
 * A conversation as the chat view opens it: its messages, how full the
 * model's context window was after its last reply, the effort the user set
 * for it (see lib/effort.ts), the job that runs for it (the messages end with
 * the step before it), and the messages that wait for it.
 */
export type OpenedConversation = {
  id: string;
  model: string | null;
  messages: DisplayMessage[];
  context: ContextFill | null;
  effort: KeptEffort | null;
  maxToolCalls: number | null;
  job: JobInfo | null;
  queue: QueueItem[];
};

/** Reads the conversation `id` as the chat view shows it. */
export async function readConversation(id: string): Promise<OpenedConversation> {
  const res = await fetch(`/api/conversations/${id}`, { cache: "no-store" });
  if (!res.ok) throw new Error("Failed to open conversation");
  const { conversation } = (await res.json()) as { conversation: ConversationWithMessages };
  return {
    id: conversation.id,
    model: conversation.model,
    messages: conversation.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.commands ? { commands: m.commands } : {}),
      trace: m.trace,
      files: m.files,
      ...(m.imageFiles ? { imageFiles: m.imageFiles } : {}),
      ...(m.checkpoint ? { checkpoint: m.checkpoint } : {}),
    })),
    context: conversation.context ?? null,
    effort: toKeptEffort(conversation.effort),
    maxToolCalls: conversation.maxToolCalls ?? null,
    job: conversation.job ?? null,
    queue: conversation.queue ?? [],
  };
}

/** Conversation list plus the active conversation and its CRUD actions. */
export function useConversations(selection: string, setSelection: (val: string) => void) {
  const conversationList = useConversationList();
  const refreshConversations = conversationList.refresh;
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);

  /** Returns the active conversation id, creating a conversation first if there is none. */
  const ensureConversation = useCallback(async (): Promise<string> => {
    if (activeConversationId) return activeConversationId;
    const res = await fetch("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: selection }),
    });
    if (!res.ok) throw new Error("Failed to create conversation");
    const data = await res.json();
    const id = data.conversation.id as string;
    setActiveConversationId(id);
    refreshConversations();
    return id;
  }, [activeConversationId, selection, refreshConversations]);

  /** Makes `id` the active conversation and returns what the chat view shows of it. */
  const openConversation = useCallback(
    async (id: string): Promise<OpenedConversation> => {
      const opened = await readConversation(id);
      setActiveConversationId(opened.id);
      setSelection(normalizeSelection(opened.model));
      return opened;
    },
    [setSelection]
  );

  const renameConversation = useCallback(
    async (id: string, newTitle: string) => {
      await fetch(`/api/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle }),
      }).catch(() => {});
      refreshConversations();
    },
    [refreshConversations]
  );

  /** Deletes a conversation. Returns true if it was the active one. */
  const deleteConversation = useCallback(
    async (id: string): Promise<boolean> => {
      await fetch(`/api/conversations/${id}`, { method: "DELETE" }).catch(() => {});
      const wasActive = id === activeConversationId;
      if (wasActive) setActiveConversationId(null);
      refreshConversations();
      return wasActive;
    },
    [activeConversationId, refreshConversations]
  );

  const newConversation = useCallback(() => {
    setActiveConversationId(null);
  }, []);

  return {
    conversationList,
    activeConversationId,
    refreshConversations,
    ensureConversation,
    openConversation,
    renameConversation,
    deleteConversation,
    newConversation,
  };
}
