// The files of a conversation, its sandbox: those the user attached, and those
// its tools made (the file tools, runs of code and downloads). All of them are
// message attachments with a name, which is the file's path in the sandbox
// (see the MessageAttachment model); the model refers to them by it. A name
// can have several versions: the newest is the current one, the older ones
// are its history. A run that deletes a file stores a deletion, so that the
// history stays as well.

import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { baseName, extensionOf } from "@/lib/files";

/** What converting a file found. */
export type FileInfo = {
  pages?: number; // a PDF's number of pages
  textlessPages?: number[]; // a PDF's pages without text, from 1: probably scanned
  page?: number; // a derived image: the PDF page it shows
  error?: string; // why the file could not be converted
};

/**
 * Where a file came from: attached or edited by the user, made by a file tool
 * ("model"), made or changed by code, or downloaded from the internet. Files
 * from code or the internet are untrusted (see isUntrusted).
 */
export type FileOrigin = "user" | "model" | "code" | "internet";

export type FileMetadata = {
  id: string;
  name: string; // its path in the sandbox, such as "out/plot.png"
  mimeType: string;
  size: number;
  origin: FileOrigin;
  createdAt: Date;
};

export type ConversationFile = FileMetadata & {
  text: string | null;
  info: FileInfo | null;
};

/**
 * A version of a file, as the sandbox panel lists it: a deletion holds no
 * data. `restoredFrom` is the id of the older version it is a copy of, when
 * undo_file put the file back to that one.
 */
export type FileVersion = ConversationFile & { deleted: boolean; restoredFrom: string | null };

/**
 * Files from code or the internet: their text is scanned for prompt
 * injections before the model reads it, and their URLs never become known.
 */
export const isUntrusted = (file: Pick<ConversationFile, "origin">) => file.origin === "code" || file.origin === "internet";

type VersionMetadata = Omit<FileVersion, "text" | "info">;

const METADATA_SELECT = {
  id: true,
  name: true,
  mimeType: true,
  size: true,
  origin: true,
  deleted: true,
  restoredFrom: true,
  createdAt: true,
  message: { select: { role: true } },
} satisfies Prisma.MessageAttachmentSelect;

type FileRow = Prisma.MessageAttachmentGetPayload<{ select: typeof METADATA_SELECT }>;

/**
 * Where a stored file came from: its row's origin when it has one ("code",
 * "internet", or "user" for a version the user edited in the sandbox panel),
 * else the user attached it (a user message) or a file tool made it.
 */
export function originOf(row: { origin: string | null; message: { role: string } }): FileOrigin {
  if (row.origin === "code" || row.origin === "internet" || row.origin === "user") return row.origin;
  return row.message.role === "user" ? "user" : "model";
}

function toMetadata(row: FileRow): VersionMetadata {
  const origin = originOf(row);
  return {
    id: row.id,
    name: row.name ?? "file",
    mimeType: row.mimeType,
    size: row.size ?? 0,
    origin,
    createdAt: row.createdAt,
    deleted: row.deleted,
    restoredFrom: row.restoredFrom,
  };
}

function toVersion(row: FileRow & { text: string | null; info: Prisma.JsonValue }): FileVersion {
  return { ...toMetadata(row), text: row.text, info: row.info as FileInfo | null };
}

// Names are compared without case, as the model refers to files by name
const nameKey = (name: string) => name.toLowerCase();

/**
 * A file version as the model sees it: the start of the SHA-256 of its
 * contents. read_file and search_workspace give it; an edit that names it is
 * refused when the file changed since (see staleVersions).
 */
export function contentVersion(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 8);
}

function versionQuery(conversationId: string) {
  return {
    where: { message: { conversationId }, name: { not: null }, parentId: null },
    orderBy: [{ message: { position: "asc" } }, { createdAt: "asc" }],
  } satisfies Prisma.MessageAttachmentFindManyArgs;
}

async function versionMetadata(conversationId: string) {
  const rows = await prisma.messageAttachment.findMany({ ...versionQuery(conversationId), select: METADATA_SELECT });
  return rows.map(toMetadata);
}

/** Every version of every file, in the order they came, deletions included. */
async function allVersions(conversationId: string): Promise<FileVersion[]> {
  const rows = await prisma.messageAttachment.findMany({
    ...versionQuery(conversationId),
    select: { ...METADATA_SELECT, text: true, info: true },
  });
  return rows.map(toVersion);
}

/** The versions of each name, oldest first, in the order of each name's newest version. */
function byName<T extends { name: string }>(versions: T[]): T[][] {
  const names = new Map<string, T[]>();
  for (const version of versions) {
    const key = nameKey(version.name);
    const list = names.get(key) ?? [];
    names.delete(key); // so that the map keeps the order of the newest versions
    list.push(version);
    names.set(key, list);
  }
  return [...names.values()];
}

/** Every file's versions, oldest first, deletions included, by name (without case). */
export async function fileHistories(conversationId: string): Promise<Map<string, FileVersion[]>> {
  return new Map(byName(await allVersions(conversationId)).map((versions) => [nameKey(versions[0].name), versions]));
}

