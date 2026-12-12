// The flagged text a user judged by hand (the InjectionLabel model), kept to
// fine-tune the guard on later. It holds the text itself, without the user's
// secrets, so it is kept apart from the audit log, which holds no content.

import type { Prisma } from "@prisma/client";
import type { StepSecurity } from "@/lib/types";
import { userRedactor } from "@/server/userSecrets";

/**
 * The InjectionLabel row for the text flagged in the tool step `stepId`,
 * which `userId` marked a false positive of the guard. Null without a flagged
 * text (`security.chunk`): there is nothing to keep then.
 */
export async function falsePositiveLabel({
  userId,
  stepId,
  tool,
  security: { chunk, score, source },
}: {
  userId: string;
  stepId?: string;
  tool: string | null;
  security: Pick<StepSecurity, "chunk" | "score" | "source">;
}): Promise<Prisma.InjectionLabelUncheckedCreateInput | null> {
  if (!chunk) return null;
  const redactor = await userRedactor(userId);
  return {
    userId,
    label: "false_positive",
    text: redactor.text(chunk),
    score,
    tool,
    source: source === undefined ? null : redactor.text(source),
    stepId,
  };
}
