"use client";

import { useState } from "react";
import { LockIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import styles from "../Account.module.css";
import StatusLine, { type Status } from "./StatusLine";
import { MIN_PASSWORD_LENGTH } from "@/lib/authRules";

export default function PasswordCard() {
  const [current, setCurrent] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setStatus(null);

    if (pw !== pw2) {
      setStatus({ kind: "error", msg: "New passwords do not match" });
      return;
    }

    setBusy(true);
    try {
      const res = await fetch("/api/account/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: current, newPassword: pw }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setStatus({ kind: "error", msg: data?.message || "Password change failed" });
      } else {
        setCurrent("");
        setPw("");
        setPw2("");
        setStatus({ kind: "success", msg: "Password changed. Other devices have been logged out." });
      }
    } catch {
      setStatus({ kind: "error", msg: "Network error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.row} aria-labelledby="password-title">
      <h2 id="password-title" className={styles.rowName}>
        <LockIcon />
        Password
      </h2>
      <form className={styles.fields} onSubmit={submit} noValidate>
        <input
          className={form.input}
          type="password"
          autoComplete="current-password"
          aria-label="Current password"
          placeholder="Current password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          disabled={busy}
        />
        <input
          className={form.input}
          type="password"
          autoComplete="new-password"
          minLength={MIN_PASSWORD_LENGTH}
          aria-label="New password"
          placeholder={`New password, at least ${MIN_PASSWORD_LENGTH} characters`}
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          disabled={busy}
        />
        <input
          className={form.input}
          type="password"
          autoComplete="new-password"
          aria-label="Repeat the new password"
          placeholder="Repeat the new password"
          value={pw2}
          onChange={(e) => setPw2(e.target.value)}
          disabled={busy}
        />
        <div className={styles.formActions}>
          <button
            type="submit"
            className={form.button}
            disabled={busy || !current || pw.length < MIN_PASSWORD_LENGTH || pw2.length < MIN_PASSWORD_LENGTH}
          >
            {busy ? "Changing..." : "Change password"}
          </button>
        </div>
        <StatusLine status={status} />
      </form>
    </section>
  );
}
