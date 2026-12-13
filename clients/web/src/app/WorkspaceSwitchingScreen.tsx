import { useSyncExternalStore } from "react";
import { AlertCircle, Clock, PanelLeft, X } from "lucide-react";
import { desktopShellProps } from "@/app/sidebarPane";
import { IconButton } from "@/design/ui/icon-button";
import {
  requestWorkspaceSwitch,
  type WorkspaceSwitchError,
} from "@/app/workspaceSwitch";
import { Button } from "@/design/ui/button";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { WorkspaceRail } from "@/features/sidebar/WorkspaceRail";
import { useIdleWorkspaceStates } from "@/features/sidebar/useIdleWorkspaceStates";
import { AddWorkspaceOpenContext } from "@/features/workspace/useAddWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { IS_TAURI } from "@/lib/env";
import { getRailAccountsSnapshot, subscribeSession } from "@/lib/session";

const NOOP_ADD_WORKSPACE = () => undefined;

/**
 * 워크스페이스 전환 직후 첫 프레임부터 앞 워크스페이스의 대화·초안·이름을 DOM에서
 * 완전히 걷어 내고 뼈대를 보여 주는 화면 (ADR-0227 D4 · 시안 5 K1 · #6657).
 *
 * 레일은 같은 자리(56px)에 그대로 남아 전환 중에도 다른 타일을 눌러 마지막 선택으로
 * 바꿀 수 있다. 20초를 넘으면 안내 문장과 「이전 워크스페이스로 돌아가기」를 띄운다.
 */
export function WorkspaceSwitchingScreen({
  targetSlot,
  targetLabel,
  slow,
  onReturnPrevious,
}: {
  targetSlot: number;
  targetLabel: string;
  slow: boolean;
  onReturnPrevious: () => void;
}) {
  const formatMessage = useFormatMessage();
  // 전환 중에도 다른 쉬는 타일의 표지는 이어 선다(사이드바와 같은 확인기 하나, #7200). 목적지 타일은 지금 타일이라 표지가 없다.
  const idleStateOf = useIdleWorkspaceStates();
  const railAccounts = useSyncExternalStore(
    subscribeSession,
    getRailAccountsSnapshot,
    getRailAccountsSnapshot
  );
  const targetAccount = railAccounts.accounts.find(
    (account) => account.slot === targetSlot
  );
  const statusText = targetLabel
    ? formatMessage("workspace.switch.loadingNamed", { name: targetLabel })
    : formatMessage("workspace.switch.loading");

  return (
    <div
      data-testid="workspace-switching"
      className="app-shell"
      {...desktopShellProps(IS_TAURI, true)}
    >
      {/* 접기 단추 자리(#7173 · #6657 화면 검수 「묶어서 나중에」 ③): 셸의 상단 줄(`AppTitlebar`)과 같은 부품 · 같은
          크기로 세워 전환 앞뒤에 그 자리가 움직이지 않는다. 전환 중에는 누를 일이 없어 잠그고 줄째 낭독에서 뺀다. */}
      <header className="app-titlebar" aria-hidden="true">
        <IconButton
          size="sm"
          // 줄째 숨긴 자리라 읽히지 않는다. 이름은 지금 언어의 전환 문장을 빌린다(셸의 접기 이름은 아직 사전 밖이다).
          label={statusText}
          tooltip=""
          disabled
          tabIndex={-1}
          data-testid="workspace-switching-sidebar-toggle"
          className="rounded-md text-ink-muted"
        >
          <PanelLeft className="size-4" aria-hidden="true" />
        </IconButton>
      </header>
      <div
        className="sidebar-drawer flex h-full"
        data-testid="workspace-switching-sidebar"
      >
        <AddWorkspaceOpenContext.Provider value={NOOP_ADD_WORKSPACE}>
          <WorkspaceRail
            workspace={{
              name: targetAccount?.workspaceName,
              isPending: !targetAccount?.workspaceName,
              isError: false,
            }}
            workspaceId={targetAccount?.workspaceId ?? ""}
            accounts={railAccounts.accounts}
            currentSlot={railAccounts.currentSlot}
            switchingSlot={targetSlot}
            onSelectSlot={(slot, label, viaKeyboard) => {
              requestWorkspaceSwitch({
                targetSlot: slot,
                targetLabel: label,
                focusTarget: viaKeyboard,
              });
            }}
            active={null}
            idleStateOf={idleStateOf}
          />
        </AddWorkspaceOpenContext.Provider>
        <div
          aria-hidden="true"
          data-testid="workspace-switching-list-skeleton"
          className="sidebar-list flex h-full w-full min-w-0 flex-col"
        >
          <Skeleton ready={false} rows={5} className="p-2" />
          {/* 사용자 줄 자리(#7188): 셸의 프로필 줄과 같은 그릇 · 높이(아바타 32 + 두 줄)로 비워 둔다. 이름 · 글자 0. */}
          <div className="safe-area-bottom mt-auto">
            <div className="flex items-center gap-1 pt-2" data-testid="workspace-switching-profile-slot">
              <span className="sidebar-row tap-target min-w-0 flex-1 py-2">
                <span className="size-8 shrink-0 rounded-full bg-surface-hover" />
                <span className="invisible flex min-w-0 flex-1 flex-col">
                  <span className="font-semibold">{"\u00a0"}</span>
                  <span className="text-meta">{"\u00a0"}</span>
                </span>
              </span>
            </div>
          </div>
        </div>
      </div>

      <main
        data-testid="workspace-switching-pane"
        className="app-pane flex min-h-0 min-w-0 flex-col"
      >
        {slow ? (
          <InlineBanner
            tone="neutral"
            testId="workspace-switch-slow-notice"
            icon={<Clock className="size-4 text-warn" />}
            message={formatMessage("workspace.switch.slow")}
            actionLabel={formatMessage("workspace.switch.returnPrevious")}
            onAction={onReturnPrevious}
          />
        ) : (
          <span
            role="status"
            aria-live="polite"
            data-testid="workspace-switch-status"
            className="sr-only"
          >
            {statusText}
          </span>
        )}
        <div className="flex min-h-0 flex-1 flex-col">
          <Skeleton ready={false} rows={6} className="p-6" />
        </div>
      </main>
    </div>
  );
}

