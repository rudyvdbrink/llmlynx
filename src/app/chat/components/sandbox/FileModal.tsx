"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./Sandbox.module.css";
import FilePreview from "./FilePreview";
import FileEditor, { type EditorHandle } from "./FileEditor";
import { DownloadIcon, PencilIcon, XIcon } from "@/components/icons";
import { baseName, editModeOf } from "@/lib/files";
import type { SandboxFile, SandboxVersion } from "@/lib/sandbox";

/** "14:02" today, "Nov 15, 14:02" before: short enough for the version list. */
function shortWhen(iso: string): string {
  const date = new Date(iso);
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** The list of a file's versions, newest first, when it has more than one. */
export function VersionSelect({
  file,
  value,
  onChange,
  disabled,
}: {
  file: SandboxFile;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  if (file.versions.length < 2) return null;
  return (
    <select className={styles.versions} aria-label="Version" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {file.versions.map((v, i) => (
        <option key={v.id} value={v.id} disabled={v.deleted}>
          {i === 0 ? "Newest" : v.deleted ? "Deleted" : `Version ${file.versions.length - i}`} · {shortWhen(v.createdAt)}
        </option>
      ))}
    </select>
  );
}

type Problem = { text: string; conflict?: boolean };

/**
 * A file of the sandbox shown big, over the page, with its versions and a
 * download; a file that can be edited (see editModeOf) also with Edit, which
 * turns the view into its editor (`editing` opens it so). Save stores the
 * change as the file's newest version, made from the version shown; when the
 * file got a newer version since the editing began, it says so, and Save
 * anyway stores it over that one. Ctrl+S (⌘S) saves too. Closing it, or
 * Cancel, with changes not saved asks first. `onVersion` shows another
 * version, also while editing (the editor then takes that version; with
 * changes not saved it asks first), and keeps the one being edited shown
 * while the sandbox reloads; `onSaved` gets the id of the new version.
 */
export default function FileModal({
  file,
  version,
  conversationId,
  editing: editingAtFirst,
  onVersion,
  onSaved,
  onClose,
}: {
  file: SandboxFile;
  version: SandboxVersion;
  conversationId: string;
  editing: boolean;
  onVersion: (id: string) => void;
  onSaved: (id: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const editor = useRef<EditorHandle | null>(null);
  // A press that began beside the box: only then does its click close the view, not after a drag out of the box
  const pressedBeside = useRef(false);
  const mode = editModeOf(file.path);
  const [editing, setEditing] = useState(editingAtFirst && !!mode);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The newest version when the editing began: a save over a newer one asks first
  const base = useRef<string | null>(editingAtFirst ? file.versions[0].id : null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  function startEditing() {
    base.current = file.versions[0].id;
    onVersion(version.id);
    setNote(null);
    setProblem(null);
    setEditing(true);
  }

  function stopEditing() {
    if (dirty && !window.confirm("Discard your changes?")) return;
    setEditing(false);
    setDirty(false);
    setProblem(null);
  }

  function close() {
    if (editing && dirty && !window.confirm("Close without saving your changes?")) return;
    ref.current?.close();
  }

  function changeVersion(id: string) {
    if (editing && dirty && !window.confirm("Discard your changes?")) return;
    setDirty(false);
    setProblem(null);
    onVersion(id);
  }

  async function save(over = false) {
    if (saving) return;
    const body = editor.current?.body();
    if (!body) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setProblem(null);
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/sandbox/files`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: file.path, from: version.id, expect: over ? null : base.current, ...body }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setProblem({
          text:
            res.status === 409
              ? "This file got a newer version while you were editing. Save anyway to put your version over it."
              : out?.message || "The file could not be saved.",
          conflict: res.status === 409,
        });
        return;
      }
      setEditing(false);
      setDirty(false);
      setNote(out?.note ?? null);
      if (typeof out?.id === "string") onSaved(out.id);
    } catch {
      setProblem({ text: "The file could not be saved. Check the connection, then try again." });
    } finally {
      setSaving(false);
    }
  }

  const name = baseName(file.path);
  return createPortal(
    <dialog
      ref={ref}
      className={styles.modal}
      aria-label={name}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClose={onClose}
      onPointerDown={(e) => {
        pressedBeside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => e.target === e.currentTarget && pressedBeside.current && close()}
      onKeyDown={(e) => {
        if (editing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          save();
        }
      }}
    >
      <div className={styles.modalBox}>
        <div className={styles.modalBar}>
          <span className={styles.modalName} title={file.path}>
            {file.path}
          </span>
          <VersionSelect file={file} value={version.id} onChange={changeVersion} disabled={saving} />
          <span className={styles.modalActions}>
            {editing ? (
              <>
                <button type="button" className={styles.textButton} onClick={stopEditing} disabled={saving}>
                  Cancel
                </button>
                <button
                  type="button"
                  className={`${styles.textButton} ${styles.textButtonPrimary}`}
                  onClick={() => save()}
                  disabled={saving || !dirty}
                  title="Save (Ctrl+S)"
                >
                  {saving ? "Saving…" : "Save"}
                </button>
              </>
            ) : (
              mode && (
                <button type="button" className={styles.textButton} onClick={startEditing}>
                  <PencilIcon size={14} /> Edit
                </button>
              )
            )}
            <a
              className={styles.iconButton}
              href={`/api/attachments/${version.id}?download=1`}
              download={name}
              title="Download"
              aria-label="Download"
            >
              <DownloadIcon size={16} />
            </a>
            <button type="button" className={styles.iconButton} onClick={close} title="Close" aria-label="Close">
              <XIcon size={16} />
            </button>
          </span>
        </div>
        {(problem || note) && (
          <div className={`${styles.modalNotice} ${problem ? styles.modalNoticeProblem : ""}`} role={problem ? "alert" : "status"}>
            <span>{problem?.text ?? note}</span>
            {problem?.conflict && (
              <button type="button" className={styles.textButton} onClick={() => save(true)} disabled={saving}>
                Save anyway
              </button>
            )}
          </div>
        )}
        <div className={styles.modalBody}>
          {editing ? (
            <FileEditor key={version.id} id={version.id} name={file.path} handle={editor} onDirty={setDirty} />
          ) : (
            <FilePreview key={version.id} id={version.id} name={file.path} mimeType={file.mimeType} size={version.size} full />
          )}
        </div>
      </div>
    </dialog>,
    document.body
  );
}
