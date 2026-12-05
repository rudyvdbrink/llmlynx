"use client";

import { useState } from "react";
import styles from "../Account.module.css";
import StatusLine, { type Status } from "./StatusLine";
import type { SecretSummary } from "@/lib/types";

// Saves (POST, PATCH) or removes (DELETE) a secret. Returns the user's secrets,
// or throws with the server's message.
async function changeSecrets(url: string, method: "POST" | "PATCH" | "DELETE", body?: object) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(data?.secrets)) throw new Error(data?.message || `Request failed (${res.status})`);
  return data.secrets as SecretSummary[];
}

/** The fields of a secret: its handle, what it is for, and its value (on an edit, empty keeps the stored one). */
function SecretFields({
  id,
  handle,
  description,
  value,
  editing,
  disabled,
  onHandle,
  onDescription,
  onValue,
}: {
  id: string;
  handle: string;
  description: string;
  value: string;
  editing: boolean;
  disabled: boolean;
  onHandle: (v: string) => void;
  onDescription: (v: string) => void;
  onValue: (v: string) => void;
}) {
  return (
    <>
      <div className={styles.field}>
        <label htmlFor={`${id}-handle`} className={styles.label}>
          Handle
        </label>
        <input
          id={`${id}-handle`}
          className={`${styles.input} ${styles.secretHandle}`}
          type="text"
          placeholder="e.g. EMAIL_PASSWORD"
          value={handle}
          onChange={(e) => onHandle(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </div>
      <div className={styles.field}>
        <label htmlFor={`${id}-description`} className={styles.label}>
          What it is for
        </label>
        <textarea
          id={`${id}-description`}
          className={`${styles.input} ${styles.textarea}`}
          rows={2}
          placeholder="e.g. The password to log in to example.com"
          value={description}
          onChange={(e) => onDescription(e.target.value)}
          disabled={disabled}
        />
      </div>
      <div className={styles.field}>
        <label htmlFor={`${id}-value`} className={styles.label}>
          {editing ? "New secret" : "Secret"}
        </label>
        <input
          id={`${id}-value`}
          className={styles.input}
          type="password"
          placeholder={editing ? "Leave empty to keep the saved one" : "The value agents fill in"}
          value={value}
          onChange={(e) => onValue(e.target.value)}
          // Not the user's own password: browsers must not fill it in or offer to save it
          autoComplete="new-password"
          spellCheck={false}
          disabled={disabled}
        />
      </div>
    </>
  );
}

export default function SecretsCard({ initialSecrets }: { initialSecrets: SecretSummary[] }) {
  const [secrets, setSecrets] = useState(initialSecrets);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  // The new secret's fields
  const [handle, setHandle] = useState("");
  const [description, setDescription] = useState("");
  const [value, setValue] = useState("");
  // The secret being edited, with its fields
  const [editing, setEditing] = useState<{ id: string; handle: string; description: string; value: string } | null>(
    null,
  );

  /** Runs a change with a busy flag; the status line says how it went. Returns whether it worked. */
  async function run(change: () => Promise<SecretSummary[]>, done: string) {
    setBusy(true);
    setStatus(null);
    try {
      setSecrets(await change());
      setStatus({ kind: "success", msg: done });
      return true;
    } catch (err) {
      setStatus({ kind: "error", msg: (err as Error).message || "Request failed" });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const saved = await run(
      () => changeSecrets("/api/secrets", "POST", { handle, description, value }),
      "Secret saved.",
    );
    if (saved) {
      setHandle("");
      setDescription("");
      setValue("");
    }
  }

  async function saveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const { id, value: newValue, ...fields } = editing;
    const saved = await run(
      () => changeSecrets(`/api/secrets/${id}`, "PATCH", { ...fields, ...(newValue ? { value: newValue } : {}) }),
      "Secret saved.",
    );
    if (saved) setEditing(null);
  }

  function remove(secret: SecretSummary) {
    if (!window.confirm(`Remove the secret ${secret.handle}? Agents can no longer use it.`)) return;
    void run(() => changeSecrets(`/api/secrets/${secret.id}`, "DELETE"), "Secret removed.").then((removed) => {
      if (removed && editing?.id === secret.id) setEditing(null);
    });
  }

  return (
    <section className={styles.card} aria-labelledby="secrets-title">
      <h2 id="secrets-title" className={styles.sectionTitle}>
        Secrets
      </h2>
      <p className={styles.help}>
        Values your agents can fill into web pages without ever seeing them, such as logins. Wherever one would show to
        a model or in a chat, it reads <code>[secret:HANDLE]</code>. Secrets are stored encrypted and are not shown
        again after saving. Choose which agents may use each on the agents page.
      </p>

      {secrets.map((secret) =>
        editing?.id === secret.id ? (
          <div key={secret.id} className={styles.provider}>
            <form className={styles.form} onSubmit={saveEdit}>
              <SecretFields
                id={`secret-${secret.id}`}
                handle={editing.handle}
                description={editing.description}
                value={editing.value}
                editing
                disabled={busy}
                onHandle={(v) => setEditing({ ...editing, handle: v })}
                onDescription={(v) => setEditing({ ...editing, description: v })}
                onValue={(v) => setEditing({ ...editing, value: v })}
              />
              <div className={styles.formActions}>
                <button type="submit" className={styles.primaryBtn} disabled={busy || !editing.handle.trim()}>
                  Save
                </button>
                <button type="button" className={styles.secondaryBtn} onClick={() => setEditing(null)} disabled={busy}>
                  Cancel
                </button>
              </div>
            </form>
          </div>
        ) : (
          <div key={secret.id} className={styles.provider}>
            <div className={styles.providerHeader}>
              <h3 className={`${styles.providerName} ${styles.secretHandle}`}>{secret.handle}</h3>
              <div className={styles.formActions}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() =>
                    setEditing({ id: secret.id, handle: secret.handle, description: secret.description, value: "" })
                  }
                  disabled={busy}
                >
                  Edit
                </button>
                <button type="button" className={styles.secondaryBtn} onClick={() => remove(secret)} disabled={busy}>
                  Remove
                </button>
              </div>
            </div>
            <p className={styles.help}>{secret.description || "No description."}</p>
          </div>
        ),
      )}

      <div className={styles.provider}>
        <h3 className={styles.providerName}>Add a secret</h3>
        <form className={styles.form} onSubmit={add}>
          <SecretFields
            id="new-secret"
            handle={handle}
            description={description}
            value={value}
            editing={false}
            disabled={busy}
            onHandle={setHandle}
            onDescription={setDescription}
            onValue={setValue}
          />
          <div className={styles.formActions}>
            <button type="submit" className={styles.primaryBtn} disabled={busy || !handle.trim() || !value}>
              Save secret
            </button>
          </div>
        </form>
      </div>
      <StatusLine status={status} />
    </section>
  );
}