/**
 * The conversation's sandbox: its files in the order they came, the newest
 * version of each name only. A file whose newest version is a deletion is gone.
 */
export async function currentFiles(conversationId: string): Promise<FileMetadata[]> {
  const current = new Map<string, FileMetadata>();
  for (const { deleted, restoredFrom: _restoredFrom, ...file } of await versionMetadata(conversationId)) {
    const key = nameKey(file.name);
    current.delete(key);
    if (!deleted) current.set(key, file);
  }
  return [...current.values()];
}

/** Fetch converted text only for the current versions that file tools can read. */
export async function conversationFiles(conversationId: string): Promise<ConversationFile[]> {
  const files = await currentFiles(conversationId);
  if (!files.length) return [];
  const rows = await prisma.messageAttachment.findMany({
    where: { id: { in: files.map((file) => file.id) } },
    select: { id: true, text: true, info: true },
  });
  const contents = new Map(rows.map((row) => [row.id, row]));
  return files.flatMap((file) => {
    const row = contents.get(file.id);
    return row ? [{ ...file, text: row.text, info: row.info as FileInfo | null }] : [];
  });
}

/**
 * The sandbox's files with their history, for the sandbox panel: per file, all
 * of its versions, newest first, deletions included.
 */
export async function sandboxHistory(conversationId: string): Promise<VersionMetadata[][]> {
  return byName(await versionMetadata(conversationId))
    .filter((versions) => !versions[versions.length - 1].deleted)
    .map((versions) => [...versions].reverse());
}

/** How many bytes the files take together. */
export function sandboxBytes(files: Pick<ConversationFile, "size">[]): number {
  return files.reduce((sum, file) => sum + file.size, 0);
}

/**
 * The file the model means by `name`: the one with that path (without case),
 * else the only one with that file name in any folder, else the only one with
 * that name without extension, or whose path ends with it.
 */
export function findFile<T extends { name: string }>(files: T[], name: unknown): T | null {
  if (typeof name !== "string" || !name.trim()) return null;
  const wanted = name.trim().toLowerCase().replace(/\\/g, "/").replace(/^\/?(sandbox\/)?(\.\/)?/, "");
  const exact = files.find((f) => nameKey(f.name) === wanted);
  if (exact) return exact;
  const only = (matches: T[]) => (matches.length === 1 ? matches[0] : null);
  const wantedBase = baseName(wanted);
  const sameBase = only(files.filter((f) => nameKey(baseName(f.name)) === wantedBase));
  if (sameBase) return sameBase;
  const stem = (f: T) => nameKey(baseName(f.name)).slice(0, -(extensionOf(f.name).length + 1));
  return only(files.filter((f) => stem(f) === wantedBase || nameKey(f.name).endsWith(wanted)));
}

/**
 * The file whose path is `name`, compared without case; a leading "/", "./"
 * or "sandbox/" aside. Unlike findFile, it does not guess by file name: for
 * changes to source files, where the wrong file must not be changed.
 */
export function findExactFile<T extends { name: string }>(files: T[], name: unknown): T | null {
  if (typeof name !== "string" || !name.trim()) return null;
  const wanted = name.trim().toLowerCase().replace(/\\/g, "/").replace(/^\/?(sandbox\/)?(\.\/)?/, "");
  return files.find((f) => nameKey(f.name) === wanted) ?? null;
}

/**
 * The versions of the file the model means by `name` (see findFile), oldest
 * first, deletions included; also of a file that was deleted. null when there
 * is no such file.
 */
export async function fileVersions(conversationId: string, name: unknown): Promise<FileVersion[] | null> {
  const names = byName(await allVersions(conversationId));
  const newest = (deleted: boolean) => names.map((v) => v[v.length - 1]).filter((v) => v.deleted === deleted);
  const file = findFile(newest(false), name) ?? findFile(newest(true), name);
  return file ? (names.find((v) => v[v.length - 1].id === file.id) ?? null) : null;
}

/**
 * The version an undo of the file with `versions` (oldest first) puts it back
 * to: the one before the current version. A copy that an undo made counts as
 * the version it copied, so that undoing again goes further back rather than
 * bringing back what was undone. Deletions are passed over. null when there is
 * no earlier version.
 */
export function undoTarget(versions: FileVersion[]): FileVersion | null {
  const index = new Map(versions.map((v, i) => [v.id, i]));
  const place = (i: number): number => {
    const original = versions[i].restoredFrom ? index.get(versions[i].restoredFrom!) : undefined;
    return original !== undefined && original < i ? place(original) : i;
  };
  let i = place(versions.length - 1) - 1;
  while (i >= 0 && versions[i].deleted) i--;
  return i >= 0 ? versions[i] : null;
}

/** A version a file must still have when a change to it is stored. */
export type ExpectedVersion = { name: string; version: string };

/** A file that no longer has the version a change expected: `current` is the one it has now, null when it is gone. */
export type StaleVersion = ExpectedVersion & { current: string | null };

