"use client";

import { useCallback, useEffect, useState } from "react";
import { carriedEffort, type EffortChoices, type EffortValue, type KeptEffort } from "@/lib/effort";
import type { OpenedConversation } from "./useConversations";

// The chat's effort (see lib/effort.ts): what the model the user chats with
// takes, asked of the server per selection (GET /api/chat/effort), and what
// the user set it to. What the user sets is kept for them (PUT
// /api/chat/effort): a new chat, or a conversation that has none of its own,
// starts from it. A value only goes with models that take the same values as
// the one it was picked for; any other starts from its default. The value goes
// with each message (see useChat.ts), and comes back with the conversation
// when it is opened.

type Known = { selection: string; choices: EffortChoices | null; value: EffortValue | null };

async function fetchChoices(selection: string): Promise<Omit<Known, "selection">> {
  const res = await fetch(`/api/chat/effort?selection=${encodeURIComponent(selection)}`, { cache: "no-store" });
  if (!res.ok) return { choices: null, value: null };
  const data = (await res.json().catch(() => null)) as { effort?: EffortChoices | null; value?: EffortValue | null } | null;
  return { choices: data?.effort ?? null, value: data?.value ?? null };
}

function keepEffort(effort: KeptEffort | null): void {
  fetch("/api/chat/effort", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ effort }) }).catch(() => {});
}

export function useEffort(selection: string) {
  // What the selection's model takes, and what a chat with it starts from; null while that is not known
  const [known, setKnown] = useState<Known | null>(null);
  // What the user set in this chat, or the opened conversation has
  const [set, setSet] = useState<KeptEffort | null>(null);
  // What the user set last, in this page: what a new chat starts from (the server knows it too, but
  // what it said of a selection may be from before the user set this)
  const [preferred, setPreferred] = useState<KeptEffort | null>(null);

  useEffect(() => {
    let active = true;
    fetchChoices(selection)
      .catch(() => ({ choices: null, value: null }))
      .then(({ choices, value }) => {
        if (active) setKnown({ selection, choices, value });
      });
    return () => {
      active = false;
    };
  }, [selection]);

  const current = known?.selection === selection ? known : null;
  const choices = current?.choices ?? null;
  const starting = preferred ? carriedEffort(choices, preferred) : (current?.value ?? null);
  const value = carriedEffort(choices, set) ?? starting;
  const setValue = useCallback(
    (next: EffortValue) => {
      if (!choices) return;
      const kept = { value: next, values: choices.values };
      setSet(kept);
      setPreferred(kept);
      keepEffort(kept);
    },
    [choices]
  );
  /** The effort an opened conversation was set to; without one, it starts from what the user last set. */
  const load = useCallback((opened: OpenedConversation) => setSet(opened.effort), []);
  /** A new chat: what the user last set, or the model's default. */
  const reset = useCallback(() => setSet(null), []);

  return { choices, value, setValue, load, reset };
}
