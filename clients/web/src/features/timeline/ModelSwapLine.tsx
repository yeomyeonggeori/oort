import { useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import { TEAM_AI_QUERY_KEYS } from "@momo/core/features/settings/teamAiStageModel";

/**
 * 다른 모델이나 다른 회사가 답했다는 조용한 한 줄 (#8099). 글은 코어(`modelSwapText`)가 정한다. 설치 운영자에게만 키 화면으로 가는
 * 길이 되고, 운영자인지는 인박스가 이미 받아 둔 답으로만 안다: 줄마다 새로 묻지 않는다.
 */
export function ModelSwapLine({ text }: { text: string }) {
  const client = useQueryClient();
  const operator = useSyncExternalStore(
    (changed) => client.getQueryCache().subscribe(changed),
    () => client.getQueryState(TEAM_AI_QUERY_KEYS.providerLink)?.status === "success"
  );
  return (
    <p className="mt-1 min-w-0 break-keep text-meta text-ink-muted wrap-anywhere" data-testid="model-swap-line">
      {operator ? (
        <Link to={aiHubSection("teamKeys").path} className="press rounded-sm py-1 underline decoration-line-strong underline-offset-2 hover:text-ink focus-visible:focus-ring">
          {text}
        </Link>
      ) : (
        text
      )}
    </p>
  );
}
