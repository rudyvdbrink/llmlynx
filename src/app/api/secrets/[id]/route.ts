import { NextResponse } from "next/server";
import { isUniqueConstraintError } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError, readJsonObject } from "@/server/http";
import { SecretsKeyError } from "@/server/secrets";
import {
  deleteSecret,
  descriptionError,
  DUPLICATE_HANDLE_MESSAGE,
  handleError,
  listSecrets,
  updateSecret,
  valueError,
} from "@/server/userSecrets";

type Ctx = { params: Promise<{ id: string }> };

// PATCH /api/secrets/:id -> change a secret's handle, description or value
// body: { handle?: string, description?: string, value?: string }; what is left out stays.
// Responds with the secrets.
export async function PATCH(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const body = await readJsonObject(req);
  const change: { handle?: string; description?: string; value?: string } = {};
  if (typeof body.handle === "string") change.handle = body.handle.trim();
  if (typeof body.description === "string") change.description = body.description.trim();
  if (typeof body.value === "string") change.value = body.value;
  const error =
    (change.handle !== undefined ? handleError(change.handle) : null) ??
    (change.description !== undefined ? descriptionError(change.description) : null) ??
    (change.value !== undefined ? valueError(change.value) : null);
  if (error) return jsonError(error, 400);

  try {
    const updated = await updateSecret(user.id, id, change);
    if (!updated) return jsonError("Not found", 404);
  } catch (err) {
    if (isUniqueConstraintError(err)) return jsonError(DUPLICATE_HANDLE_MESSAGE, 409);
    if (err instanceof SecretsKeyError) return jsonError(`The server cannot store secrets: ${err.message}`, 500);
    return jsonError("Failed to save the secret", 500);
  }
  return NextResponse.json({ secrets: await listSecrets(user.id) });
}

// DELETE /api/secrets/:id -> delete a secret; agents that could use it no longer can. Responds with the secrets.
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  if (!(await deleteSecret(user.id, id))) return jsonError("Not found", 404);
  return NextResponse.json({ secrets: await listSecrets(user.id) });
}
