import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useLocation } from "react-router-dom";
import { ApiError } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { useSession } from "@/app/session";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { Switch } from "@/design/ui/switch";
import { SettingsRow } from "@/features/settings/shell/SettingsRow";
import { SettingsSection } from "@/features/settings/shell/SettingsSection";
import { CardBody } from "@/features/settings/workTierPolicy";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { canChangeWorkspaceMemory } from "@momo/core/features/memory/presentation";
import { serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import { MemoryNoticeBody, MemoryNoticeQueryBody } from "./MemoryNoticePanel";
import { MemoryResetPanel } from "./MemoryResetPanel";
import {
  AGENT_TEAM_MEMORY_GRANTS_SECTION_ID,
  AgentTeamMemoryGrantsSection,
} from "./AgentTeamMemoryGrantsSection";
import {
  useMemoryNotice,
  useMemorySettings,
  useMyMemoryMutation,
  useWorkspaceMemoryMutation,
} from "./useMemory";
import { BlockedReason } from "@/features/common/BlockedReason";
import { focusFirstMemorySettingControl } from "./memorySettingsNavigation";

// =============================================================================
// 기억 설정 (ADR-0196 D9, #3165 → QA 시안 12-09 Q6, #6679).
//
// Two blocks with different audiences. 「내 기억」 is every member's own pause.
// 「워크스페이스」 is the admin switch and pause; a member who is not an admin
// sees the rows disabled WITH the reason, not a hidden block, so the section
// still tells them the team setting exists and who holds it. The server has the
// last word (a 403 maps to the same reason), so a stale role never lets a write
// through.
// =============================================================================

const ADMIN_REASON_ID = "memory-workspace-admin-reason";

export function MemorySettingsSection({
  workspaceId,
  offline,
  autoFocusFirstControl = false,
  fallbackFocusRef,
}: {
  workspaceId: string;
  offline: boolean;
  /** 기억 설정 하위 화면 진입 시 설정의 첫 조절로 초점을 옮긴다 (#6679). */
  autoFocusFirstControl?: boolean;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}) {
  const formatMessage = useFormatMessage();
  const { session } = useSession();
  const location = useLocation();
  const directoryQuery = useDirectory(workspaceId);
  const self = memberFor(directoryQuery.directory, session.member.id);
  const canChangeWorkspace = canChangeWorkspaceMemory(self?.role);
  const settings = useMemorySettings(workspaceId);
  const workspaceWrite = useWorkspaceMemoryMutation(workspaceId);
  const myWrite = useMyMemoryMutation(workspaceId);
  // Every member reads the notice (guests included); it also backs the confirm step of the switch.
  const notice = useMemoryNotice(workspaceId);
  // D9 ②: turning memory ON asks first, with the notice in front of the admin. Off is one click.
  const [askingEnable, setAskingEnable] = useState(false);
  useEscapeLayer(askingEnable, () => setAskingEnable(false));
  // Focus goes into the question when it opens and back to the switch when it closes.
  const enableConfirmRef = useRef<HTMLButtonElement | null>(null);
  const enableWasAsking = useRef(false);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const didAutoFocus = useRef(false);

  useEffect(() => {
    if (!autoFocusFirstControl || didAutoFocus.current || settings.isPending) return;
    didAutoFocus.current = true;
    // 로딩 중에 사용자가 이미 이 기억 설정 화면 안(예: 머리 뒤로 단추)으로 초점을 옮겼다면 뺏지 않는다.
    // 셸·사이드바에 남아 있던 낡은 초점은 건너뛰지 않고 설정의 첫 조절로 옮긴다(#6679).
    const active = document.activeElement;
    const routeEl = pageRef.current?.closest('[data-testid="memory-settings-route"]');
    if (
      active instanceof HTMLElement &&
      routeEl !== null &&
      routeEl !== undefined &&
      routeEl.contains(active)
    ) {
      return;
    }
    if (location.hash === `#${AGENT_TEAM_MEMORY_GRANTS_SECTION_ID}`) {
      const target = document.getElementById(AGENT_TEAM_MEMORY_GRANTS_SECTION_ID);
      if (target) {
        target.scrollIntoView?.({ block: "start" });
        const focusable = target.querySelector<HTMLElement>(
          'button:not([disabled]), [role="switch"]:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        if (focusable) {
          focusable.focus({ preventScroll: true });
        } else {
          target.setAttribute("tabindex", "-1");
          target.focus({ preventScroll: true });
        }
        return;
      }
    }
    focusFirstMemorySettingControl(pageRef.current, fallbackFocusRef?.current);
  }, [autoFocusFirstControl, fallbackFocusRef, location.hash, settings.isPending, settings.isError]);
  useEffect(() => {
    if (askingEnable) {
      enableWasAsking.current = true;
      enableConfirmRef.current?.focus({ preventScroll: true });
    } else if (enableWasAsking.current) {
      enableWasAsking.current = false;
      document
        .querySelector<HTMLElement>('[data-testid="memory-workspace-enabled"]')
        ?.focus({ preventScroll: true });
    }
  }, [askingEnable]);

  if (settings.isPending) {
    return (
      <div className="flex min-w-0 flex-col gap-8" data-testid="memory-page">
        <SettingsSection title={formatMessage("memory.browser.title")} description={formatMessage("memory.settings.lead")}>
          <CardBody>
            <Skeleton ready={false} rows={4} />
          </CardBody>
        </SettingsSection>
      </div>
    );
  }
  if (settings.isError || !settings.data) {
    const absent = serverSaysAbsent(settings.error);
    // 403은 운영자 권한이 아니다: 서버는 이 설정을 「활성 사람 멤버」에게 읽게 하므로(`require_live_human`)
    // 에이전트 계정이거나 멤버가 아니라는 뜻이다. 다시 불러와도 같은 답이라 단추를 두지 않는다.
    const forbidden = settings.error instanceof ApiError && settings.error.status === 403;
    return (
      <div ref={pageRef} className="flex min-w-0 flex-col gap-8" data-testid="memory-page">
        <SettingsSection title={formatMessage("memory.browser.title")} description={formatMessage("memory.settings.lead")}>
          <CardBody>
            {forbidden ? (
              <p
                className="break-keep text-body text-ink-muted"
                role="status"
                data-testid="memory-settings-forbidden"
              >
                {formatMessage("memory.settings.forbidden")}
              </p>
            ) : (
              <InlineBanner
                tone={absent ? "neutral" : "error"}
                message={
                  absent
                    ? formatMessage("memory.settings.absent")
                    : formatMessage("memory.settings.loadError")
                }
                {...(absent
                  ? {}
                  : { actionLabel: formatMessage("common.action.retry"), onAction: () => void settings.refetch() })}
                separator={false}
                className="px-0"
                testId="memory-settings-load"
              />
            )}
          </CardBody>
        </SettingsSection>
      </div>
    );
  }

  if (location.hash === "#" + AGENT_TEAM_MEMORY_GRANTS_SECTION_ID && canChangeWorkspace) {
    return (
      <AgentTeamMemoryGrantsSection
        workspaceId={workspaceId}
        role={self?.role}
        directory={directoryQuery.directory}
        offline={offline}
        operatorSwitches={settings.data.operatorSwitches}
      />
    );
  }

  const { workspace, me } = settings.data;
  const busy = workspaceWrite.isPending || myWrite.isPending;
  const offlineReasonId = "memory-offline-reason";
  function memoryWriteErrorMessage(error: unknown, scope: "workspace" | "me") {
    if (error instanceof ApiError) {
      if (error.status === 403) {
        return formatMessage(scope === "workspace" ? "memory.settings.admin" : "memory.settings.denied");
      }
      if (error.status === 400 || error.status === 422) return formatMessage("memory.settings.invalid");
      if (serverSaysAbsent(error)) return formatMessage("memory.settings.unsupported");
      if (error.status === 401) return formatMessage("memory.reset.unauthorized");
    }
    return formatMessage("memory.settings.saveError");
  }
  const writeError = workspaceWrite.isError
    ? memoryWriteErrorMessage(workspaceWrite.error, "workspace")
    : myWrite.isError
      ? memoryWriteErrorMessage(myWrite.error, "me")
      : null;
  // 진행은 잠금이 아니다: 쓰는 동안 스위치를 native disabled로 끄면 초점이 <body>로 떨어진다.
  // 잠그는 사실은 권한과 오프라인이고, 진행 중 두 번째 쓰기는 핸들러가 막는다.
  const workspaceLocked = !canChangeWorkspace || offline;
  const myPauseId = { labelId: "memory-me-paused-label", desc: "memory-me-paused-desc" };
  const enabledId = { labelId: "memory-workspace-enabled-label", desc: "memory-workspace-enabled-desc" };
  const pausedId = { labelId: "memory-workspace-paused-label", desc: "memory-workspace-paused-desc" };
  const reasonFor = (descId: string) =>
    [descId, !canChangeWorkspace ? ADMIN_REASON_ID : offline ? offlineReasonId : null]
      .filter(Boolean)
      .join(" ");

  return (
    <div ref={pageRef} className="flex min-w-0 flex-col gap-8" data-testid="memory-page">
      {offline && (
        <InlineBanner
          tone="neutral"
          message={<BlockedReason frame="changeIt" />}
          messageId={offlineReasonId}
          testId="memory-offline-reason"
        />
      )}
      {writeError !== null && (
        <InlineBanner message={writeError} testId="memory-write-error" />
      )}

      <SettingsSection
        title={formatMessage("memory.settings.mine")}
        description={formatMessage("memory.settings.mineHint")}
        testId="memory-mine"
      >
        <SettingsRow
          label={formatMessage("memory.settings.pauseMine")}
          description={me.paused ? formatMessage("memory.settings.pauseOn") : formatMessage("memory.settings.pauseOff")}
          labelId={myPauseId.labelId}
          descriptionId={myPauseId.desc}
          keep
        >
          <Switch
            testId="memory-me-paused"
            checked={me.paused}
            disabled={offline}
            labelledBy={myPauseId.labelId}
            describedBy={offline ? `${myPauseId.desc} ${offlineReasonId}` : myPauseId.desc}
            onCheckedChange={(next) => {
              if (busy) return;
              workspaceWrite.reset();
              myWrite.mutate(next);
            }}
          />
        </SettingsRow>
        {!workspace.enabled && (
          <CardBody>
            <p className="break-keep text-meta text-ink-muted" data-testid="memory-mine-workspace-off">
              {formatMessage("memory.settings.disabled")}
            </p>
          </CardBody>
        )}
      </SettingsSection>

      <SettingsSection
        title={formatMessage("memory.settings.workspace")}
        description={formatMessage("memory.settings.notice")}
        testId="memory-workspace"
      >
        {!canChangeWorkspace && (
          <CardBody>
            <p
              id={ADMIN_REASON_ID}
              className="break-keep text-meta text-ink-muted"
              data-testid="memory-admin-reason"
            >
              {formatMessage("memory.settings.admin")}
            </p>
          </CardBody>
        )}
        <SettingsRow
          label={formatMessage("memory.settings.enable")}
          description={formatMessage("memory.settings.enableHint")}
          labelId={enabledId.labelId}
          descriptionId={enabledId.desc}
          keep
        >
          <Switch
            testId="memory-workspace-enabled"
            checked={workspace.enabled}
            disabled={workspaceLocked}
            labelledBy={enabledId.labelId}
            describedBy={reasonFor(enabledId.desc)}
            onCheckedChange={(next) => {
              if (busy) return;
              myWrite.reset();
              if (next) {
                workspaceWrite.reset();
                setAskingEnable(true);
                return;
              }
              setAskingEnable(false);
              workspaceWrite.mutate({ enabled: false });
            }}
          />
        </SettingsRow>
        <SettingsRow
          label={formatMessage("memory.settings.pause")}
          description={formatMessage("memory.settings.pauseHint")}
          labelId={pausedId.labelId}
          descriptionId={pausedId.desc}
          keep
        >
          <Switch
            testId="memory-workspace-paused"
            checked={workspace.paused}
            disabled={workspaceLocked || !workspace.enabled}
            labelledBy={pausedId.labelId}
            describedBy={reasonFor(pausedId.desc)}
            onCheckedChange={(next) => {
              if (busy) return;
              myWrite.reset();
              workspaceWrite.mutate({ paused: next });
            }}
          />
        </SettingsRow>
        {askingEnable && !workspace.enabled && (
          <div
            role="group"
            aria-label={formatMessage("memory.settings.ask")}
            className="flex min-w-0 flex-col gap-3 p-4"
            data-testid="memory-enable-ask"
          >
            <p className="break-keep text-body font-semibold text-ink">
              {notice.data && !notice.data.summary.configured
                ? formatMessage("memory.settings.unconfigured")
                : formatMessage("memory.settings.review")}
            </p>
            {notice.data ? (
              <MemoryNoticeBody notice={notice.data} />
            ) : (
              <MemoryNoticeQueryBody query={notice} />
            )}
            {!notice.data && !notice.isPending && (
              <p className="break-keep text-meta text-ink-muted" data-testid="memory-enable-blocked">
                {formatMessage("memory.settings.blocked")}
              </p>
            )}
            <ButtonRow className="justify-end">
              <Button
                ref={enableConfirmRef}
                type="button"
                size="sm"
                aria-disabled={!notice.data || workspaceLocked || busy || undefined}
                className={!notice.data || workspaceLocked || busy ? "opacity-50" : undefined}
                onClick={() => {
                  if (!notice.data || workspaceLocked || busy) return;
                  setAskingEnable(false);
                  workspaceWrite.mutate({ enabled: true });
                }}
                data-testid="memory-enable-confirm"
              >
                {formatMessage("memory.settings.confirm")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setAskingEnable(false)}
                data-testid="memory-enable-cancel"
              >
                {formatMessage("common.action.cancel")}
              </Button>
            </ButtonRow>
          </div>
        )}
      </SettingsSection>

      {!(askingEnable && !workspace.enabled) && (
        <SettingsSection title={formatMessage("memory.settings.noticeTitle")} testId="memory-notice">
          <CardBody>
            <MemoryNoticeQueryBody query={notice} />
          </CardBody>
        </SettingsSection>
      )}

      <SettingsSection title={formatMessage("memory.settings.resetTitle")} testId="memory-reset-card">
        <CardBody>
          <MemoryResetPanel
            workspaceId={workspaceId}
            canReset={canChangeWorkspace}
            offline={offline}
            epoch={workspace.resetEpoch}
          />
        </CardBody>
      </SettingsSection>

      <SettingsSection title={formatMessage("memory.settings.channels")}>
        <SettingsRow
          label={formatMessage("memory.settings.exclude")}
          description={formatMessage("memory.settings.excludeHint")}
          testId="memory-channel-hint"
        />
      </SettingsSection>
    </div>
  );
}
