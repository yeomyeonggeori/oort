import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BookOpen, Terminal } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { HARNESS_LABEL, aiHubSection } from "@momo/core/features/ai/aiHubModel";
import type { AiMemoryStatusVerdict } from "@momo/core/features/ai/aiHubMemoryModel";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { StatusChip } from "@/design/ui/status-chip";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CallComettoBand } from "@/features/defaultIdentity/CallComettoBand";
import { useCallCometto } from "@/features/defaultIdentity/useCallCometto";
import { judgeAiHubAttention } from "./aiHubAttentionModel";
import { HARNESS_BY_PROBE } from "./aiHubOverviewModel";
import { useOverviewToolsInput } from "./useOverviewTools";

// Reading this as: AI hub overview "needs attention" card for internal team users on web+Tauri,
// density 6/10, motion 0/10.

/**
 * AI 개요 맨 위 「챙길 것」 카드 (시안 10 H2 추천 가).
 *
 * 카드 머리(이름 + 챙길 것 수 칩) 아래에 안내 띠(관리 화면 부품 `InlineBanner variant="band"`)가 줄마다 하나씩
 * 선다. 줄이 0이면 아무것도 그리지 않는다. 띠의 행동은 작은 보조 단추다(화면의 주 단추는 머리의 하나뿐).
 *
 * 읽는 것: 「기억」 탭의 판정(라우트가 넘김 — 탭의 점과 같은 값), 운영자 확인(개요와 같은 쿼리 키라 새 요청 0),
 * 이 기기의 내 도구 감지(개요의 「내 도구」 카드와 같은 쿼리), 명부(코메토가 없는 곳의 관리자에게 「코메토 부르기」 한 줄, #8182).
 */
export function AiHubAttentionCard({
  memoryVerdict,
}: {
  memoryVerdict: Pick<AiMemoryStatusVerdict, "summaryPaused"> | null;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const tools = useOverviewToolsInput();
  const providerLink = useQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
  });
  const rows = judgeAiHubAttention({
    memory: memoryVerdict,
    isOperator: providerLink.isSuccess,
    tools,
  });
  const call = useCallCometto({ onAttach: () => navigate(aiHubSection("teamKeys").path) }) ?? null;
  if (rows.length === 0 && call === null) return null;
  // 끝난 부르기는 할 일이 아니다. 결과만 읽힌다.
  const todo = rows.length + (call !== null && (call.kind !== "done" || call.action !== null) ? 1 : 0);
  const headingId = "ai-hub-attention-title";
  return (
    <Card
      role="group"
      aria-labelledby={headingId}
      data-testid="ai-hub-attention"
      className="flex min-w-0 flex-col gap-admin-card-gap p-card"
    >
      <CardHead
        icon={<AlertTriangle aria-hidden="true" />}
        title={formatMessage("aiHub.attention.title")}
        titleId={headingId}
        chip={
          todo > 0 ? (
            <StatusChip tone="warn" numeric testId="ai-hub-attention-count">
              {todo}
            </StatusChip>
          ) : undefined
        }
      />
      {call !== null && <CallComettoBand call={call} />}
      {rows.map((row) =>
        row.kind === "summaryUnset" ? (
          <InlineBanner
            key="summaryUnset"
            variant="band"
            tone="warn"
            icon={<BookOpen aria-hidden="true" />}
            message={formatMessage("aiHub.attention.summaryUnsetTitle")}
            detail={formatMessage("aiHub.attention.summaryUnsetDetail")}
            actionLabel={
              row.action === "pickAi" ? formatMessage("aiHub.memory.bannerPickAi") : undefined
            }
            onAction={
              row.action === "pickAi"
                ? () => {
                    navigate(aiHubSection("teamKeys").path);
                  }
                : undefined
            }
            testId="ai-hub-attention-summary"
          />
        ) : (
          <InlineBanner
            key={`tool-${row.tool}`}
            variant="band"
            tone="neutral"
            icon={<Terminal aria-hidden="true" />}
            message={formatMessage("aiHub.attention.toolLoginExpired", {
              tool: HARNESS_LABEL[HARNESS_BY_PROBE[row.tool]],
            })}
            detail={formatMessage("aiHub.attention.toolLoginDetail")}
            actionLabel={formatMessage("aiHub.overview.nudgeAction")}
            onAction={() => {
              navigate(aiHubSection("accounts").path);
            }}
            testId={`ai-hub-attention-tool-${row.tool}`}
          />
        )
      )}
    </Card>
  );
}
