import { ChevronRight, Lock, Plus } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/design/ui/button";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { ExternalAgentLocked } from "./personalRegistration";

// =============================================================================
// 잠긴 입구 한 줄 (시안 E-6a · E-6a2 · E-6f). 꼴은 2판 X-6e와 「에이전트 만들기」 창의 잠긴 카드 그대로다:
// 흐린 이름 · 자물쇠 · 까닭 한 줄. 잠긴 줄은 누를 것이 없어 단추가 아니다. 소유자 · 관리자에게만 같은 줄에
// 「켜는 자리로 가기」가 붙고, 그 단추는 공간 설정의 스위치(설정 › 워크스페이스)로 간다. 줄 아래에 팀 연결의
// 자리를 알리는 한 줄이 선다(E-6a2). 입구 조각은 `useExternalAgentEntry`가 「잠김」이라고 답할 때 이 줄을 세운다.
// =============================================================================

/** 채널에서 여는 입구(멤버 추가 창)는 `channel`, 나머지(멘션 · 새 대화 · 명령)는 `me`. */
export type LockedRowPlace = "channel" | "me";

const TITLE = { channel: "hostedAgents.entry.channelTitle", me: "hostedAgents.entry.title" } as const;
const DETAIL = { channel: "hostedAgents.entry.channelDetail", me: "hostedAgents.entry.detail" } as const;

export function ExternalAgentLockedRow({ entry, place }: { entry: ExternalAgentLocked; place: LockedRowPlace }) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const admin = entry.actionKey !== null;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="external-agent-entry-locked" data-place={place}>
      <div className="flex min-w-0 items-start gap-3 rounded-lg px-3 py-2">
        <span
          aria-hidden="true"
          className="flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink-muted [&_svg]:size-4"
        >
          <Plus />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="break-keep text-body font-semibold text-ink-muted">{formatMessage(TITLE[place])}</span>
            <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />
          </span>
          <span className="break-keep text-meta text-ink-muted">{formatMessage(DETAIL[place])}</span>
          <span className="break-keep text-meta text-ink" data-testid="external-agent-entry-locked-reason">
            {formatMessage(entry.reasonKey)}
          </span>
          {entry.actionKey !== null && (
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                data-testid="external-agent-entry-settings"
                // 경로는 객체로 건넨다: 한 줄 문자열 경로는 직접 문구 장부가 문장으로 센다.
                onClick={() => navigate({ pathname: "/settings", search: "?section=workspace" })}
              >
                {formatMessage(entry.actionKey)}
                <ChevronRight aria-hidden="true" />
              </Button>
              <PermissionIndicator scope="workspaceAdmin" />
            </span>
          )}
        </div>
      </div>
      {admin && (
        <p className="break-keep px-3 text-meta text-ink-muted" data-testid="external-agent-entry-team-hint">
          {formatMessage("hostedAgents.entry.teamHint")}
        </p>
      )}
    </div>
  );
}
