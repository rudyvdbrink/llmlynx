"use client";

import { useCallback, useEffect, useState } from "react";
import { validEffort, type EffortChoices, type EffortValue } from "@/lib/effort";
import { normalizeSelection } from "@/lib/selection";
import type { OpenedConversation } from "./useConversations";

// The chat's effort (see lib/effort.ts): what the model the user chats with
// takes, asked of the server per selection (GET /api/chat/effort), and what
// the user set it to. A value is set for the selection it was picked under:
// another model takes other values. What the user sets is kept for them (PUT
// /api/chat/effort): a new chat, or a conversation that has none of its own,
// starts from it where its model takes it, as the server says. The value goes
// with each message (see useChat.ts), and comes back with the conversation
// when it is opened.

type Known = { selection: string; choices: EffortChoices | null; value: EffortValue | null };

async function fetchChoices(selection: string): Promise<Omit<Known, "selection">> {
  const res = await fetch(`/api/chat/effort?selection=${encodeURIComponent(selection)}`, { cache: "no-store" });
  if (!res.ok) return { choices: null, value: null };
  const data = (await res.json().catch(() => null)) as { effort?: EffortChoices | null; value?: EffortValue | null } | null;
  return { choices: data?.effort ?? null, value: data?.value ?? null };
}

function keepValue(effort: EffortValue | null): void {
  fetch("/api/chat/effort", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ effort }) }).catch(() => {});
}

export function useEffort(selection: string) {
  // What the selection's model takes, and what a chat with it starts from; null while that is not known
  const [known, setKnown] = useState<Known | null>(null);
  // What the user set, or the opened conversation has, under the selection it is for
  const [set, setSet] = useState<{ selection: string; value: EffortValue | null }>({ selection, value: null });
  // What the user set last, in this page: what a new chat starts from, where its model takes it (the
  // server knows it too, but what it said of a selection may be from before the user set this)
  const [preferred, setPreferred] = useState<{ value: EffortValue | null } | null>(null);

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

  const choices = known?.selection === selection ? known.choices : null;
  const starting = preferred ? validEffort(choices, preferred.value) : known?.selection === selection ? known.value : null;
  const value = (set.selection === selection ? set.value : null) ?? starting;
  const setValue = useCallback(
    (next: EffortValue | null) => {
      setSet({ selection, value: next });
      setPreferred({ value: next });
      keepValue(next);
    },
    [selection]
  );
  /** The effort an opened conversation was set to, for its model; without one, it starts from what the user last set. */
  const load = useCallback((opened: OpenedConversation) => setSet({ selection: normalizeSelection(opened.model), value: opened.effort }), []);
  /** A new chat: what the user last set, or the model's default. */
  const reset = useCallback(() => setSet({ selection, value: null }), [selection]);

  return { choices, value, setValue, load, reset };
}
