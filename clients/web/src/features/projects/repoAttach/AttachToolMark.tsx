import { SquareTerminal } from "lucide-react";
import type { DevTool } from "@momo/core/features/auth/devAccess";
import { ToolMarkGraphic } from "@/features/aiHub/tools/toolCardParts";
import { resolveToolLogo } from "@/features/aiHub/tools/toolLogoCatalog";

const LOGO: Partial<Record<DevTool, string>> = { claude_code: "claude", codex: "codex", grok_build: "grok", antigravity: "antigravity" };

/** 도구의 공식 표식. 표식이 없는 도구는 터미널 아이콘이다. */
export function AttachToolMark({ tool }: { tool: DevTool }) {
  const logo = resolveToolLogo(LOGO[tool]);
  return (
    <span aria-hidden="true" className="attach-mark">
      {logo ? <ToolMarkGraphic tool={LOGO[tool]!} logo={logo} /> : <SquareTerminal />}
    </span>
  );
}
