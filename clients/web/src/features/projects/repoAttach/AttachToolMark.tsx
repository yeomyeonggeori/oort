import { SquareTerminal } from "lucide-react";
import type { DevTool } from "@momo/core/features/auth/devAccess";
import { AI_CONNECT_ROW_COPY } from "@momo/core/features/onboarding/aiConnect";
import { ToolMarkGraphic } from "@/features/aiHub/tools/toolCardParts";
import { resolveToolLogo } from "@/features/aiHub/tools/toolLogoCatalog";
import { useFormatMessage } from "@/i18n/useFormatMessage";

const LOGO: Partial<Record<DevTool, string>> = { claude_code: "claude", codex: "codex", grok_build: "grok", antigravity: "antigravity" };

/** 도구의 공식 표식. 글자 없는 표식이 없는 도구(Codex)는 앱의 다른 자리와 같은 글자다. */
export function AttachToolMark({ tool }: { tool: DevTool }) {
  const formatMessage = useFormatMessage();
  const logo = resolveToolLogo(LOGO[tool]);
  return (
    <span aria-hidden="true" className="attach-mark">
      {logo ? <ToolMarkGraphic tool={LOGO[tool]!} logo={logo} /> : tool === "codex" ? formatMessage(AI_CONNECT_ROW_COPY.codex.markKey) : <SquareTerminal />}
    </span>
  );
}
