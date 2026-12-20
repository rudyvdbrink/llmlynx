"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import { LogOutIcon, UserIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import { useSettingsSidebar } from "@/hooks/useSettingsSidebar";
import type { ProviderSettings } from "@/lib/providers";
import type { SessionUser } from "@/lib/types";
import column from "@/components/PageColumn.module.css";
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

  const sidebar = useSettingsSidebar(user);

  const [loggingOut, setLoggingOut] = useState(false);

  async function logOut() {
    setLoggingOut(true);
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  return (
    <AppShell sidebar={sidebar}>
      <div className={`${column.pageColumn} ${styles.accountArea}`}>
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
