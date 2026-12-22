import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Bot, Cpu, Globe, KeyRound, Laptop, Power, Server, User, Users } from "lucide-react";
import {
  AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS,
  AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS,
  agentTeamMemoryExecutionPlaceDisplayKey,
  agentTeamMemoryOutsideNoticeKind,
  type AgentTeamMemoryOutsideNoticeKind,
} from "@momo/core/features/memory/agentGrantsCopyKeys";
import {
  agentExecutionSide,
  type AgentTeamMemoryExecutionPlace,
  type AgentTeamMemoryGrant,
} from "@momo/core/features/memory/agentGrantsModel";
import type { MemoryOperatorSwitches } from "@momo/core/features/memory/model";
import { Button } from "@/design/ui/button";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFacts,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  restoreDialogOpenerFocus,
  useRestoreFocusOnClose,
  type DialogFactItem,
  type DialogFocusTarget,
  type DialogNoteKind,
} from "@/design/ui/dialog";
import { StatusChip } from "@/design/ui/status-chip";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 에이전트 팀 기억 허용 확인 창 (장면 G2 · 모달 재디자인 M2(b) · M4,
// ADR-0196 증보 2026-12-02 · ADR-0229 R55, #7410 · #7488).
//
// 켤 때만 열고, 거둘 때는 확인 없이 한 번에 처리한다.
//   가. 서버 안 개인 에이전트: 팀원도 부를 수 있게 바뀔 때의 범위 · 주인 미전달 · 알림 안내
//   나. 서버 밖 에이전트(에이전트 소유자의 컴퓨터 · 외부 서비스): 팀 기억을 보내는 곳 · AI 권한 ·
//       전송 항목 칩(전송 해당 시) · 소유자 직접 호출 한정 (+ 운영자 「서버 밖 전달」 미활성 시 대기 안내)
//   다. 서버 안 팀 에이전트: 추가 안내 줄 없이 「켜면」 사실 타일과 발 첫 줄 꺼짐 안내만 표시
//
// 공용 창 부품(`DialogHeader` · `DialogBody` · `DialogGroup` · `DialogFacts` · `DialogNote` ·
// `DialogFooter`)을 쓰되, 확인 단추는 공용 `ConfirmDialog` 계약과 같은 `CONFIRM_ARM_MS` 확정 잠금을 따른다.
// =============================================================================

const DIALOG_OFFLINE_REASON_ID = "memory-agent-grant-confirm-offline-reason";

const SEND_SCOPE_CHIP_CLASS =
  "inline-flex min-h-control-sm max-w-full items-center rounded-md border border-line bg-surface px-2 py-marker text-label font-medium text-ink break-keep [overflow-wrap:anywhere]";

function executionPlaceIcon(place: AgentTeamMemoryExecutionPlace): ReactNode {
  switch (place) {
    case "local_machine":
      return <Laptop aria-hidden="true" />;
    case "external_connection":
      return <Globe aria-hidden="true" />;
    case "same_server":
    case "shared_runner":
    case "dedicated_runner":
      return <Server aria-hidden="true" />;
  }
}

function outsideNoticeNoteKind(kind: AgentTeamMemoryOutsideNoticeKind): DialogNoteKind {
  switch (kind) {
    case "personal_external":
    case "team_external":
      return "scope";
    case "personal_local":
      return "wait";
    case "unconfirmed_external":
      return "unknown";
  }
}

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
  const errorRef = useRef<HTMLParagraphElement | null>(null);

  useRestoreFocusOnClose(open, lastOpenerRef);

  useEffect(() => {
    if (error !== null) {
      errorRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [error]);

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
  const isClassificationPending =
    activeGrant !== null &&
    (activeGrant.classificationStatus === "pending" || activeGrant.classification === undefined);
  const showsSendScope = isOutside && !isOutsideLocal;
  const showOperatorOff =
    isOutside && !isOutsideLocal && operatorSwitches?.offServerDeliveryEnabled === false;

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

  const factItems: DialogFactItem[] =
    activeGrant === null
      ? []
      : [
          {
            key: "owner",
            icon: <User aria-hidden="true" />,
            label: ownerLabel,
            value: ownerValue,
            muted: activeGrant.owner === undefined,
            chip: isClassificationPending ? (
              <StatusChip
                tone="warn"
                className="whitespace-normal py-marker break-keep [overflow-wrap:anywhere]"
                testId="memory-agent-grant-confirm-classification-pending"
              >
                {formatMessage("memoryGrants.kind.pending")}
              </StatusChip>
            ) : undefined,
          },
          {
            key: "place",
            icon: executionPlaceIcon(activeGrant.executionPlace),
            label: placeLabel,
            value: placeValue,
          },
          ...(activeGrant.modelName !== undefined
            ? [
                {
                  key: "modelName",
                  icon: <Cpu aria-hidden="true" />,
                  label: formatMessage("memoryGrantsAdmin.field.modelName"),
                  value: activeGrant.modelName,
                },
              ]
            : []),
          {
            key: "model",
            icon: <KeyRound aria-hidden="true" />,
            label: formatMessage("memoryGrantsAdmin.field.model"),
            value: modelValue,
          },
          {
            key: "callableBy",
            icon: <Users aria-hidden="true" />,
            label: formatMessage("memoryGrantsAdmin.field.callableBy"),
            value: callableValue,
          },
        ];

  const offlineLocked = offline && !busy;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        role="alertdialog"
        opener={lastOpenerRef.current}
        data-testid="memory-agent-grant-confirm-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreDialogOpenerFocus(lastOpenerRef.current);
        }}
      >
        {activeGrant !== null && (
          <>
            <DialogHeader
              icon={<Bot aria-hidden="true" />}
              iconTone="agent"
              title={
                <span data-testid="memory-agent-grant-confirm-title">
                  {formatMessage("memoryGrantsAdmin.confirm.title", {
                    name: activeGrant.displayName,
                  })}
                </span>
              }
              description={
                <span data-testid="memory-agent-grant-confirm-desc">
                  {isOutsideLocal
                    ? formatMessage("memoryGrantsAdmin.confirm.descOutsideLocal", {
                        name: activeGrant.owner?.displayName ?? "",
                      })
                    : isOutside
                      ? formatMessage("memoryGrantsAdmin.confirm.descOutside")
                      : formatMessage("memoryGrantsAdmin.confirm.descInside")}
                </span>
              }
            />

            <DialogBody>
              <DialogGroup
                title={formatMessage("common.dialogGroup.whenEnabled")}
                data-testid="memory-agent-grant-confirm-group"
              >
                <DialogFacts
                  items={factItems}
                  className="rounded-none bg-transparent"
                  data-testid="memory-agent-grant-confirm-details"
                />

                {showsSendScope && (
                  <DialogNote
                    kind="send"
                    data-note-kind="send"
                    data-testid="memory-agent-grant-confirm-sends"
                  >
                    <span>{formatMessage("common.dialogGroup.sends")}</span>
                    <div className="flex min-w-0 flex-wrap gap-2">
                      <span
                        className={SEND_SCOPE_CHIP_CLASS}
                        data-testid="memory-agent-grant-send-chip-items"
                      >
                        {formatMessage("common.dialogScope.memoryItems")}
                      </span>
                      <span
                        className={SEND_SCOPE_CHIP_CLASS}
                        data-testid="memory-agent-grant-send-chip-summary"
                      >
                        {formatMessage("timeline.card.summary")}
                      </span>
                      <span
                        className={SEND_SCOPE_CHIP_CLASS}
                        data-testid="memory-agent-grant-send-chip-evidence"
                      >
                        {formatMessage("common.dialogScope.memoryEvidence")}
                      </span>
                    </div>
                  </DialogNote>
                )}

                {isPersonalInside && (
                  <DialogNote
                    kind="scope"
                    data-note-kind="scope"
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
                  </DialogNote>
                )}

                {isOutside && outsideKind !== null && (
                  <div
                    className="divide-y divide-line"
                    data-testid="memory-agent-grant-confirm-outside-notice"
                  >
                    <DialogNote
                      kind={outsideNoticeNoteKind(outsideKind)}
                      data-note-kind={outsideNoticeNoteKind(outsideKind)}
                      data-testid="memory-agent-grant-confirm-outside-kind-note"
                    >
                      <p>{formatMessage(AGENT_TEAM_MEMORY_OUTSIDE_NOTICE_KEYS[outsideKind])}</p>
                    </DialogNote>
                    {showOperatorOff && (
                      <DialogNote
                        kind="wait"
                        data-note-kind="wait"
                        data-testid="memory-agent-grant-confirm-outside-operator-off"
                      >
                        <p>{formatMessage("memoryGrantsAdmin.confirm.outsideOperatorOff")}</p>
                      </DialogNote>
                    )}
                  </div>
                )}
              </DialogGroup>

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
                  ref={errorRef}
                  role="alert"
                  className="break-keep text-meta text-danger"
                  data-testid="memory-agent-grants-write-error"
                >
                  {error}
                </p>
              )}
            </DialogBody>

            <DialogFooter
              footnote={
                <span data-testid="memory-agent-grant-confirm-off-footer">
                  {formatMessage("memoryGrantsAdmin.confirm.offFooter")}
                </span>
              }
              footnoteIcon={<Power aria-hidden="true" />}
            >
              <Button
                ref={cancelRef}
                type="button"
                variant="secondary"
                aria-disabled={busy || undefined}
                className={busy ? "opacity-50 hover:opacity-50" : undefined}
                onClick={() => {
                  if (busy) return;
                  onCancel();
                }}
                data-testid="memory-agent-grant-confirm-cancel"
                data-dialog-cancel=""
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
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
