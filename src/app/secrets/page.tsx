import { redirect } from "next/navigation";
import { getCurrentUser } from "@/server/auth/session";
import { getLastUsedSelection } from "@/server/chat/persistence/conversation";
import { listSecrets } from "@/server/userSecrets";
import SecretsClient from "./SecretsClient";

// Server component: protect the Secrets page and load the user's secrets
export default async function SecretsPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/login");
  }
  const [secrets, selection] = await Promise.all([listSecrets(user.id), getLastUsedSelection(user.id)]);
  return <SecretsClient user={user} initialSelection={selection} initialSecrets={secrets} />;
}
