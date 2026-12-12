"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import { useConversationList } from "@/hooks/useConversationList";
import { DEFAULT_SELECTION } from "@/lib/selection";
import type { SecretSummary, SessionUser } from "@/lib/types";
import chatStyles from "../chat/Chat.module.css";
import styles from "../account/Account.module.css";
import SecretsCard from "./SecretsCard";

/** The secrets page: the user saves values here that agents fill into web pages, and chooses on the agents page which agents may use them. */
export default function SecretsClient({
  user,
  initialSelection,
  initialSecrets,
}: {
  user: SessionUser;
  initialSelection: string | null;
  initialSecrets: SecretSummary[];
}) {
  const router = useRouter();

  // Sidebar state (auth ensured by server)
  const conversationList = useConversationList();
  const [sidebarSelection, setSidebarSelection] = useState(initialSelection ?? DEFAULT_SELECTION);

  return (
    <AppShell
      sidebar={{
        user,
        model: sidebarSelection,
        onChangeModel: setSidebarSelection,
        conversationList,
        activeConversationId: null,
        onNewConversation: () => router.push("/chat"),
        onOpenConversation: (id) => router.push(`/chat?conversation=${encodeURIComponent(id)}`),
      }}
    >
      <div className={`${chatStyles.chatArea} ${styles.accountArea}`}>
        <header className={styles.header}>
          <h1 id="secrets-title" className={styles.title}>
            Secrets
          </h1>
        </header>

        <SecretsCard initialSecrets={initialSecrets} />
      </div>
    </AppShell>
  );
}
