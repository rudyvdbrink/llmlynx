import { FileIcon, GitBranchIcon, GlobeIcon, PackageIcon, RobotIcon, SpannerIcon, TerminalIcon } from "./icons";
import type { ToolIcon } from "@/lib/agentTools";

export function ToolStepIcon({ icon, className }: { icon: ToolIcon; className?: string }) {
  if (icon === "agent") return <RobotIcon className={className} />;
  if (icon === "globe") return <GlobeIcon className={className} />;
  if (icon === "code") return <TerminalIcon className={className} />;
  if (icon === "package") return <PackageIcon className={className} />;
  if (icon === "git") return <GitBranchIcon className={className} />;
  return icon === "file" ? <FileIcon className={className} /> : <SpannerIcon className={className} />;
}
