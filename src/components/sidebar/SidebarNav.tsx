"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import styles from "./Sidebar.module.css";
import { KeyIcon, RobotIcon, SkillsIcon, SpeechBubbleIcon, UserIcon } from "@/components/icons";
import { useLastChatHref } from "@/hooks/useLastChat";

/**
 * The links to the app's pages, at the top of the sidebar. The chat link goes
 * back to the conversation that was open there. A click on the page the user
 * is on leaves it as it is, and only calls `onCurrent`.
 */
export default function SidebarNav({
  email,
  agentsHref = "/agents",
  onCurrent,
}: {
  email: string;
  agentsHref?: string;
  onCurrent: () => void;
}) {
  const pathname = usePathname();
  const chatHref = useLastChatHref();
  const pages = [
    { path: "/chat", href: chatHref, label: "Chat", Icon: SpeechBubbleIcon },
    { path: "/agents", href: agentsHref, label: "Agents", Icon: RobotIcon },
    { path: "/skills", href: "/skills", label: "Skills", Icon: SkillsIcon },
    { path: "/secrets", href: "/secrets", label: "Secrets", Icon: KeyIcon },
    { path: "/account", href: "/account", label: "Account", Icon: UserIcon, title: `Logged in as ${email}` },
  ];

  return (
    <nav className={styles.nav} aria-label="Pages">
      {pages.map(({ path, href, label, title, Icon }) => {
        const current = path === pathname;
        return (
          <Link
            key={path}
            href={href}
            className={styles.navLink}
            aria-current={current ? "page" : undefined}
            aria-label={label}
            title={title}
            onClick={(e) => {
              // With a modifier key, the browser opens it in a new tab
              if (!current || e.metaKey || e.ctrlKey || e.shiftKey) return;
              e.preventDefault();
              onCurrent();
            }}
          >
            <Icon className={styles.rowIcon} />
            <span className={styles.navLabel}>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
