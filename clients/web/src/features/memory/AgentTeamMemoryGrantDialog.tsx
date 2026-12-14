import { useRef } from "react";
import {
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS,
  agentTeamMemoryExecutionPlaceDisplayKey,
} from "@momo/core/features/memory/agentGrantsCopyKeys";
import {
  agentExecutionSide,
  type AgentTeamMemoryGrant,
} from "@momo/core/features/memory/agentGrantsModel";
import type { MemoryOperatorSwitches } from "@momo/core/features/memory/model";
import { Button } from "@/design/ui/button";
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
//   나. 서버 밖 에이전트(주인 컴퓨터 · 외부 연결): 받을 자리 · 모델 · 주인 직접 호출 한정
//       (+ 운영자 「서버 밖 전달」 미활성 시 대기 안내)
//   다. 서버 안 팀 에이전트: 가운데 안내 상자 없이 상세와 꺼짐 안내만 표시
// =============================================================================

const DIALOG_OFFLINE_REASON_ID = "memory-agent-grant-confirm-offline-reason";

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
  onCancel,
  onConfirm,
}: {
  grant: AgentTeamMemoryGrant | null;
  open: boolean;
  busy: boolean;
  offline: boolean;
  operatorSwitches?: MemoryOperatorSwitches;
  opener: DialogFocusTarget | null;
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
                {isOutside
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

              {isOutside && (
                <div
                  className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface-muted px-3 py-2 text-meta text-ink break-keep"
                  data-testid="memory-agent-grant-confirm-outside-notice"
                >
                  <p>{formatMessage("memoryGrantsAdmin.confirm.outsideOwnerOnly")}</p>
                  {operatorSwitches?.offServerDeliveryEnabled === false && (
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
              <Button
                type="button"
                variant="default"
                busy={busy}
                aria-disabled={offlineLocked || undefined}
                aria-describedby={offline ? DIALOG_OFFLINE_REASON_ID : undefined}
                className={offlineLocked ? "opacity-50 hover:opacity-50" : undefined}
                onClick={() => {
                  if (busy || offline || activeGrant === null) return;
                  onConfirm(activeGrant.agentId);
                }}
                data-testid="memory-agent-grant-confirm-submit"
              >
                {formatMessage("memoryGrantsAdmin.confirm.submit")}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
