"use client";

import { useState } from "react";
import { KeyIcon, PencilIcon, PlusIcon, TrashIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import styles from "../account/Account.module.css";
import StatusLine, { type Status } from "../account/components/StatusLine";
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
  handle,
  description,
  value,
  editing,
  disabled,
  onHandle,
  onDescription,
  onValue,
}: {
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
      <input
        className={`${form.input} ${form.mono}`}
        type="text"
        aria-label="Handle"
        title="The name agents use for it"
        placeholder="Handle, e.g. EMAIL_PASSWORD"
        value={handle}
        onChange={(e) => onHandle(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
      />
      <textarea
        className={form.textarea}
        rows={2}
        aria-label="What it is for"
        placeholder="What it is for, e.g. the password of example.com"
        value={description}
        onChange={(e) => onDescription(e.target.value)}
        disabled={disabled}
      />
      <input
        className={form.input}
        type="password"
        aria-label={editing ? "New secret" : "Secret"}
        placeholder={editing ? "New secret, or leave empty to keep the saved one" : "Secret"}
        value={value}
        onChange={(e) => onValue(e.target.value)}
        // Not the user's own password: browsers must not fill it in or offer to save it
        autoComplete="new-password"
        spellCheck={false}
        disabled={disabled}
      />
    </>
  );
}

export default function SecretsCard({ initialSecrets }: { initialSecrets: SecretSummary[] }) {
  const [secrets, setSecrets] = useState(initialSecrets);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  // Whether that is about the secret being edited: then it shows there, not at the new secret
  const [statusOfEdit, setStatusOfEdit] = useState(false);
  // The new secret's fields
  const [handle, setHandle] = useState("");
  const [description, setDescription] = useState("");
  const [value, setValue] = useState("");
  // The secret being edited, with its fields
  const [editing, setEditing] = useState<{ id: string; handle: string; description: string; value: string } | null>(
    null,
  );

  /** Runs a change with a busy flag; the status line says how it went. Returns whether it worked. */
  async function run(change: () => Promise<SecretSummary[]>, done: string, ofEdit = false) {
    setBusy(true);
    setStatus(null);
    setStatusOfEdit(ofEdit);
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
      true,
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
    <>
      <form className={styles.row} onSubmit={add}>
        <h2 className={styles.rowName}>
          <PlusIcon />
          New secret
        </h2>
        <div className={styles.fields}>
          <SecretFields
            handle={handle}
            description={description}
            value={value}
            editing={false}
            disabled={busy}
            onHandle={setHandle}
            onDescription={setDescription}
            onValue={setValue}
          />
          {/* The result shows beside the button, so that it does not move the list below */}
          <div className={styles.formActions}>
            <StatusLine status={editing && statusOfEdit ? null : status} />
            <button type="submit" className={`${form.button} ${form.primary}`} disabled={busy || !handle.trim() || !value}>
              Save secret
            </button>
          </div>
        </div>
      </form>

      {secrets.length > 0 && (
        <section aria-label="Saved secrets">
          {secrets.map((secret) =>
            editing?.id === secret.id ? (
              <form key={secret.id} className={styles.row} onSubmit={saveEdit}>
                <h2 className={styles.rowName}>
                  <PencilIcon />
                  Edit secret
                </h2>
                <div className={styles.fields}>
                  <SecretFields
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
                    <StatusLine status={statusOfEdit ? status : null} />
                    <button
                      type="button"
                      className={`${form.button} ${form.quiet}`}
                      onClick={() => setEditing(null)}
                      disabled={busy}
                    >
                      Cancel
                    </button>
                    <button type="submit" className={form.button} disabled={busy || !editing.handle.trim()}>
                      Save
                    </button>
                  </div>
                </div>
              </form>
            ) : (
              <div key={secret.id} className={styles.secret}>
                <KeyIcon />
                <div className={styles.secretText}>
                  <h2 className={styles.secretHandle}>{secret.handle}</h2>
                  {secret.description && <p className={styles.help}>{secret.description}</p>}
                </div>
                <button
                  type="button"
                  className={`${form.button} ${form.quiet} ${form.icon}`}
                  onClick={() => {
                    setStatus(null);
                    setEditing({ id: secret.id, handle: secret.handle, description: secret.description, value: "" });
                  }}
                  disabled={busy}
                  title="Edit"
                  aria-label={`Edit ${secret.handle}`}
                >
                  <PencilIcon />
                </button>
                <button
                  type="button"
                  className={`${form.button} ${form.quiet} ${form.danger} ${form.icon}`}
                  onClick={() => remove(secret)}
                  disabled={busy}
                  title="Remove"
                  aria-label={`Remove ${secret.handle}`}
                >
                  <TrashIcon />
                </button>
              </div>
            ),
          )}
        </section>
      )}
    </>
  );
}
