"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import { LogOutIcon, UserIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import { useConversationList } from "@/hooks/useConversationList";
import { DEFAULT_SELECTION } from "@/lib/selection";
import type { ProviderSettings } from "@/lib/providers";
import type { SessionUser } from "@/lib/types";
import chatStyles from "../chat/Chat.module.css";
import styles from "./Account.module.css";
import ProvidersCard from "./components/ProvidersCard";
import PasswordCard from "./components/PasswordCard";
import DeleteAccountCard from "./components/DeleteAccountCard";

export default function AccountClient({
  user,
  memberSince,
  initialProviderSettings,
}: {
  user: SessionUser;
  memberSince: string | null;
  initialProviderSettings: ProviderSettings;
}) {
  const router = useRouter();

  // Sidebar state (auth ensured by server)
  const conversationList = useConversationList();
  const [sidebarSelection, setSidebarSelection] = useState(DEFAULT_SELECTION);
  const goToChat = () => router.push("/chat");
  const openInChat = (id: string) => router.push(`/chat?conversation=${encodeURIComponent(id)}`);

  const [loggingOut, setLoggingOut] = useState(false);

  async function logOut() {
    setLoggingOut(true);
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  return (
    <AppShell
      sidebar={{
        user,
        model: sidebarSelection,
        onChangeModel: setSidebarSelection,
        conversationList,
        activeConversationId: null,
        onNewConversation: goToChat,
        onOpenConversation: openInChat,
      }}
    >
      <div className={`${chatStyles.chatArea} ${styles.accountArea}`}>
        <header className={styles.row}>
          <h1 className={styles.rowName}>
            <UserIcon />
            Account
          </h1>
          <div className={styles.inline}>
            <span className={styles.email} title={memberSince ? `Member since ${memberSince}` : undefined}>
              {user.email}
            </span>
            <button type="button" className={form.button} onClick={logOut} disabled={loggingOut}>
              <LogOutIcon />
              {loggingOut ? "Logging out..." : "Log out"}
            </button>
          </div>
        </header>

        <ProvidersCard initialSettings={initialProviderSettings} />
        <PasswordCard />
        <DeleteAccountCard />
      </div>
    </AppShell>
  );
}
