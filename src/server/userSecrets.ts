// The user's secrets (see the UserSecret model): values agents fill into web
// pages by a handle (load_secret) without ever seeing them, such as a login.
// Values are encrypted like API keys and never leave the server, except to the
// browser container that types them and covers them in screenshots. Wherever
// a value would show to a model or in the chat, it is replaced (see redact.ts).

import crypto from "node:crypto";
import { prisma } from "@/server/db/prisma";
import { decryptSecret, encryptSecret } from "@/server/secrets";
import { createRedactor, type Redactor, type SecretValue } from "@/server/redact";
import type { SecretSummary } from "@/lib/types";

export const MAX_HANDLE_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1000;
export const MAX_VALUE_LENGTH = 10_000;
// Most secrets per user
export const MAX_SECRETS = 100;

const HANDLE = /^[A-Za-z][A-Za-z0-9_]*$/;

// A stored value only decrypts for the user and the secret it was saved for
const valueContext = (userId: string, id: string) => `${userId}:secret:${id}`;

/** Returns an error message for an unusable (already trimmed) handle, or null. */
export function handleError(handle: string): string | null {
  if (!handle) return "A handle is required";
  if (handle.length > MAX_HANDLE_LENGTH) return `Handle too long (max ${MAX_HANDLE_LENGTH})`;
  if (!HANDLE.test(handle)) return "A handle has letters, digits and underscores only, and starts with a letter, such as EMAIL_PASSWORD";
  return null;
}

export function descriptionError(description: string): string | null {
  return description.length > MAX_DESCRIPTION_LENGTH ? `Description too long (max ${MAX_DESCRIPTION_LENGTH})` : null;
}

/** Returns an error message for an unusable value, or null. The value is kept exactly as given. */
export function valueError(value: string): string | null {
  if (!value) return "The secret is required";
  if (value.length > MAX_VALUE_LENGTH) return `Secret too long (max ${MAX_VALUE_LENGTH} characters)`;
  return null;
}

export const DUPLICATE_HANDLE_MESSAGE = "You already have a secret with this handle";

const SUMMARY_SELECT = { id: true, handle: true, description: true, createdAt: true, updatedAt: true } as const;

const toSummary = (row: { id: string; handle: string; description: string; createdAt: Date; updatedAt: Date }): SecretSummary => ({
  id: row.id,
  handle: row.handle,
  description: row.description,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The user's secrets without their values, by handle. */
export async function listSecrets(userId: string): Promise<SecretSummary[]> {
  const rows = await prisma.userSecret.findMany({ where: { userId }, orderBy: { handle: "asc" }, select: SUMMARY_SELECT });
  return rows.map(toSummary);
}

export async function countSecrets(userId: string): Promise<number> {
  return prisma.userSecret.count({ where: { userId } });
}

export async function createSecret(userId: string, input: { handle: string; description: string; value: string }): Promise<SecretSummary> {
  const id = crypto.randomUUID();
  const row = await prisma.userSecret.create({
    data: { id, userId, handle: input.handle, description: input.description, valueEncrypted: encryptSecret(input.value, valueContext(userId, id)) },
    select: SUMMARY_SELECT,
  });
  return toSummary(row);
}

/** Changes what is given of the user's secret `id`; null when it is not theirs. */
export async function updateSecret(
  userId: string,
  id: string,
  change: { handle?: string; description?: string; value?: string }
): Promise<SecretSummary | null> {
  const owned = await prisma.userSecret.findFirst({ where: { id, userId }, select: { id: true } });
  if (!owned) return null;
  const row = await prisma.userSecret.update({
    where: { id },
    data: {
      ...(change.handle !== undefined ? { handle: change.handle } : {}),
      ...(change.description !== undefined ? { description: change.description } : {}),
      ...(change.value !== undefined ? { valueEncrypted: encryptSecret(change.value, valueContext(userId, id)) } : {}),
    },
    select: SUMMARY_SELECT,
  });
  return toSummary(row);
}

/** Deletes the user's secret `id`. Agents that were allowed to use it just no longer have it. */
export async function deleteSecret(userId: string, id: string): Promise<boolean> {
  const { count } = await prisma.userSecret.deleteMany({ where: { id, userId } });
  return count > 0;
}

/** The secret ids an agent stores: unique strings, in order. Anything else is left out. */
export function secretIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64))];
}

/** Of `ids`, those of the user's own secrets, in their order. */
export async function ownSecretIds(userId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await prisma.userSecret.findMany({ where: { userId, id: { in: ids } }, select: { id: true } });
  const own = new Set(rows.map((r) => r.id));
  return ids.filter((id) => own.has(id));
}

type Readable = SecretValue & { id: string; description: string };

/** The user's secrets with their values; one that does not decrypt (another SECRETS_KEY) is left out and logged. */
async function readSecrets(userId: string): Promise<Readable[]> {
  const rows = await prisma.userSecret.findMany({ where: { userId }, orderBy: { handle: "asc" } });
  return rows.flatMap((row) => {
    try {
      return [{ id: row.id, handle: row.handle, description: row.description, value: decryptSecret(row.valueEncrypted, valueContext(userId, row.id)) }];
    } catch (err) {
      console.error(`Cannot decrypt the secret ${row.handle} of user ${userId}: ${(err as Error).message}`);
      return [];
    }
  });
}

/** A secret an agent may fill into web pages: what it is told of it, and the value the browser types. */
export type AllowedSecret = { handle: string; description: string; value: string };

/**
 * The secrets of a chat: `redactor` takes all of the user's out of text, `all`
 * is what the browser covers in screenshots and takes out of what it returns,
 * and `allowed` those the chat's agent may fill in.
 */
export type ChatSecrets = { redactor: Redactor; all: SecretValue[]; allowed: AllowedSecret[] };

export const NO_SECRETS: ChatSecrets = { redactor: createRedactor([]), all: [], allowed: [] };

/** The secrets of a chat of the user with an agent that may use the secrets `agentSecrets` (its stored ids); null: a plain chat. */
export async function chatSecrets(userId: string, agentSecrets: unknown): Promise<ChatSecrets> {
  const secrets = await readSecrets(userId);
  if (!secrets.length) return NO_SECRETS;
  const ids = secretIds(agentSecrets);
  return {
    redactor: createRedactor(secrets),
    all: secrets.map(({ handle, value }) => ({ handle, value })),
    allowed: secrets.filter((s) => ids.includes(s.id)).map(({ handle, description, value }) => ({ handle, description, value })),
  };
}

/** What takes all of the user's secrets out of text, such as a conversation the chat view loads. */
export async function userRedactor(userId: string): Promise<Redactor> {
  return createRedactor(await readSecrets(userId));
}
