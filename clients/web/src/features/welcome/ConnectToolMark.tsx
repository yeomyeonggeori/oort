import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { ToolMarkGraphic } from "@/features/aiHub/tools/toolCardParts";
import { resolveToolLogo } from "@/features/aiHub/tools/toolLogoCatalog";

/** 도구의 공식 표식. 이미 둥근 판을 가진 그림(Codex)은 판의 여백만큼 크게 앉힌다. */
export function ConnectToolMark({ harness, size = "large" }: { harness: LocalHarnessId; size?: "large" | "small" }) {
  const logo = resolveToolLogo(harness);
  return (
    <span aria-hidden="true" className="connect-mark" data-size={size} data-plated={logo?.plated ? "" : undefined}>
      {logo && <ToolMarkGraphic tool={harness} logo={logo} />}
    </span>
  );
}
