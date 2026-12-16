import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS,
  AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS,
  agentTeamMemoryExecutionPlaceDisplayKey,
  agentTeamMemoryOutsideNoticeKind,
} from "@momo/core/features/memory/agentGrantsCopyKeys";
import {
  agentExecutionSide,
  type AgentTeamMemoryGrant,
} from "@momo/core/features/memory/agentGrantsModel";
import type { MemoryOperatorSwitches } from "@momo/core/features/memory/model";
import { Button } from "@/design/ui/button";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  restoreDialogOpenerFocus,
  useRestoreFocusOnClose,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 에이전트 팀 기억 허용 확인 창 (장면 G2, ADR-0196 증보 2026-12-02 · ADR-0229 R55, #7410).
//
// 켤 때만 열고, 거둘 때는 확인 없이 한 번에 처리한다.
//   가. 서버 안 개인 에이전트: 팀원도 부를 수 있게 바뀔 때의 범위 · 주인 미전달 · 알림 안내
//   나. 서버 밖 에이전트(에이전트 소유자의 컴퓨터 · 외부 서비스): 팀 기억을 보내는 곳 · AI 권한 · 소유자 직접 호출 한정
//       (+ 운영자 「서버 밖 전달」 미활성 시 대기 안내)
//   다. 서버 안 팀 에이전트: 가운데 안내 상자 없이 상세와 꺼짐 안내만 표시
//
// 공용 `ConfirmDialog`(design/ui/confirm-dialog.tsx)로 옮기지 않은 까닭: 이 창은 시안 G2의 머리 선 · 키-값 넷 ·
// 가운데 안내 상자 · 아래 한 줄이라는 몸을 가져서 `ConfirmBody`(제목 · 설명 · 경고 한 줄)에 들어가지 않는다.
// 대신 같은 계약을 따른다: 서고 `CONFIRM_ARM_MS` 동안 확정이 눌림을 받지 않는다(상수는 공용 부품에서 가져온다).
// =============================================================================

const DIALOG_OFFLINE_REASON_ID = "memory-agent-grant-confirm-offline-reason";

/**
 * 확정 단추. 창이 서서 이 단추가 붙는 순간부터 `CONFIRM_ARM_MS` 동안 눌림 · Enter · Space를 받지 않는다
 * (공용 `ConfirmDialog` 계약, #5781 · #5818). 좁은 폭에서는 스위치가 있던 자리에 단추가 서므로
 * 같은 자리를 연달아 누른 둘째 누름이 읽기 전에 확정을 눌러 버린다. 모양은 그대로다.
 */
function ArmedSubmitButton({
  busy,
  offline,
  offlineLocked,
  onConfirm,
  children,
}: {
  busy: boolean;
  offline: boolean;
  offlineLocked: boolean;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const holdKey = (event: KeyboardEvent) => {
    if (!armed && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  };
  return (
    <Button
      type="button"
      variant="default"
      busy={busy}
      aria-disabled={offlineLocked || undefined}
      aria-describedby={offline ? DIALOG_OFFLINE_REASON_ID : undefined}
      className={offlineLocked ? "opacity-50 hover:opacity-50" : undefined}
      onClick={() => {
        if (!armed || busy || offline) return;
        onConfirm();
      }}
      onKeyDown={holdKey}
      onKeyUp={holdKey}
      data-testid="memory-agent-grant-confirm-submit"
      data-armed={armed ? "true" : "false"}
    >
      {children}
    </Button>
  );
}

function formatCallableBy(
  grant: AgentTeamMemoryGrant,
  formatMessage: ReturnType<typeof useFormatMessage>
): string {
  if (grant.callableBy === "teammates") {
    return formatMessage("memoryGrantsAdmin.value.callableAnyone");
  }
  if (grant.owner) {
    return formatMessage("memoryGrantsAdmin.value.callableOnlyPerson", {
      name: grant.owner.displayName,
    });
  }
  return formatMessage("memoryGrants.callable.ownerOnly");
}

function formatDestination(
  grant: AgentTeamMemoryGrant,
  formatMessage: ReturnType<typeof useFormatMessage>
): string {
  if (grant.executionPlace === "local_machine" && grant.owner) {
    return formatMessage("memoryGrantsAdmin.value.ownerComputer", {
      name: grant.owner.displayName,
    });
  }
  return formatMessage(agentTeamMemoryExecutionPlaceDisplayKey(grant.executionPlace));
}

export function AgentTeamMemoryGrantDialog({
  grant,
  open,
  busy,
  offline,
  operatorSwitches,
  opener,
  error = null,
  onCancel,
  onConfirm,
}: {
  grant: AgentTeamMemoryGrant | null;
  open: boolean;
  busy: boolean;
  offline: boolean;
  operatorSwitches?: MemoryOperatorSwitches;
  opener: DialogFocusTarget | null;
  /** 켜기 실패 문장(어느 에이전트의 무엇을 못 했는지 + 까닭). 창이 닫히지 않고 그 자리에서 말한다. */
  error?: string | null;
  onCancel: () => void;
  onConfirm: (agentId: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const lastGrantRef = useRef<AgentTeamMemoryGrant | null>(null);
  if (grant !== null) {
    lastGrantRef.current = grant;
  }
  const activeGrant = grant ?? lastGrantRef.current;

  const lastOpenerRef = useRef<DialogFocusTarget | null>(null);
  if (opener !== null) {
    lastOpenerRef.current = opener;
  }
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useRestoreFocusOnClose(open, lastOpenerRef);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !busy) {
      onCancel();
    }
  };

  const isOutside =
    activeGrant !== null && agentExecutionSide(activeGrant.executionPlace) === "outside_server";
  const isPersonalInside =
    activeGrant !== null && !isOutside && activeGrant.classification === "personal";
  const isTeam = activeGrant !== null && activeGrant.classification === "team";
  const outsideKind = activeGrant === null ? null : agentTeamMemoryOutsideNoticeKind(activeGrant);
  const isOutsideLocal = outsideKind === "personal_local";

  const ownerLabel = isTeam
    ? formatMessage("memoryGrantsAdmin.field.managedBy")
    : formatMessage("memoryGrantsAdmin.field.owner");
  const ownerValue =
    activeGrant?.owner !== undefined
      ? formatMessage("memoryGrantsAdmin.value.personName", {
          name: activeGrant.owner.displayName,
        })
      : formatMessage("memoryGrantsAdmin.value.noOwner");

  const placeLabel = isOutside
    ? formatMessage("memoryGrantsAdmin.field.destination")
    : formatMessage("memoryGrantsAdmin.field.executionPlace");
  const placeValue =
    activeGrant === null
      ? ""
      : isOutside
        ? formatDestination(activeGrant, formatMessage)
        : formatMessage(agentTeamMemoryExecutionPlaceDisplayKey(activeGrant.executionPlace));

  const modelValue =
    activeGrant === null
      ? ""
      : formatMessage(AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS[activeGrant.modelLicenseOwner]);

  const callableValue =
    activeGrant === null ? "" : formatCallableBy(activeGrant, formatMessage);

  const offlineLocked = offline && !busy;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        role="alertdialog"
        opener={lastOpenerRef.current}
        data-testid="memory-agent-grant-confirm-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreDialogOpenerFocus(lastOpenerRef.current);
        }}
      >
        {activeGrant !== null && (
          <>
            <div className="flex min-w-0 shrink-0 flex-col gap-1 border-b border-line p-4">
              <DialogTitle
                className="break-keep wrap-break-word"
                data-testid="memory-agent-grant-confirm-title"
              >
                {formatMessage("memoryGrantsAdmin.confirm.title", {
                  name: activeGrant.displayName,
                })}
              </DialogTitle>
              <DialogDescription data-testid="memory-agent-grant-confirm-desc">
                {isOutsideLocal
                  ? formatMessage("memoryGrantsAdmin.confirm.descOutsideLocal", {
                      name: activeGrant.owner?.displayName ?? "",
                    })
                  : isOutside
                    ? formatMessage("memoryGrantsAdmin.confirm.descOutside")
                    : formatMessage("memoryGrantsAdmin.confirm.descInside")}
              </DialogDescription>
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
              <dl
                className="flex min-w-0 flex-col gap-2 text-body"
                data-testid="memory-agent-grant-confirm-details"
              >
                <div className="grid grid-cols-3 gap-2">
                  <dt className="break-keep text-ink-muted">{ownerLabel}</dt>
                  <dd className="col-span-2 min-w-0 break-keep wrap-break-word text-ink">{ownerValue}</dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="break-keep text-ink-muted">{placeLabel}</dt>
                  <dd className="col-span-2 min-w-0 break-keep wrap-break-word text-ink">{placeValue}</dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="break-keep text-ink-muted">
                    {formatMessage("memoryGrantsAdmin.field.model")}
                  </dt>
                  <dd className="col-span-2 min-w-0 break-keep wrap-break-word text-ink">{modelValue}</dd>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <dt className="break-keep text-ink-muted">
                    {formatMessage("memoryGrantsAdmin.field.callableBy")}
                  </dt>
                  <dd className="col-span-2 min-w-0 break-keep wrap-break-word text-ink">{callableValue}</dd>
                </div>
              </dl>

              {isPersonalInside && (
                <div
                  className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface-muted px-3 py-2 text-meta text-ink break-keep"
                  data-testid="memory-agent-grant-confirm-personal-notice"
                >
                  <p>
                    {activeGrant.callableBy === "teammates"
                      ? formatMessage("memoryGrantsAdmin.confirm.personalTeammates")
                      : activeGrant.owner
                        ? formatMessage("memoryGrantsAdmin.confirm.personalOwnerOnlyBy", {
                            name: activeGrant.owner.displayName,
                          })
                        : formatMessage("memoryGrantsAdmin.confirm.personalOwnerOnly")}
                  </p>
                  <p>{formatMessage("memoryGrantsAdmin.confirm.personalHiddenChannel")}</p>
                  {activeGrant.callableBy === "owner_only" && (
                    <p>{formatMessage("memoryGrantsAdmin.confirm.personalAdminAlert")}</p>
                  )}
                </div>
              )}

              {isOutside && outsideKind !== null && (
                <div
                  className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface-muted px-3 py-2 text-meta text-ink break-keep"
                  data-testid="memory-agent-grant-confirm-outside-notice"
                >
                  <p>
                    {formatMessage(AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS[outsideKind])}
                  </p>
                  {!isOutsideLocal && operatorSwitches?.offServerDeliveryEnabled === false && (
                    <p>{formatMessage("memoryGrantsAdmin.confirm.outsideOperatorOff")}</p>
                  )}
                </div>
              )}

              <p
                className="break-keep text-meta text-ink-muted"
                data-testid="memory-agent-grant-confirm-off-footer"
              >
                {formatMessage("memoryGrantsAdmin.confirm.offFooter")}
              </p>

              {offline && (
                <p
                  id={DIALOG_OFFLINE_REASON_ID}
                  role="status"
                  className="break-keep text-meta text-ink-muted"
                  data-testid="memory-agent-grant-confirm-offline-reason"
                >
                  <BlockedReason frame="changeIt" />
                </p>
              )}
              {error !== null && (
                <p
                  role="alert"
                  className="break-keep text-meta text-danger"
                  data-testid="memory-agent-grants-write-error"
                >
                  {error}
                </p>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 pb-4">
              <Button
                ref={cancelRef}
                type="button"
                variant="ghost"
                aria-disabled={busy || undefined}
                className={busy ? "opacity-50 hover:opacity-50" : undefined}
                onClick={() => {
                  if (busy) return;
                  onCancel();
                }}
                data-testid="memory-agent-grant-confirm-cancel"
              >
                {formatMessage("common.action.cancel")}
              </Button>
              <ArmedSubmitButton
                busy={busy}
                offline={offline}
                offlineLocked={offlineLocked}
                onConfirm={() => {
                  if (activeGrant !== null) onConfirm(activeGrant.agentId);
                }}
              >
                {formatMessage("memoryGrantsAdmin.confirm.submit")}
              </ArmedSubmitButton>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
