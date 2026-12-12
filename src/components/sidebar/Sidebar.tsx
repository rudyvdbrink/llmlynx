"use client";

import { useEffect, useRef } from "react";
import styles from "./Sidebar.module.css";
import SidebarNav from "./SidebarNav";
import ModelSection from "./ModelSection";
import ConversationsPanel from "./ConversationsPanel";
import { ChevronLeftIcon } from "@/components/icons";
import type { ConversationList } from "@/hooks/useConversationList";
import type { SessionUser } from "@/lib/types";
import { isSidebarOverlay } from "@/lib/viewport";

export interface SidebarProps {
  collapsed: boolean;
  onToggle(): void;
  user: SessionUser;
  model: string;
  onChangeModel: (value: string) => void;
  modelDisabled?: boolean;

  conversationList: ConversationList;
  activeConversationId?: string | null;
  onNewConversation: () => void;
  onOpenConversation: (id: string) => void;

  onRenameConversation?: (id: string, newTitle: string) => Promise<void> | void;
  onDeleteConversation?: (id: string) => Promise<void> | void;

  // Where the link to the agents page goes, when that is to one agent (the one the user came from)
  agentsHref?: string;
}

export default function Sidebar({
  collapsed,
  onToggle,
  user,
  model,
  onChangeModel,
  modelDisabled,
  conversationList,
  activeConversationId,
  onNewConversation,
  onOpenConversation,
  onRenameConversation,
  onDeleteConversation,
  agentsHref,
}: SidebarProps) {
  // Width of the conversation list's scrollbar, for .sidebarScrollArea
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = scrollAreaRef.current;
    if (el) el.style.setProperty("--scrollbar-width", `${el.offsetWidth - el.clientWidth}px`);
  }, []);

  return (
    <aside
      className={`${styles.sidebar} ${collapsed ? styles.collapsed : ""}`}
      aria-label="Chat sidebar"
    >
      <button
        type="button"
        className={styles.sidebarToggle}
        aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        <ChevronLeftIcon className={styles.sidebarToggleIcon} />
      </button>

      <div className={styles.sidebarContent} inert={collapsed}>
        <SidebarNav
          email={user.email}
          agentsHref={agentsHref}
          // Over the page, the sidebar makes way for it
          onCurrent={() => isSidebarOverlay() && onToggle()}
        />

        <ModelSection model={model} onChangeModel={onChangeModel} disabled={modelDisabled} />

        <div className={styles.sidebarScrollArea} ref={scrollAreaRef}>
          <ConversationsPanel
            collapsed={collapsed}
            conversationList={conversationList}
            activeConversationId={activeConversationId ?? null}
            onNewConversation={onNewConversation}
            onOpenConversation={onOpenConversation}
            onRenameConversation={onRenameConversation}
            onDeleteConversation={onDeleteConversation}
          />
        </div>
      </div>
    </aside>
  );
}
