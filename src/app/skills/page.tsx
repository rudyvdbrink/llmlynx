import { redirect } from "next/navigation";
import { getCurrentUser } from "@/server/auth/session";
import { getLastUsedSelection } from "@/server/chat/persistence/conversation";
import { listSkills } from "@/server/skills";
import SkillsClient from "./SkillsClient";

// `agent` is the agent the user came from on the agents page, which the way back opens again;
// `skill` is the skill to open
type Props = { searchParams: Promise<{ agent?: string | string[]; skill?: string | string[] }> };

// Server component: protect the Skills page and load the user's skills
export default async function SkillsPage({ searchParams }: Props) {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/login");
  }
  const [{ agent, skill }, skills, selection] = await Promise.all([searchParams, listSkills(user.id), getLastUsedSelection(user.id)]);
  return (
    <SkillsClient
      initialUser={user}
      initialSelection={selection}
      initialSkills={skills}
      initialSkillId={typeof skill === "string" && skill ? skill : null}
      backHref={typeof agent === "string" && agent ? `/agents?agent=${encodeURIComponent(agent)}` : "/agents"}
    />
  );
}
