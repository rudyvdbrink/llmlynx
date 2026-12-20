// Runs once when the server starts, before it handles requests.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { hashPlainRecoveryCodes } = await import("@/server/auth/recovery");
  const count = await hashPlainRecoveryCodes();
  if (count > 0) console.log(`Hashed ${count} recovery code(s) that were stored in plain text.`);

  const { secretsKeyProblem } = await import("@/server/secrets");
  const problem = secretsKeyProblem();
  if (problem) console.warn(`${problem}. Users cannot save or use OpenAI and OpenRouter API keys until it is fixed.`);

  const { setupWarnings } = await import("@/server/security/config");
  for (const warning of setupWarnings()) console.warn(`Security: ${warning}`);

  // Messages that waited for a reply when the server stopped, such as for an update, are sent now:
  // that reply was cut off (see server/chat/runtime/queue.ts)
  const { drainAll } = await import("@/server/chat/runtime/send");
  const timer = setTimeout(() => {
    drainAll().catch((err) => console.error(`Sending the queued messages failed: ${(err as Error)?.message || err}`));
  }, 5_000);
  timer.unref?.();
}
