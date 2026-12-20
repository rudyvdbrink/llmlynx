"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fileKind, fileProblem, MAX_FILES_PER_MESSAGE, type AttachAccept } from "@/lib/files";
import type { Returned, SentFile } from "./useOutbox";

// How long a note about a file that cannot be attached stays
const NOTE_MS = 5000;

const NOT_CHECKED = "The file could not be checked; try again in a moment";

/**
 * A file in the composer, with a preview of an image. It goes to the server
 * as soon as it is attached and is checked there while the user types (POST
 * /api/uploads): "checking" until the outcome is in, then "ready" (stored as
 * the draft `id`) or "failed" (not stored: `message` says why, such as a
 * virus).
 */
type Attached = {
  key: number;
  file: File;
  size?: number; // of a draft that came back without the browser's copy (`file` then holds no data)
  preview: string | null;
  status: "checking" | "ready" | "failed";
  id?: string;
  message?: string;
  check: AbortController; // stops the check
};

/** Deletes a draft that will not be sent. Drafts the server still has after a day are deleted there. */
function deleteDraft(id: string) {
  fetch(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => {});
}

type Send = (files: SentFile[]) => void;

export function useAttachments(agentId: string | null, accept: AttachAccept | null) {
  const [attached, setAttached] = useState<Attached[]>([]);
  // The files as they are now, for what runs after a check, when `attached` is a render behind
  const filesRef = useRef<Attached[]>([]);
  const nextKey = useRef(0);
  // The user sent while a file was still being checked: the message goes by itself once the outcome is in
  const [waiting, setWaiting] = useState(false);
  const pending = useRef<Send | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const canAttach = !!accept && !!agentId && (accept.documents || accept.images);

  // When the composer goes: free the previews, which are the browser's own copies
  // of the images, stop the checks, and delete the drafts that were not sent
  useEffect(
    () => () => {
      clearTimeout(noteTimer.current);
      for (const a of filesRef.current) {
        a.check.abort();
        if (a.preview) URL.revokeObjectURL(a.preview);
        if (a.id) deleteDraft(a.id);
      }
      filesRef.current = [];
      pending.current = null;
    },
    []
  );

  const setFiles = useCallback((files: Attached[]) => {
    filesRef.current = files;
    setAttached(files);
  }, []);

  const restoreFiles = useCallback((items: Returned[]) => {
    const files = items.flatMap((item) => item.files);
    if (files.length) {
      setFiles([
        ...filesRef.current,
        ...files.map(
          (f): Attached => ({
            key: nextKey.current++,
            file: f.file ?? new File([], f.name, { type: f.mimeType }),
            ...(f.file ? {} : { size: f.size }),
            preview: f.file && fileKind(f.name) === "image" ? URL.createObjectURL(f.file) : null,
            status: "ready",
            id: f.id,
            check: new AbortController(),
          })
        ),
      ]);
    }
  }, [setFiles]);

  function showNote(text: string) {
    setNote(text);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), NOTE_MS);
  }

  /** Sends the file to the server, which checks it, and shows the outcome on its chip. */
  async function checkFile(item: Attached) {
    let outcome: Partial<Attached>;
    try {
      const form = new FormData();
      form.append("file", item.file, item.file.name);
      form.append("agentId", agentId ?? "");
      const res = await fetch("/api/uploads", { method: "POST", body: form, signal: item.check.signal });
      const data = (await res.json().catch(() => null)) as { outcome?: string; id?: string; message?: string } | null;
      if (res.ok && data?.outcome === "clean" && data.id) outcome = { status: "ready", id: data.id };
      else outcome = { status: "failed", message: data?.message || NOT_CHECKED };
    } catch {
      outcome = { status: "failed", message: NOT_CHECKED };
    }
    // Removed while it was checked: its draft goes too
    if (!filesRef.current.some((a) => a.key === item.key)) {
      if (outcome.id) deleteDraft(outcome.id);
      return;
    }
    setFiles(filesRef.current.map((a) => (a.key === item.key ? { ...a, ...outcome } : a)));
    sendIfWaiting();
  }

  /** Adds the files the chat takes, and starts their checks; says why the first other one cannot be added. */
  function addFiles(files: File[]) {
    if (!accept || !files.length) return;
    const room = MAX_FILES_PER_MESSAGE - filesRef.current.length;
    const problems: string[] = [];
    const added: Attached[] = [];
    for (const file of files) {
      const problem = fileProblem(accept, file);
      if (problem) problems.push(problem);
      else if (added.length < room) {
        added.push({
          key: nextKey.current++,
          file,
          preview: fileKind(file.name) === "image" ? URL.createObjectURL(file) : null,
          status: "checking",
          check: new AbortController(),
        });
      } else problems.push(`At most ${MAX_FILES_PER_MESSAGE} files per message`);
    }
    if (added.length) setFiles([...filesRef.current, ...added]);
    for (const item of added) void checkFile(item);
    if (problems.length) showNote(problems[0]);
  }

  function removeFile(key: number) {
    const gone = filesRef.current.find((a) => a.key === key);
    if (!gone) return;
    gone.check.abort();
    if (gone.preview) URL.revokeObjectURL(gone.preview);
    if (gone.id) deleteDraft(gone.id);
    setFiles(filesRef.current.filter((a) => a.key !== key));
    sendIfWaiting();
  }

  function sendWhenReady(send: Send) {
    const files = filesRef.current;
    if (files.some((a) => a.status === "checking")) {
      pending.current = send;
      setWaiting(true);
      return;
    }
    const sent: SentFile[] = files.flatMap((a) => (a.status === "ready" && a.id ? [{ id: a.id, file: a.file }] : []));
    // The sent message shows its files from copies of its own
    for (const a of files) if (a.preview) URL.revokeObjectURL(a.preview);
    setFiles([]);
    setNote(null);
    send(sent);
  }

  /** After a check: sends the message the user already sent, unless an error needs them first. */
  function sendIfWaiting() {
    const send = pending.current;
    if (!send || filesRef.current.some((a) => a.status === "checking")) return;
    pending.current = null;
    setWaiting(false);
    if (!filesRef.current.some((a) => a.status === "failed")) sendWhenReady(send);
  }

  return { attached, note, waiting, canAttach, addFiles, removeFile, restoreFiles, sendWhenReady };
}
