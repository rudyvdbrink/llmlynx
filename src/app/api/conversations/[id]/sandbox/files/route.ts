import { NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError, readJsonObject } from "@/server/http";
import { deleteSandboxFile } from "@/server/files/store";
import { MAX_EDITED_CELLS, saveUserEdit, type UserEdit } from "@/server/files/userEdit";

type Ctx = { params: Promise<{ id: string }> };

/** Whether the user owns the chat. */
async function ownChat(id: string, userId: string): Promise<boolean> {
  return !!(await prisma.conversation.findFirst({ where: { id, userId }, select: { id: true } }));
}

// DELETE /api/conversations/:id/sandbox/files?path=<path>
// Deletes a file of the chat's sandbox, with all of its versions. Only for
// the user who owns the chat.
export async function DELETE(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);
  if (!(await ownChat(id, user.id))) return jsonError("Not found", 404);

  const path = new URL(req.url).searchParams.get("path")?.trim();
  if (!path) return jsonError("path is required", 400);
  if (!(await deleteSandboxFile(id, path))) return jsonError("Not found", 404);
  return new NextResponse(null, { status: 204 });
}

// PUT /api/conversations/:id/sandbox/files
//   { path, from, expect, content } or { path, from, expect, cells: [{ cell, value }] }
//   -> { id, unchanged?, note? }; 409 { message, current } when the file changed since `expect`
// Stores the user's change of a file of the chat's sandbox as its new version
// (see server/files/userEdit.ts): the whole new text of a text, CSV or TSV
// file, or the cells to set of an Excel workbook ("Sheet1!B3"; null clears
// one), made to the version `from`. `expect` is the newest version when the
// editing began; null stores the change over whatever is newest now. Only for
// the user who owns the chat.
export async function PUT(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);
  if (!(await ownChat(id, user.id))) return jsonError("Not found", 404);

  const body = await readJsonObject(req);
  const { path, from, expect, content, cells } = body;
  if (typeof path !== "string" || !path.trim()) return jsonError("path is required", 400);
  if (typeof from !== "string" || !from) return jsonError("from is required", 400);
  if (expect !== null && typeof expect !== "string") return jsonError("expect must be a version id or null", 400);
  const edit: UserEdit = { path: path.trim(), from, expect };
  if (typeof content === "string") {
    edit.content = content;
  } else if (Array.isArray(cells)) {
    if (cells.length > MAX_EDITED_CELLS) return jsonError(`At most ${MAX_EDITED_CELLS.toLocaleString("en")} cells per save`, 400);
    const valid = cells.every(
      (c) => c && typeof c === "object" && typeof c.cell === "string" && (c.value === null || typeof c.value === "string")
    );
    if (!valid) return jsonError("cells must be a list of { cell, value }", 400);
    edit.cells = (cells as { cell: string; value: string | null }[]).map((c) => ({ cell: c.cell, value: c.value }));
  } else {
    return jsonError("content or cells is required", 400);
  }

  const outcome = await saveUserEdit(id, edit, req.signal);
  if ("error" in outcome) {
    return NextResponse.json({ message: outcome.error, ...(outcome.current ? { current: outcome.current } : {}) }, { status: outcome.status });
  }
  return NextResponse.json(outcome);
}