/** What the model gets when a change was refused because files changed since it read them: it wrote nothing. */
export function staleText(stale: StaleVersion[]): string {
  const what = stale.map((s) =>
    s.current ? `${s.name} changed since you read it (you had version ${s.version}; it is now ${s.current})` : `${s.name} no longer exists`
  );
  return (
    `Error: stale_version: ${what.join("; ")}. Nothing was changed. Read ${stale.length === 1 ? "it" : "them"} again ` +
    "with read_file, then make the change on what is there now."
  );
}

/**
 * The files of `expected` whose current version is no longer the expected
 * one. Run in the transaction that stores the change (`client`), so that
 * nothing can come between the check and the write.
 */
export async function staleVersions(
  client: Prisma.TransactionClient,
  conversationId: string,
  expected: ExpectedVersion[]
): Promise<StaleVersion[]> {
  const wanted = new Set(expected.map((e) => nameKey(e.name)));
  const rows = await client.messageAttachment.findMany({
    ...versionQuery(conversationId),
    select: { id: true, name: true, deleted: true },
  });
  const newest = new Map<string, { id: string; deleted: boolean }>();
  for (const row of rows) if (wanted.has(nameKey(row.name!))) newest.set(nameKey(row.name!), row);
  const stale: StaleVersion[] = [];
  for (const e of expected) {
    const row = newest.get(nameKey(e.name));
    let current: string | null = null;
    if (row && !row.deleted) {
      const { data } = await client.messageAttachment.findUniqueOrThrow({ where: { id: row.id }, select: { data: true } });
      current = contentVersion(data);
    }
    if (current !== e.version) stale.push({ ...e, current });
  }
  return stale;
}

/** The contents of the files `ids`, read together. */
export async function filesData(ids: string[]): Promise<Map<string, Buffer>> {
  const contents = new Map<string, Buffer>();
  // Limit how much binary data Prisma holds at once when loading a large tree.
  const batchSize = 64;
  for (let i = 0; i < ids.length; i += batchSize) {
    const rows = await prisma.messageAttachment.findMany({
      where: { id: { in: ids.slice(i, i + batchSize) } },
      select: { id: true, data: true },
    });
    for (const row of rows) contents.set(row.id, Buffer.from(row.data));
  }
  return contents;
}

/** Preserve input order and make paths relative to the repository, if any. */
export async function sandboxInputs(files: Pick<FileMetadata, "name" | "id">[], prefix = "") {
  const contents = await filesData(files.map((file) => file.id));
  return files.map((file) => {
    const data = contents.get(file.id);
    if (!data) throw new Error(`Missing sandbox file: ${file.name}`);
    return { path: file.name.slice(prefix.length), data };
  });
}

/** The file's contents. */
export async function fileData(id: string): Promise<Buffer> {
  const row = await prisma.messageAttachment.findUniqueOrThrow({ where: { id }, select: { data: true } });
  return Buffer.from(row.data);
}

/** Stores what converting the file gave, so it is converted only once. */
export async function saveFileText(id: string, text: string | null, info: FileInfo | null) {
  await prisma.messageAttachment.update({
    where: { id },
    data: { text, info: (info ?? undefined) as Prisma.InputJsonValue | undefined },
  });
}

/** A prompt injection scan of a part of an untrusted file's text, as it is remembered with the file. */
export type RememberedScan = { flagged: boolean; score: number; chunk?: string };

/** The key of a remembered scan of a file's whole text: downloads stored before only their start was scanned had one. */
export const WHOLE_TEXT = "all";

/**
 * The remembered scan of the part of the file's text whose SHA-256 is `hash`,
 * if it was scanned; a clean scan of the whole text counts for every part.
 */
export async function rememberedScan(id: string, hash: string): Promise<RememberedScan | null> {
  const row = await prisma.messageAttachment.findUnique({ where: { id }, select: { scans: true } });
  const scans = (row?.scans ?? {}) as Record<string, RememberedScan>;
  return scans[hash] ?? (scans[WHOLE_TEXT]?.flagged === false ? scans[WHOLE_TEXT] : null);
}

/** Remembers the scan of a part of the file's text, by the part's SHA-256. */
export async function rememberScan(id: string, hash: string, scan: RememberedScan) {
  const row = await prisma.messageAttachment.findUnique({ where: { id }, select: { scans: true } });
  const scans = (row?.scans ?? {}) as Record<string, RememberedScan>;
  await prisma.messageAttachment.update({
    where: { id },
    data: { scans: { ...scans, [hash]: scan } as Prisma.InputJsonValue },
  });
}

/**
 * Deletes the file `name` from the conversation's sandbox, with all of its
 * versions. Returns how many versions were deleted (0: there is no such file).
 */
export async function deleteSandboxFile(conversationId: string, name: string): Promise<number> {
  const versions = (await versionMetadata(conversationId)).filter((v) => nameKey(v.name) === nameKey(name));
  if (!versions.length) return 0;
  const { count } = await prisma.messageAttachment.deleteMany({ where: { id: { in: versions.map((v) => v.id) } } });
  return count;
}
