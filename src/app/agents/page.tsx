import { redirect } from "next/navigation";
import { getCurrentUser } from "@/server/auth/session";
import { getLastUsedSelection } from "@/server/chat/persistence/conversation";
import AgentsClient from "./AgentsClient";

// Server component: protect the Agents page
// ?agent=<id> opens that agent, such as when the user comes back from the skills page
export default async function AgentsPage({ searchParams }: { searchParams: Promise<{ agent?: string | string[] }> }) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/login");
  }
  const { agent } = await searchParams;
  return (
    <AgentsClient
      initialUser={user}
      initialSelection={await getLastUsedSelection(user.id)}
      initialAgentId={typeof agent === "string" && agent ? agent : null}
    />
  );
}
