"use client";

import AppShell from "@/components/AppShell";
import { useSettingsSidebar } from "@/hooks/useSettingsSidebar";
import type { SecretSummary, SessionUser } from "@/lib/types";
import column from "@/components/PageColumn.module.css";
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
  const sidebar = useSettingsSidebar(user, initialSelection);

  return (
    <AppShell sidebar={sidebar}>
      <div className={`${column.pageColumn} ${styles.accountArea}`}>
        <p className={styles.help}>
          Your agents can fill these into web pages without ever seeing them. They are stored encrypted.
        </p>

        <SecretsCard initialSecrets={initialSecrets} />
      </div>
    </AppShell>
  );
}
