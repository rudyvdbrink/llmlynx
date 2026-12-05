import { NextResponse } from "next/server";
import { isUniqueConstraintError } from "@/server/db/prisma";
import { getCurrentUser } from "@/server/auth/session";
import { jsonError, optionalString, readJsonObject } from "@/server/http";
import { SecretsKeyError } from "@/server/secrets";
import {
  countSecrets,
  createSecret,
  descriptionError,
  DUPLICATE_HANDLE_MESSAGE,
  handleError,
  listSecrets,
  MAX_SECRETS,
  valueError,
} from "@/server/userSecrets";

// GET /api/secrets -> the current user's secrets, without their values
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  return NextResponse.json({ secrets: await listSecrets(user.id) }, { headers: { "Cache-Control": "no-store" } });
}

// POST /api/secrets -> save a new secret
// body: { handle: string, description?: string, value: string }
// The value is kept exactly as given and never returned. Responds with the secrets.
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Unauthorized", 401);

  const body = await readJsonObject(req);
  const handle = (optionalString(body.handle) ?? "").trim();
  const description = (optionalString(body.description) ?? "").trim();
  const value = optionalString(body.value) ?? "";
  const error = handleError(handle) ?? descriptionError(description) ?? valueError(value);
  if (error) return jsonError(error, 400);
  if ((await countSecrets(user.id)) >= MAX_SECRETS) return jsonError(`You can have at most ${MAX_SECRETS} secrets`, 400);

  try {
    await createSecret(user.id, { handle, description, value });
  } catch (err) {
    if (isUniqueConstraintError(err)) return jsonError(DUPLICATE_HANDLE_MESSAGE, 409);
    if (err instanceof SecretsKeyError) return jsonError(`The server cannot store secrets: ${err.message}`, 500);
    return jsonError("Failed to save the secret", 500);
  }
  return NextResponse.json({ secrets: await listSecrets(user.id) }, { status: 201 });
}
