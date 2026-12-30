import type { MutableRefObject } from "react";
import { useNavigate } from "react-router-dom";
import { Check, Lock, Settings, Users } from "lucide-react";
import {
  agentInviteScopeChoice,
  type AgentInviteClassification,
  type AgentInviteScopeChoice,
} from "@momo/core/features/hostedAgents/agentInvite";
import type { VerifiedAgentBrandBadge } from "@momo/core/features/hostedAgents/brand";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedWorkspaceQuery } from "./hostedCredentialScope";
import { useMyExternalRegistration } from "./personalRegistration";

/** 워크스페이스 설정의 「나만」 외부 에이전트 연결 스위치가 사는 경로(`MemberRegistrationSetting`). */
export const WORKSPACE_REGISTRATION_SETTINGS_PATH = "/settings?section=workspace&focus=member-registration";

/**
 * Router 안에 있을 때만 `useNavigate`를 꺼낸다. Router 없이 창만 띄우는 단위 시험에서도 안전하다.
 */
export function RouterNavigateCapture({
  navRef,
}: {
  navRef: MutableRefObject<ReturnType<typeof useNavigate> | null>;
}) {
  navRef.current = useNavigate();
  return null;
}

/**
 * 초대 · 닷츠 창에 「누가 부르나요」 한 줄을 세울지와 「나만」 줄의 잠금 상태(ADR-0162 증보 18).
 * 서버 능력 칸(`workspace.agentInviteClassifications`)에 `"personal"`이 있을 때만 `canRegister`를 읽는다.
 */
export function useInviteScopeChoice(enabled: boolean): AgentInviteScopeChoice {
  const { workspaceId } = useSession();
  const workspace = useGuardedCachedQuery({ ...hostedWorkspaceQuery(workspaceId), enabled }).data;
  const classifications = workspace?.agentInviteClassifications;
  const serverSupportsPersonal = Array.isArray(classifications) && classifications.includes("personal");
  const canRegister = useMyExternalRegistration(enabled && serverSupportsPersonal);
  return agentInviteScopeChoice({
    classifications: enabled ? classifications : undefined,
    canRegister,
  });
}

/** 고른 제품 가운데 이 서버가 받는 것만 요청에 싣는다(ADR-0193 D28). 칸을 모르는 옛 서버는 초대를 통째로 거절한다. */
export function useSendableProduct(product: VerifiedAgentBrandBadge | undefined): VerifiedAgentBrandBadge | undefined {
  const { workspaceId } = useSession();
  const known = useGuardedCachedQuery({ ...hostedWorkspaceQuery(workspaceId), enabled: product !== undefined }).data?.hostedAgentProducts;
  return product !== undefined && known?.includes(product) ? product : undefined;
}

/**
 * 채널 줄 · 권한 줄과 같은 꼴의 「누가 부르나요 · 팀 모두 [바꾸기]」 한 줄(#8092).
 * 설명 글은 붙이지 않는다. `canRegister`가 거짓이면 「나만」을 잠그고 공간 설정을 연다.
 */
export function InviteScopeRow({
  scope,
  onChange,
  choice,
  busy,
  onOpenSettings,
  testId = "agent-invite-scope",
}: {
  scope: AgentInviteClassification;
  onChange: (next: AgentInviteClassification) => void;
  choice: AgentInviteScopeChoice;
  busy: boolean;
  onOpenSettings: (() => void) | null;
  testId?: string;
}) {
  const formatMessage = useFormatMessage();
  const scopeLabel = formatMessage(
    scope === "personal" ? "hostedAgents.invite.scopePersonal" : "hostedAgents.invite.scopeTeam"
  );
  return (
    <div className="flex items-center gap-3 px-4 py-3" data-testid={testId}>
      <span className="shrink-0 text-ink-muted">
        <Users aria-hidden="true" className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-keep text-body text-ink [overflow-wrap:anywhere]">
          {formatMessage("hostedAgents.invite.scopeRow", { scope: scopeLabel })}
        </p>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={formatMessage("hostedAgents.invite.scopeChangeAria")}
            data-testid={`${testId}-change`}
          >
            {formatMessage("hostedAgents.invite.channelChange")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-menu-available">
          <DropdownMenuRadioGroup
            value={scope}
            onValueChange={(next) => {
              if (busy) return;
              if (next === "personal" && !choice.personalEnabled) return;
              onChange(next as AgentInviteClassification);
            }}
          >
            <DropdownMenuRadioItem value="team" data-testid={`${testId}-team`}>
              <span className="min-w-0 flex-1">{formatMessage("hostedAgents.invite.scopeTeam")}</span>
              {scope === "team" && <Check aria-hidden="true" className="size-4 shrink-0" />}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="personal"
              disabled={!choice.personalEnabled}
              data-testid={`${testId}-personal`}
            >
              {!choice.personalEnabled && <Lock aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />}
              <span className="min-w-0 flex-1">{formatMessage("hostedAgents.invite.scopePersonal")}</span>
              {scope === "personal" && <Check aria-hidden="true" className="size-4 shrink-0" />}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          {choice.personalLocked && onOpenSettings !== null && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onOpenSettings} data-testid={`${testId}-settings`}>
                <Settings aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                <span>{formatMessage("hostedAgents.invite.scopeEnableInSettings")}</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
