"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { TrashIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import styles from "../Account.module.css";
import StatusLine, { type Status } from "./StatusLine";

export default function DeleteAccountCard() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setStatus(null);
    const ok = window.confirm(
      "Delete your account with all conversations, agents and API keys? This cannot be undone."
    );
    if (!ok) return;

    setBusy(true);
    try {
      const res = await fetch("/api/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setStatus({ kind: "error", msg: data?.message || "Account deletion failed" });
        setBusy(false);
      } else {
        router.replace("/login");
      }
    } catch {
      setStatus({ kind: "error", msg: "Network error" });
      setBusy(false);
    }
  }

  return (
    <section className={styles.row} aria-labelledby="delete-title">
      <h2 id="delete-title" className={styles.rowName}>
        <TrashIcon />
        Delete account
      </h2>
      <div className={styles.fields}>
        <form className={styles.inline} onSubmit={submit} noValidate>
          <input
            className={form.input}
            type="password"
            aria-label="Password"
            placeholder="Your password, to confirm"
            // Typed to confirm, so browsers must not fill it in
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
          <button
            type="submit"
            className={`${form.button} ${form.danger}`}
            disabled={busy || !password}
            title="Deletes your account with all conversations, agents and API keys"
          >
            {busy ? "Deleting..." : "Delete"}
          </button>
        </form>
        <StatusLine status={status} />
      </div>
    </section>
  );
}
