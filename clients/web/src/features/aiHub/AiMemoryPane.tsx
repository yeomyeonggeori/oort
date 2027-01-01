import { useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { Link } from "react-router-dom";
import { ApiError } from "@momo/core/lib/api";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import {
  AI_MEMORY_WHAT_IS_REMEMBERED_KEYS,
  formatAiMemorySummaryAi,
  judgeAiMemoryStatus,
} from "@momo/core/features/ai/aiHubMemoryModel";
import {
  isSurfaceProvided,
  serverSaysAbsent,
} from "@momo/core/features/capabilities/serverSurfaces";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import { cn } from "@/design/lib/cn";
import { Button, buttonVariants } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Card } from "@/design/ui/card";
import { CHIP_CLASS } from "@/features/common/chip";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { MemoryByChannel } from "@/features/memory/MemoryByChannel";
import { useMemoryNotice } from "@/features/memory/useMemory";
import { useFormatMessage } from "@/i18n/useFormatMessage";

const CHIP_TONE = { ok: "bg-ok-soft text-ok", warn: "bg-warn-soft text-warn" } as const;

// Reading this as: AI hub memory tab (status and entry doors) for internal team users on
// web+Tauri, density 6/10, motion 1/10.

// =============================================================================
// AI 화면 「기억」 탭 (`/ai/memory`, ADR-0196 D12 증보 · ADR-0198 증보 3, 시안 10 H5).
//
// 팀 기억의 지금 상태(켜짐 · 멈춤 · 꺼짐, 요약 AI 비어 있으면 「요약 쉬는 중」) 한 장 아래에 채널별 기억이 바로 선다(시안 10b H14, #8100).
// 기억 보기(`/memory`)와 설정 › 기억(`/settings?section=memory`)으로 한 번에 건너간다.
// 스위치 · 팀 고지 · 초기화는 설정 › 기억에 그대로 두고 이 화면으로 옮기지 않는다.
//
// 권한 경계:
// - 팀 고지(`GET /v1/workspaces/{ws}/memory/notice`)는 활성 사람 멤버 누구나 읽는다.
// - 서버 운영자 여부는 이웃 구획(`AiTeamKeysPane`)과 같은 `GET /v1/provider/link` 200으로
//   판정하며(fail-closed), 운영자가 아닌 멤버에게는 「AI 고르기」 단추와 키 · 모델 값을
//   일절 노출하지 않는다.
// =============================================================================

export interface AiMemoryPaneProps {
  offline: boolean;
  workspaceId: string;
  /** 로그인 멤버. 계정이 바뀌면 받아 둔 주제를 버리는 열쇠다. */
  memberId: string;
  grantsPath?: string;
}

