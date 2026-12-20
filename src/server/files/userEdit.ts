// Changes the user makes to a file of a chat's sandbox in the sandbox panel's
// editor. Each one is stored as a new version of the file, as the file tools
// store theirs, so the history keeps the version before it. The version goes
// with a system step of its own ({ fileEdit }), which neither the chat view
// nor the model's view of the conversation shows: the model finds the new
// version in its working memory, marked as changed since it read the file,
// and an edit of its own that names the old version is refused.

import { prisma } from "@/server/db/prisma";
import { nextPosition } from "@/server/chat/persistence/conversation";
import { roomError } from "@/server/sandbox/room";
import { callMcpTool } from "@/server/tools/mcp";
import { baseName, editModeOf, MAX_FILE_BYTES } from "@/lib/files";
import { filesServer, serverError } from "./convert";
import { isUtf8Text } from "./source";
import { currentFiles, fileData, fileHistories, isUntrusted } from "./store";

const EDIT_TIMEOUT_MS = 120_000;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
// Most cells one save sets
export const MAX_EDITED_CELLS = 20_000;

/**
 * A change of the file `path`, made to its version `from`: its whole new text
 * (`content`, for a text, CSV or TSV file), or the cells to set (`cells`, for
 * an Excel workbook; null clears one). `expect` is the version that was the
 * newest when the editing began: when the file has a newer one now, nothing
 * is stored. null stores it over whatever is newest.
 */
export type UserEdit = {
  path: string;
  from: string;
  expect: string | null;
  content?: string;
  cells?: { cell: string; value: string | null }[];
};

export type UserEditOutcome =
  | { id: string; unchanged?: true; note?: string }
  | { error: string; status: number; current?: string };

/** Line breaks as the file had them: a textarea gives \n only. */
function withLineBreaksOf(source: string, text: string): string {
  return source.includes("\r\n") && !text.includes("\r") ? text.replace(/\n/g, "\r\n") : text;
}

/** Stores the user's change of a file of the conversation's sandbox as its new version. */
export async function saveUserEdit(conversationId: string, edit: UserEdit, signal: AbortSignal): Promise<UserEditOutcome> {
  const versions = (await fileHistories(conversationId)).get(edit.path.toLowerCase());
  const newest = versions?.[versions.length - 1];
  if (!versions || !newest || newest.deleted) return { error: "The file is no longer in the sandbox.", status: 404 };
  const source = versions.find((v) => v.id === edit.from && !v.deleted);
  if (!source) return { error: "That version of the file is gone.", status: 404 };
  if (edit.expect && newest.id !== edit.expect) {
    return { error: "The file changed since you began editing it.", status: 409, current: newest.id };
  }

  const mode = editModeOf(newest.name);
  const original = await fileData(source.id);
  let data: Buffer<ArrayBuffer>;
  let note: string | undefined;
  if (typeof edit.content === "string") {
    if (mode !== "text" && mode !== "table") return { error: "This file cannot be edited as text.", status: 415 };
    if (!isUtf8Text(original)) return { error: "This file is not UTF-8 text, so it cannot be edited here.", status: 415 };
    const bom = original.subarray(0, 3).equals(BOM) ? BOM : Buffer.alloc(0);
    data = Buffer.concat([bom, Buffer.from(withLineBreaksOf(original.toString("utf8"), edit.content), "utf8")]);
  } else if (edit.cells) {
    if (mode !== "sheet") return { error: "Only Excel (.xlsx) files have cells to set.", status: 415 };
    if (!edit.cells.length) return { id: newest.id, unchanged: true };
    const out = await callMcpTool(
      filesServer(),
      "files_edit",
      { name: baseName(newest.name), data: original.toString("base64"), edits: [], cells: edit.cells },
      { signal, timeoutMs: EDIT_TIMEOUT_MS }
    );
    if (out.isError || !out.files[0]) return { error: serverError(out.text) || "The workbook could not be changed.", status: 422 };
    data = Buffer.from(out.files[0].data, "base64");
    if (/charts and pictures could not be kept/i.test(out.text)) note = "The workbook's charts and pictures could not be kept.";
  } else {
    return { error: "content or cells is required.", status: 400 };
  }

  if (data.equals(await fileData(newest.id))) return { id: newest.id, unchanged: true };
  if (data.length > MAX_FILE_BYTES) return { error: "The file would be larger than 20 MB.", status: 413 };
  const full = roomError(await currentFiles(conversationId), [{ name: newest.name, size: data.length }]);
  if (full) return { error: `Not saved: ${full}`, status: 413 };

  // A version made from a file of code or the internet stays untrusted, as one the model edits does
  const origin = isUntrusted(source) ? source.origin : "user";
  return prisma.$transaction(async (tx) => {
    if (edit.expect) {
      // Nothing came between the check above and this write
      const rows = await tx.messageAttachment.findMany({
        where: { message: { conversationId }, name: { not: null }, parentId: null },
        orderBy: [{ message: { position: "asc" } }, { createdAt: "asc" }],
        select: { id: true, name: true },
      });
      const current = rows.filter((r) => r.name!.toLowerCase() === newest.name.toLowerCase()).pop();
      if (current?.id !== edit.expect) {
        return { error: "The file changed since you began editing it.", status: 409, current: current?.id };
      }
    }
    const message = await tx.message.create({
      data: {
        conversationId,
        position: await nextPosition(tx, conversationId),
        role: "system",
        content: "",
        metadata: { fileEdit: { path: newest.name } },
        attachments: {
          create: { name: newest.name, mimeType: source.mimeType, data, size: data.length, origin },
        },
      },
      select: { attachments: { select: { id: true } } },
    });
    return { id: message.attachments[0].id, ...(note ? { note } : {}) };
  });
}