/**
 * 전환 실패 뒤 앞 워크스페이스로 돌아왔을 때 본문 판 맨 위에 세우는 인라인 안내 배너
 * (Acceptance #5 · ADR-0227 D4: 토스트 금지, 무엇이 일어났는지 + 다음 행동).
 * 되돌아온 상태이므로 위험 색 대신 중립 · 주의 톤의 기존 토큰을 쓴다.
 */
export function WorkspaceSwitchErrorBanner({
  error,
  onRetry,
  onReauth,
  onDismiss,
}: {
  error: WorkspaceSwitchError;
  onRetry: () => void;
  onReauth?: () => void;
  onDismiss: () => void;
}) {
  const formatMessage = useFormatMessage();
  const message = formatMessage(
    error.reason === "reauth"
      ? "workspace.switch.failedReauth"
      : "workspace.switch.failedUnreachable",
    { name: error.targetLabel }
  );

  return (
    <div
      role="alert"
      data-testid="workspace-switch-error"
      className="flex items-start justify-between gap-3 border-b border-line bg-surface-hover px-4 py-2 text-body text-ink break-keep"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertCircle className="mt-px size-4 shrink-0 text-warn" aria-hidden="true" />
        <span className="min-w-0 break-words">{message}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {error.reason === "unreachable" && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            // 좁은 폭(손가락)에서 누르는 자리 44(#7173 · #6657 화면 검수 「묶어서 나중에」 ①). 낭독 이름은 어느 워크스페이스인지까지.
            className="band-surface bg-surface shadow-sm tap-target"
            aria-label={formatMessage("workspace.switch.retryLabel", { name: error.targetLabel })}
            data-testid="workspace-switch-retry"
            onClick={onRetry}
          >
            {formatMessage("workspace.switch.retry")}
          </Button>
        )}
        {error.reason === "reauth" && onReauth && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="band-surface bg-surface shadow-sm tap-target"
            aria-label={formatMessage("workspace.switch.reauthLabel", { name: error.targetLabel })}
            data-testid="workspace-switch-reauth"
            onClick={onReauth}
          >
            {formatMessage("workspace.switch.reauthAction")}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="tap-target"
          aria-label={formatMessage("workspace.switch.dismissLabel")}
          data-testid="workspace-switch-dismiss"
          onClick={onDismiss}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