export function AiMemoryPane({ offline, workspaceId, memberId, grantsPath }: AiMemoryPaneProps) {
  const formatMessage = useFormatMessage();
  const provided = isSurfaceProvided("teamMemory");
  const notice = useMemoryNotice(workspaceId, provided);
  const providerLink = useQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
  });
  const isOperator = providerLink.isSuccess;

  if (!provided || serverSaysAbsent(notice.error)) {
    return null;
  }

  if (notice.isPending) {
    return (
      <div className="flex min-w-0 flex-col gap-4" data-testid="ai-hub-pane-memory">
        <Card className="flex min-w-0 flex-col gap-4 p-6">
          <h2 className="text-title font-semibold text-ink">
            {formatMessage("aiHub.tabs.memory")}
          </h2>
          <Skeleton ready={false} rows={4} />
        </Card>
      </div>
    );
  }

  if (notice.isError || !notice.data) {
    const forbidden = notice.error instanceof ApiError && notice.error.status === 403;
    return (
      <div className="flex min-w-0 flex-col gap-4" data-testid="ai-hub-pane-memory">
        <Card className="flex min-w-0 flex-col gap-3 p-6">
          <h2 className="text-title font-semibold text-ink">
            {formatMessage("aiHub.tabs.memory")}
          </h2>
          {forbidden ? (
            <p
              role="status"
              className="break-keep text-body text-ink-muted"
              data-testid="ai-memory-forbidden"
            >
              {formatMessage("aiHub.memory.errorForbidden")}
            </p>
          ) : (
            <InlineBanner
              tone="error"
              message={formatMessage("aiHub.memory.errorLoadFailed")}
              actionLabel={formatMessage("aiHub.memory.errorRetry")}
              onAction={() => void notice.refetch()}
              separator={false}
              className="px-0"
              testId="ai-memory-load-error"
            />
          )}
        </Card>
      </div>
    );
  }

  const verdict = judgeAiMemoryStatus(notice.data);
  const summaryAiText = formatAiMemorySummaryAi(notice.data.summary, isOperator, formatMessage);

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="ai-hub-pane-memory">
      {offline ? (
        <InlineBanner
          tone="neutral"
          message={formatMessage("aiHub.memory.offlineCached")}
          separator={false}
          className="rounded-md"
          testId="ai-memory-offline"
        />
      ) : null}

      {verdict.showSummaryBanner && verdict.summaryBannerKey !== null ? (
        <div
          role="status"
          data-testid="ai-memory-summary-banner"
          className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-md bg-warn-soft px-4 py-3 text-body text-ink"
        >
          <div className="flex min-h-control min-w-0 grow basis-pane-sm items-center">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle aria-hidden="true" className="mt-1 size-4 shrink-0 text-warn" />
              <p className="min-w-0 break-keep text-body text-ink">
                {formatMessage(verdict.summaryBannerKey)}
              </p>
            </div>
          </div>
          {isOperator ? (
            <Button
              asChild
              variant="secondary"
              size="sm"
              className="shrink-0"
              data-testid="ai-memory-pick-ai"
            >
              <Link to={aiHubSection("teamKeys").path}>
                {formatMessage("aiHub.memory.bannerPickAi")}
              </Link>
            </Button>
          ) : providerLink.isPending ? (
            <span
              aria-hidden="true"
              data-testid="ai-memory-pick-ai-slot"
              className={cn(
                buttonVariants({ variant: "secondary", size: "sm" }),
                "invisible pointer-events-none shrink-0 select-none"
              )}
            >
              {formatMessage("aiHub.memory.bannerPickAi")}
            </span>
          ) : null}
        </div>
      ) : null}

      <Card className="flex min-w-0 flex-col gap-4 p-6">
        <div
          className="flex min-w-0 flex-wrap items-center justify-between gap-4"
          data-testid="ai-memory-head"
        >
          <div className="flex min-w-0 grow basis-pane-sm flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="text-title font-semibold text-ink">
                {formatMessage("aiHub.tabs.memory")}
              </h2>
              <ul
                className="flex flex-wrap items-center gap-2"
                aria-label={formatMessage("aiHub.memory.statusChipsLabel")}
                data-testid="ai-memory-chips"
              >
                {verdict.chips.map((chip) => (
                  <li
                    key={chip.kind}
                    data-memory-chip={chip.kind}
                    className={
                      // 「꺼짐」은 그릇 없는 글자다(#8108). 뜻이 있는 색에만 그릇이 선다.
                      chip.tone === "neutral" ? "text-meta text-ink-muted" : cn(CHIP_CLASS, CHIP_TONE[chip.tone])
                    }
                  >
                    {formatMessage(chip.labelKey)}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <ButtonRow
            className="min-w-0 max-w-full shrink-0"
            data-testid="ai-memory-actions"
          >
            <Button asChild size="default" data-testid="ai-memory-open-browser">
              <Link to="/memory">{formatMessage("aiHub.memory.actionViewMemory")}</Link>
            </Button>
            {grantsPath && (
              <Button asChild variant="secondary">
                <Link to={grantsPath}>{formatMessage("memoryGrantsAdmin.page.title")}</Link>
              </Button>
            )}
            <Button
              asChild
              variant="secondary"
              size="default"
              data-testid="ai-memory-open-settings"
            >
              <Link to="/settings?section=memory">
                {formatMessage("aiHub.memory.actionOpenSettings")}
              </Link>
            </Button>
          </ButtonRow>
        </div>

        <dl
          className="flex min-w-0 flex-col gap-1 border-t border-line pt-4 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
          data-testid="ai-memory-summary-ai-row"
        >
          <dt className="shrink-0 text-body text-ink-muted">
            {formatMessage("aiHub.memory.summaryAiLabel")}
          </dt>
          <dd
            className="min-w-0 break-keep text-body font-semibold text-ink sm:text-right"
            data-testid="ai-memory-summary-ai"
          >
            {summaryAiText}
          </dd>
        </dl>
      </Card>

      {/* 탭을 열면 바로 채널별 기억이다(#8100). 무엇이 기억되는지는 아직 아무것도 없을 때만 말한다. */}
      <MemoryByChannel
        workspaceId={workspaceId}
        memberId={memberId}
        empty={
          <Card className="flex min-w-0 flex-col gap-2 p-6" data-testid="ai-memory-what-section">
            <h3 className="text-body font-semibold text-ink">{formatMessage("memory.browser.empty")}</h3>
            <ul className="flex list-disc flex-col gap-2 pl-4 marker:text-ink-muted" data-testid="ai-memory-what-list">
              {AI_MEMORY_WHAT_IS_REMEMBERED_KEYS.map((key) => (
                <li key={key} className="break-keep text-body text-ink-muted">
                  {formatMessage(key)}
                </li>
              ))}
            </ul>
          </Card>
        }
      />
    </div>
  );
}
