"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { DEFAULT_SELECTION } from "@/lib/selection";
import type { SessionUser } from "@/lib/types";
import { useConversationList } from "./useConversationList";

/** Settings pages share the chat list and open conversations on the chat page. */
export function useSettingsSidebar(user: SessionUser, initialSelection?: string | null) {
  const router = useRouter();
  const conversationList = useConversationList();
  const [model, onChangeModel] = useState(initialSelection ?? DEFAULT_SELECTION);
  return {
    user,
    model,
    onChangeModel,
    conversationList,
    activeConversationId: null,
    onNewConversation: () => router.push("/chat"),
    onOpenConversation: (id: string) => router.push(`/chat?conversation=${encodeURIComponent(id)}`),
  };
}
