import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Ban,
  Bot,
  CheckCircle2,
  ChevronRight,
  Clock,
  Info,
  Loader2,
  Lock,
  MessageSquare,
  Plug,
  RefreshCw,
  Undo2,
  UserCheck,
  WifiOff,
} from "lucide-react";
import {
  describeQuickAddAuthMode,
  describeQuickAddBrand,
  describeQuickAddChannel,
  describeQuickAddPermission,
  isQuickAddCandidateSafeToApprove,
  resolvePendingPersonalSeatRequestId,
  resolvePersonalAgentCardState,
  resolveQuickAddRestrictedState,
  type PersonalAgentInviteRow,
  type QuickAddCandidate,
  type QuickAddChannelInfo,
} from "@momo/core/features/hostedAgents/quickAdd";
import type { MembershipRole } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { ListGroup, ListRowSkeleton } from "@/design/ui/list-row";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { Directory } from "@/features/workspace/useWorkspace";
import { AgentBrandTile } from "@/features/hostedAgents/AgentBrandTile";
import { OutsideSeatRow, QUICK_ADD_OFFLINE_ID } from "@/features/hostedAgents/OutsideSeatRow";
import type { ChannelSeats } from "@/features/hostedAgents/useChannelSeats";
import {
  useChannelAgentQuickAddController,
  type PersonalCardLocalState,
  type TeamCardLocalState,
} from "@/features/hostedAgents/useChannelAgentQuickAdd";

// =============================================================================
// 멤버 추가 창의 「에이전트」 칸 (시안 I1-c · I2-c/d · I3-e · I4-1~8 · I5-1/2/4/5, #7506).
//
// - 팀 에이전트 → 내 에이전트 순(I1-Q3 가). 남의 개인 에이전트는 보이지 않는다.
// - 팀원에게는 팀 카드 대신 한 줄 안내만 둔다(I2-Q3 가).
// - 완료 뒤 창은 열린 채 카드가 「들어왔어요 · 대화로」로 바뀐다(I4-Q1 가).
// - 바로 넣기 후보가 아닌 팀의 바깥 에이전트(전 권한 연결)는 카드 다음에 한 줄로 선다(#8092).
// - 응답 유실 시 서버를 다시 읽어 확인하고, 미확인이면 「다시 확인」(읽기 전용)을 둔다(I4-Q2 가).
// =============================================================================

function TeamAgentCard({
  candidate,
  channelInfo,
  channelName,
  offline,
  pending,
  liveInList,
  serverUnsupported,
  state,
  onAdd,
  onRecheck,
  onGoToChannel,
}: {
  candidate: QuickAddCandidate;
  channelInfo: QuickAddChannelInfo | null;
  channelName: string;
  offline: boolean;
  pending: boolean;
  liveInList: boolean;
  serverUnsupported: boolean;
  state: TeamCardLocalState | undefined;
  onAdd: () => void;
  onRecheck: () => void;
  onGoToChannel: () => void;
}) {
  const formatMessage = useFormatMessage();
  const perm = describeQuickAddPermission(candidate, channelName);
  const authModeRef = describeQuickAddAuthMode(candidate.authMode);
  const brandLabel = describeQuickAddBrand(candidate.verifiedBrandBadge).map((key) => formatMessage(key)).join(" · ");
  const channelSummary = channelInfo ? describeQuickAddChannel(channelInfo) : null;
  const safeToApprove = isQuickAddCandidateSafeToApprove(candidate);
  // 채널 멤버라는 사실(alreadyChannelMember)과 연결 승인 완료를 혼동하지 않는다.
  const alreadyIn = state?.kind === "already_seated";
  const added = state?.kind === "added";
  const memberNeedsApproval = candidate.alreadyChannelMember && !added && !alreadyIn;
  const unconfirmed = state?.kind === "unconfirmed" || state?.kind === "rechecking";
  const rechecking = state?.kind === "rechecking";
  const disconnected = state?.kind === "disconnected";
  const locked =
    state?.kind === "locked" ||
    serverUnsupported ||
    !perm.explainable ||
    !safeToApprove ||
    authModeRef === null;
  const lockedReasonKey =
    state?.kind === "locked"
      ? state.messageKey
      : serverUnsupported
        ? "hostedAgents.quickAdd.serverUnsupportedDesktop"
        : "hostedAgents.quickAdd.unknownScopeReason";

  // 추가/재확인 단추가 결과 단추로 바뀔 때 키보드 초점이 <body>로 빠지지 않게 같은 자리에서 이어 준다(I4-1).
  const wantsFocusRef = useRef(false);
  const goBtnRef = useRef<HTMLButtonElement>(null);
  const recheckBtnRef = useRef<HTMLButtonElement>(null);
  const actionSlot = added || alreadyIn ? "go" : unconfirmed ? "recheck" : "add";
  const prevSlotRef = useRef(actionSlot);
  useLayoutEffect(() => {
    const prev = prevSlotRef.current;
    prevSlotRef.current = actionSlot;
    if (!wantsFocusRef.current || prev === actionSlot) return;
    wantsFocusRef.current = false;
    const nextBtn =
      actionSlot === "go"
        ? goBtnRef.current
        : actionSlot === "recheck"
          ? recheckBtnRef.current
          : null;
    if (nextBtn) {
      nextBtn.focus();
      if (typeof nextBtn.scrollIntoView === "function") {
        nextBtn.scrollIntoView({ block: "nearest" });
      }
    }
  }, [actionSlot]);

  const accountLine = candidate.accountLabel
    ? formatMessage("hostedAgents.quickAdd.accountTeamNamed", {
        brand: brandLabel,
        account: candidate.accountLabel,
        handle: candidate.handle,
      })
    : formatMessage("hostedAgents.quickAdd.accountTeamBrand", {
        brand: brandLabel,
        handle: candidate.handle,
      });

  return (
    <div
      className="flex flex-wrap items-start gap-3 p-3"
      data-testid="quick-add-team-card"
      data-connection-id={candidate.connectionId}
      data-agent-id={candidate.agentMemberId}
    >
      <AgentBrandTile
        verifiedBrandBadge={candidate.verifiedBrandBadge}
        size="md"
        testId={`quick-add-logo-${candidate.handle}`}
      />
      <div className="flex min-w-action flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words font-semibold text-ink">
            {candidate.agentDisplayName}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-full bg-surface-muted px-2 py-1 text-meta font-semibold text-ink-muted">
            {formatMessage("hostedAgents.quickAdd.chipTeam")}
          </span>
        </div>
        <p className="break-words text-meta text-ink-muted" data-testid="quick-add-account-line">
          {accountLine}
        </p>
        {perm.explainable && safeToApprove && authModeRef ? (
          <>
            <p className="break-keep text-label text-ink" data-testid="quick-add-permission">
              {formatMessage(perm.read.key, perm.read.values as never)}
            </p>
            <p
              className="break-keep text-meta text-ink-muted"
              data-testid="quick-add-permission-capabilities"
            >
              {formatMessage(perm.receive.key)} · {formatMessage(perm.write.key)} ·{" "}
              {formatMessage(perm.propose.key)}
            </p>
          </>
        ) : (
          <p className="break-keep text-label text-warn" data-testid="quick-add-permission">
            {formatMessage("hostedAgents.quickAdd.unknownScopeTitle")}
          </p>
        )}
        {memberNeedsApproval && (
          <p
            className="flex items-start gap-1 text-meta text-ink-muted"
            data-testid="quick-add-member-needs-approval"
          >
            <Info className="mt-1 size-3 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.memberNeedsApproval")}
            </span>
          </p>
        )}
        <details className="mt-1" data-testid="quick-add-details">
          <summary
            className="cursor-pointer select-none rounded-sm text-meta font-semibold text-ink-muted hover:text-ink active:bg-surface-pressed focus-visible:focus-ring"
            data-testid="quick-add-details-toggle"
          >
            {formatMessage("hostedAgents.quickAdd.detailsShow")}
          </summary>
          <div className="mt-1 flex flex-col gap-1 border-t border-line pt-2">
            {authModeRef && (
              <p
                className="break-keep text-meta text-ink-muted"
                data-testid="quick-add-account-meta"
              >
                {formatMessage(authModeRef.key)} ·{" "}
                {formatMessage("hostedAgents.quickAdd.approvedChannelCount", {
                  before: candidate.approvedChannelCountBefore,
                  after: candidate.approvedChannelCountAfter,
                  max: candidate.maxApprovedChannels,
                })}
              </p>
            )}
            {channelSummary && channelInfo && (
              <p
                className="break-keep text-meta text-ink-muted"
                data-testid="quick-add-channel-meta"
              >
                {formatMessage(channelSummary.key, channelSummary.values)} ·{" "}
                {formatMessage("hostedAgents.quickAdd.channelIdLabel", {
                  channelId: channelInfo.channelId,
                })}
              </p>
            )}
            {perm.explainable && safeToApprove && authModeRef && (
              <p
                className="break-keep text-meta text-ink-muted"
                data-testid="quick-add-zero-grants"
              >
                {formatMessage("hostedAgents.quickAdd.permZeroExtraGrants")}
              </p>
            )}
            {perm.explainable && safeToApprove && authModeRef && perm.readGrantId !== null && (
              <p className="break-all text-meta text-ink-muted" data-testid="quick-add-read-grant-id">
                {formatMessage("hostedAgents.quickAdd.permReadGrantId", { grantId: perm.readGrantId })}
              </p>
            )}
            <p
              className="flex items-start gap-1 text-meta text-ink-muted"
              data-testid="quick-add-team-memory"
            >
              <Info className="mt-1 size-3 shrink-0" aria-hidden="true" />
              <span className="break-keep">
                {formatMessage(
                  candidate.existingTeamMemoryGrant
                    ? "hostedAgents.quickAdd.permTeamMemory"
                    : "hostedAgents.quickAdd.permTeamMemoryNone"
                )}
              </span>
            </p>
            <p
              className="break-all text-meta text-ink-muted"
              data-testid="quick-add-visible-ids"
            >
              {formatMessage("hostedAgents.quickAdd.visibleIds", {
                agentId: candidate.agentMemberId,
                connectionId: candidate.connectionId,
              })}
            </p>
          </div>
        </details>

        {added && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-ok"
            role="status"
            data-testid="quick-add-done"
          >
            <CheckCircle2 className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.addedToChannel", {
                channel: channelName,
              })}
            </span>
          </p>
        )}
        {!added && alreadyIn && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-ink-muted"
            data-testid="quick-add-already"
          >
            <UserCheck className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.alreadyInChannel")}
            </span>
          </p>
        )}
        {unconfirmed && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="alert"
            data-testid="quick-add-unconfirmed"
          >
            <AlertCircle className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.unconfirmed")}
            </span>
          </p>
        )}
        {disconnected && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="alert"
            data-testid="quick-add-disconnected"
          >
            <Plug className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">{formatMessage(state.messageKey)}</span>
          </p>
        )}
        {state?.kind === "permission_changed" && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="status"
            data-testid="quick-add-permission-changed"
          >
            <RefreshCw className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">{formatMessage(state.messageKey)}</span>
          </p>
        )}
        {locked && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="alert"
            data-testid="quick-add-locked"
          >
            <AlertTriangle className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">{formatMessage(lockedReasonKey)}</span>
          </p>
        )}
        {state?.kind === "error" && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="alert"
            data-testid="quick-add-error"
          >
            <AlertCircle className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">{formatMessage(state.messageKey)}</span>
          </p>
        )}
      </div>

      <div className="ml-auto flex shrink-0 items-center self-center">
        {added || alreadyIn ? (
          <Button
            ref={goBtnRef}
            type="button"
            size="sm"
            variant="secondary"
            aria-label={formatMessage("hostedAgents.quickAdd.goToChannelAria", {
              name: candidate.agentDisplayName,
              handle: candidate.handle,
            })}
            onClick={onGoToChannel}
            data-testid="quick-add-go-channel"
          >
            <MessageSquare className="size-4" aria-hidden="true" />
            {formatMessage("hostedAgents.quickAdd.goToChannel")}
          </Button>
        ) : unconfirmed ? (
          <Button
            ref={recheckBtnRef}
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline || rechecking}
            aria-busy={rechecking || undefined}
            aria-label={formatMessage("hostedAgents.quickAdd.recheckAria", {
              name: candidate.agentDisplayName,
              handle: candidate.handle,
            })}
            onClick={() => {
              wantsFocusRef.current = true;
              onRecheck();
            }}
            data-testid="quick-add-recheck"
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            {formatMessage(
              rechecking
                ? "hostedAgents.quickAdd.rechecking"
                : "hostedAgents.quickAdd.recheck"
            )}
          </Button>
        ) : disconnected ? null : locked || !liveInList ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled
            aria-label={formatMessage("hostedAgents.quickAdd.addActionAria", {
              name: candidate.agentDisplayName,
              handle: candidate.handle,
            })}
            data-testid="quick-add-locked-button"
          >
            <Lock className="size-4" aria-hidden="true" />
            {formatMessage("hostedAgents.quickAdd.addAction")}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline}
            aria-busy={pending || undefined}
            aria-label={formatMessage("hostedAgents.quickAdd.addActionAria", {
              name: candidate.agentDisplayName,
              handle: candidate.handle,
            })}
            onClick={() => {
              wantsFocusRef.current = true;
              onAdd();
            }}
            data-testid="quick-add-team-button"
            data-connection-id={candidate.connectionId}
          >
            {pending && <Loader2 className="spinner-busy size-4" aria-hidden="true" />}
            {formatMessage(
              pending ? "hostedAgents.quickAdd.adding" : "hostedAgents.quickAdd.addAction"
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

function PersonalAgentCard({
  row,
  channelName,
  offline,
  canRequestPersonal,
  pending,
  withdrawing,
  state,
  otherAdminPresent,
  channelHasGuests,
  channelIsConfidential,
  onRequest,
  onWithdraw,
  onRecheck,
  onGoToChannel,
}: {
  row: PersonalAgentInviteRow;
  channelName: string;
  offline: boolean;
  canRequestPersonal: boolean;
  pending: boolean;
  withdrawing: boolean;
  state: PersonalCardLocalState | undefined;
  otherAdminPresent: boolean;
  channelHasGuests: boolean;
  channelIsConfidential: boolean;
  onRequest: () => void;
  onWithdraw: () => void;
  onRecheck: () => void;
  onGoToChannel: () => void;
}) {
  const formatMessage = useFormatMessage();
  const {
    alreadySeated,
    isWaiting,
    isDeclined,
    isUnconfirmed,
    isRechecking,
    isDisconnected,
    withdrawErrorKey,
  } = resolvePersonalAgentCardState(row, state);
  const pendingSeatRequestId = resolvePendingPersonalSeatRequestId(row, state);
  const canWithdraw = pendingSeatRequestId !== null && row.connection !== null;

  // 요청 보내기/거두기/재확인 전환 때 키보드 초점이 창 바깥으로 빠지지 않게 이어 준다(I3-Q1).
  const wantsFocusRef = useRef(false);
  const requestBtnRef = useRef<HTMLButtonElement>(null);
  const withdrawBtnRef = useRef<HTMLButtonElement>(null);
  const recheckBtnRef = useRef<HTMLButtonElement>(null);
  const goBtnRef = useRef<HTMLButtonElement>(null);
  const actionSlot = isUnconfirmed
    ? "recheck"
    : alreadySeated
      ? "go"
      : isWaiting
        ? "withdraw"
        : isDisconnected
          ? "none"
          : "request";
  const prevSlotRef = useRef(actionSlot);
  useLayoutEffect(() => {
    const prev = prevSlotRef.current;
    prevSlotRef.current = actionSlot;
    if (!wantsFocusRef.current || prev === actionSlot) return;
    wantsFocusRef.current = false;
    const nextBtn =
      actionSlot === "withdraw"
        ? withdrawBtnRef.current
        : actionSlot === "request"
          ? requestBtnRef.current
          : actionSlot === "recheck"
            ? recheckBtnRef.current
            : actionSlot === "go"
              ? goBtnRef.current
              : null;
    if (nextBtn) {
      nextBtn.focus();
      if (typeof nextBtn.scrollIntoView === "function") {
        nextBtn.scrollIntoView({ block: "nearest" });
      }
    }
  }, [actionSlot]);

  return (
    <div
      className="flex flex-wrap items-start gap-3 p-3"
      data-testid="quick-add-personal-card"
      data-agent-id={row.agent.id}
    >
      <AgentBrandTile
        verifiedBrandBadge={row.agent.product}
        size="md"
        testId={`quick-add-logo-${row.agent.handle}`}
      />
      <div className="flex min-w-action flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words font-semibold text-ink">
            {row.agent.displayName}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-full bg-agent-soft px-2 py-1 text-meta font-semibold text-agent">
            {formatMessage("hostedAgents.quickAdd.chipPersonal")}
          </span>
        </div>
        <p className="break-words text-meta text-ink-muted">
          {formatMessage("hostedAgents.quickAdd.accountPersonal", {
            handle: row.agent.handle,
          })}
        </p>
        <p className="break-keep text-label text-ink">
          {formatMessage("hostedAgents.quickAdd.permPersonal")}
        </p>

        {channelHasGuests && !alreadySeated && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-ink-muted"
            data-testid="quick-add-personal-guests"
          >
            <Info className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">{formatMessage("hostedAgents.entry.guests")}</span>
          </p>
        )}
        {channelIsConfidential && !alreadySeated && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-ink-muted"
            data-testid="quick-add-personal-confidential"
          >
            <Lock className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.confidentialPersonalNotice")}
            </span>
          </p>
        )}

        {alreadySeated && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-ink-muted"
            data-testid="quick-add-personal-already"
          >
            <UserCheck className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.alreadyInChannel")}
            </span>
          </p>
        )}

        {isWaiting && (
          <>
            {otherAdminPresent ? (
              <p
                className="mt-1 flex items-start gap-1 text-meta text-ink-muted"
                role="status"
                data-testid="quick-add-personal-waiting"
              >
                <Clock className="mt-1 size-4 shrink-0" aria-hidden="true" />
                <span className="break-keep">
                  {formatMessage("hostedAgents.quickAdd.waitingForOtherAdmin", {
                    channel: channelName,
                  })}
                </span>
              </p>
            ) : (
              <p
                className="mt-1 flex items-start gap-1 text-meta text-warn"
                role="status"
                data-testid="quick-add-personal-no-approver"
              >
                <AlertTriangle className="mt-1 size-4 shrink-0" aria-hidden="true" />
                <span className="break-keep">
                  {formatMessage("hostedAgents.quickAdd.noApproverInChannel", {
                    channel: channelName,
                  })}
                </span>
              </p>
            )}
            <p className="flex items-start gap-1 text-meta text-ink-muted">
              <Info className="mt-1 size-4 shrink-0" aria-hidden="true" />
              <span className="break-keep">
                {formatMessage("hostedAgents.entry.selfApproval")}
              </span>
            </p>
            {withdrawErrorKey && (
              <p
                className="mt-1 flex items-start gap-1 text-meta text-warn"
                role="alert"
                data-testid="quick-add-personal-withdraw-error"
              >
                <AlertCircle className="mt-1 size-4 shrink-0" aria-hidden="true" />
                <span className="break-keep">{formatMessage(withdrawErrorKey)}</span>
              </p>
            )}
          </>
        )}

        {isDeclined && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-ink-muted"
            data-testid="quick-add-personal-declined"
          >
            <Ban className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span>{formatMessage("hostedAgents.entry.statusDeclined")}</span>
          </p>
        )}

        {isDisconnected && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            data-testid="quick-add-personal-disconnected"
          >
            <Plug className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.disconnected")}
            </span>
          </p>
        )}

        {isUnconfirmed && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="alert"
            data-testid="quick-add-personal-unconfirmed"
          >
            <AlertCircle className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">
              {formatMessage("hostedAgents.quickAdd.requestUnconfirmed")}
            </span>
          </p>
        )}

        {state?.kind === "error" && (
          <p
            className="mt-1 flex items-start gap-1 text-meta text-warn"
            role="alert"
            data-testid="quick-add-personal-error"
          >
            <AlertCircle className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="break-keep">{formatMessage(state.messageKey)}</span>
          </p>
        )}
      </div>

      <div className="ml-auto flex shrink-0 items-center self-center">
        {isUnconfirmed ? (
          <Button
            ref={recheckBtnRef}
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline || isRechecking}
            aria-busy={isRechecking || undefined}
            aria-label={formatMessage("hostedAgents.quickAdd.recheckAria", {
              name: row.agent.displayName,
              handle: row.agent.handle,
            })}
            onClick={() => {
              wantsFocusRef.current = true;
              onRecheck();
            }}
            data-testid="quick-add-personal-recheck"
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            {formatMessage(
              isRechecking
                ? "hostedAgents.quickAdd.rechecking"
                : "hostedAgents.quickAdd.recheck"
            )}
          </Button>
        ) : alreadySeated ? (
          <Button
            ref={goBtnRef}
            type="button"
            size="sm"
            variant="secondary"
            aria-label={formatMessage("hostedAgents.quickAdd.goToChannelAria", {
              name: row.agent.displayName,
              handle: row.agent.handle,
            })}
            onClick={onGoToChannel}
            data-testid="quick-add-personal-go-channel"
          >
            <MessageSquare className="size-4" aria-hidden="true" />
            {formatMessage("hostedAgents.quickAdd.goToChannel")}
          </Button>
        ) : isWaiting ? (
          <Button
            ref={withdrawBtnRef}
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline || !canRequestPersonal || !canWithdraw}
            aria-busy={withdrawing || undefined}
            aria-label={formatMessage("hostedAgents.quickAdd.withdrawAria", {
              name: row.agent.displayName,
              handle: row.agent.handle,
            })}
            onClick={() => {
              wantsFocusRef.current = true;
              onWithdraw();
            }}
            data-testid="quick-add-personal-withdraw"
            data-agent-id={row.agent.id}
          >
            {withdrawing ? (
              <Loader2 className="spinner-busy size-4" aria-hidden="true" />
            ) : (
              <Undo2 className="size-4" aria-hidden="true" />
            )}
            {formatMessage(
              withdrawing
                ? "hostedAgents.quickAdd.withdrawing"
                : "hostedAgents.quickAdd.withdrawAction"
            )}
          </Button>
        ) : isDisconnected ? null : (
          <Button
            ref={requestBtnRef}
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline || !canRequestPersonal}
            aria-busy={pending || undefined}
            aria-label={formatMessage(
              isDeclined
                ? "hostedAgents.quickAdd.requestAgainAria"
                : "hostedAgents.quickAdd.requestActionAria",
              {
                name: row.agent.displayName,
                handle: row.agent.handle,
              }
            )}
            onClick={() => {
              wantsFocusRef.current = true;
              onRequest();
            }}
            data-testid="quick-add-personal-button"
            data-agent-id={row.agent.id}
          >
            {pending && <Loader2 className="spinner-busy size-4" aria-hidden="true" />}
            {formatMessage(
              pending
                ? "hostedAgents.quickAdd.requesting"
                : isDeclined
                  ? "hostedAgents.quickAdd.requestAgain"
                  : "hostedAgents.quickAdd.requestAction"
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

export function ChannelAgentInviteTab({
  channelId,
  channelName,
  viewerRole,
  directory,
  offline,
  query,
  onClose,
  onAgentAdded,
  onOpenGuide,
  onBusyChange,
  seats,
  teamAi,
  invites,
}: {
  channelId: string;
  channelName: string;
  viewerRole: MembershipRole | undefined;
  directory: Directory;
  offline: boolean;
  query: string;
  onClose: () => void;
  onAgentAdded?: (handle: string) => void;
  onOpenGuide: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** 채널에 앉히는 일. 「사람」 칸과 나눠 쓴다. */
  seats: ChannelSeats;
  /** 「우리 팀」 묶음(시안 W1). 초대를 받는 서버에서만 온다. */
  teamAi?: ReactNode;
  /** 「다른 곳에서 쓰는 에이전트」 묶음(시안 W1). 있으면 옛 안내(「다른 에이전트 연결하기」 · 빈 목록 · 지원 안내)를 대신한다. */
  invites?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const ctrl = useChannelAgentQuickAddController({
    channelId,
    viewerRole,
    directory,
    offline,
    query,
    onAgentAdded,
  });

  useEffect(() => {
    onBusyChange?.(ctrl.anyBusy);
  }, [ctrl.anyBusy, onBusyChange]);

  const restrictedState = resolveQuickAddRestrictedState(ctrl.teamData, channelName);
  const restrictedReason = restrictedState?.reason ?? null;
  const restrictedBanner = restrictedState?.banner ?? null;

  // 안내가 「여기서는 바로 넣을 수 없어요」라고 말하는 동안에는 그 곁에 넣는 단추를 세우지 않는다.
  const outsideRows =
    ctrl.isAdmin && !ctrl.teamFailed && restrictedState === null && (invites !== undefined || !ctrl.teamUnsupported)
      ? seats.outside([...(ctrl.teamData?.candidates ?? []), ...ctrl.filteredTeamCandidates], query)
      : [];
  const teamCount = ctrl.isAdmin ? ctrl.filteredTeamCandidates.length + outsideRows.length : 0;
  const hasPersonalCards = ctrl.personalRows.length > 0;
  const loading = ctrl.loading || (ctrl.isAdmin && seats.loading);
  const isEmpty =
    invites === undefined && !loading && teamCount === 0 && !hasPersonalCards && !(ctrl.isAdmin && ctrl.teamFailed);

  return (
    <div className="flex flex-col gap-4" data-testid="channel-agent-invite-tab">
      {offline && (
        <p
          id={QUICK_ADD_OFFLINE_ID}
          className="flex items-start gap-2 rounded-lg bg-sheet px-3 py-2 text-label text-warn"
          role="status"
          data-testid="quick-add-offline"
        >
          <WifiOff className="mt-1 size-4 shrink-0" aria-hidden="true" />
          <span className="break-keep">
            {formatMessage("hostedAgents.quickAdd.offline")}
          </span>
        </p>
      )}

      {invites === undefined && ctrl.isAdmin && ctrl.teamUnsupported && (
        <p
          className="flex items-start gap-2 rounded-lg bg-sheet px-3 py-2 text-label text-ink-muted"
          role="status"
          data-testid="quick-add-server-unsupported"
        >
          <Info className="mt-1 size-4 shrink-0" aria-hidden="true" />
          <span className="break-keep">
            {formatMessage("hostedAgents.quickAdd.serverUnsupportedDesktop")}
          </span>
        </p>
      )}

      {ctrl.isAdmin && restrictedBanner && (
        <p
          className="flex items-start gap-2 rounded-lg bg-sheet px-3 py-2 text-label text-ink-muted"
          role="status"
          data-testid="quick-add-restricted-banner"
          data-reason={restrictedReason}
        >
          {restrictedReason === "is_confidential" ? (
            <Lock className="mt-1 size-4 shrink-0" aria-hidden="true" />
          ) : (
            <Info className="mt-1 size-4 shrink-0" aria-hidden="true" />
          )}
          <span className="break-keep">
            {formatMessage(restrictedBanner.key, restrictedBanner.values as never)}
          </span>
        </p>
      )}

      {ctrl.isAdmin && ctrl.teamFailed && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-sheet px-3 py-2 text-label text-warn"
          role="alert"
          data-testid="quick-add-team-failed"
        >
          <span className="flex min-w-0 flex-1 items-start gap-2">
            <AlertCircle className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-keep">
              {formatMessage("hostedAgents.quickAdd.teamLoadFailed")}
            </span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="ml-auto shrink-0"
            disabled={offline}
            busy={ctrl.teamFetching}
            onClick={() => void ctrl.retryTeamList()}
            data-testid="quick-add-team-retry"
          >
            {!ctrl.teamFetching && <RefreshCw className="size-4" aria-hidden="true" />}
            {formatMessage("hostedAgents.quickAdd.retry")}
          </Button>
        </div>
      )}

      {invites === undefined && !ctrl.isAdmin && (
        <p
          className="flex items-start gap-2 rounded-lg bg-sheet px-3 py-2 text-label text-ink-muted"
          data-testid="quick-add-member-team-notice"
        >
          <Info className="mt-1 size-4 shrink-0" aria-hidden="true" />
          <span className="break-keep">
            {formatMessage("hostedAgents.quickAdd.teamAdminOnly")}
          </span>
        </p>
      )}

      {teamAi}

      {loading ? (
        <div aria-hidden="true" data-testid="quick-add-skeleton">
          <ListGroup
            label={
              <span className="inline-block h-2 w-8 rounded-sm bg-surface-hover align-middle" />
            }
            surface="sheet"
          >
            <ListRowSkeleton testId="skeleton-row" />
            <ListRowSkeleton testId="skeleton-row" />
          </ListGroup>
        </div>
      ) : isEmpty ? (
        <div
          className="flex flex-col items-center gap-2 rounded-lg bg-sheet px-4 py-6 text-center"
          data-testid="quick-add-empty"
        >
          <span
            className="grid size-control-lg place-items-center rounded-md bg-surface text-ink-muted shadow-sm"
            aria-hidden="true"
          >
            <Bot className="size-6" />
          </span>
          <p className="font-semibold text-ink">
            {formatMessage("hostedAgents.quickAdd.emptyHeadline")}
          </p>
          <p className="max-w-xs break-keep text-meta text-ink-muted">
            {formatMessage("hostedAgents.quickAdd.emptyDetailDesktop")}
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="mt-2"
            onClick={onOpenGuide}
            data-testid="quick-add-empty-connect"
          >
            <Plug className="size-4" aria-hidden="true" />
            {formatMessage("hostedAgents.quickAdd.connectOther")}
          </Button>
        </div>
      ) : (
        <>
          {teamCount > 0 && (
            <section className="flex flex-col gap-2" data-testid="quick-add-team-section">
              <div className="flex items-baseline justify-between gap-2 px-4">
                <h3 className="text-meta font-semibold text-ink-muted">
                  {formatMessage("hostedAgents.quickAdd.teamGroup")}{" "}
                  <span className="font-normal" data-numeric>{teamCount}</span>
                </h3>
                <span className="text-meta text-ink-muted">
                  {formatMessage("hostedAgents.quickAdd.teamGroupNote")}
                </span>
              </div>
              <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
                {ctrl.filteredTeamCandidates.map((candidate) => (
                  <TeamAgentCard
                    key={candidate.connectionId}
                    candidate={candidate}
                    channelInfo={ctrl.teamData?.channel ?? null}
                    channelName={channelName}
                    offline={offline}
                    pending={ctrl.pendingTeamIds.has(candidate.connectionId)}
                    liveInList={ctrl.liveTeamConnectionIds.has(candidate.connectionId)}
                    serverUnsupported={ctrl.teamUnsupported}
                    state={ctrl.teamStates.get(candidate.connectionId)}
                    onAdd={() => void ctrl.approveTeam(candidate)}
                    onRecheck={() => void ctrl.recheckTeam(candidate)}
                    onGoToChannel={onClose}
                  />
                ))}
                {outsideRows.map((member) => (
                  <OutsideSeatRow
                    key={member.id}
                    member={member}
                    directory={directory}
                    seats={seats}
                    offline={offline}
                    onAdded={onAgentAdded}
                    onGoToChannel={onClose}
                  />
                ))}
              </div>
            </section>
          )}

          {hasPersonalCards && (
            <section className="flex flex-col gap-2" data-testid="quick-add-personal-section">
              <div className="flex items-baseline justify-between gap-2 px-4">
                <h3 className="text-meta font-semibold text-ink-muted">
                  {formatMessage("hostedAgents.quickAdd.myGroup")}{" "}
                  <span className="font-normal" data-numeric>{ctrl.personalRows.length}</span>
                </h3>
                <span className="text-meta text-ink-muted">
                  {formatMessage("hostedAgents.quickAdd.myGroupNote")}
                </span>
              </div>
              <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
                {ctrl.personalRows.map((row) => (
                  <PersonalAgentCard
                    key={row.agent.id}
                    row={row}
                    channelName={channelName}
                    offline={offline}
                    canRequestPersonal={ctrl.canRequestPersonal}
                    pending={ctrl.pendingPersonalIds.has(row.agent.id)}
                    withdrawing={ctrl.withdrawingPersonalIds.has(row.agent.id)}
                    state={ctrl.personalStates.get(row.agent.id)}
                    otherAdminPresent={ctrl.otherAdminPresent}
                    channelHasGuests={ctrl.channelHasGuests}
                    channelIsConfidential={ctrl.channelIsConfidential}
                    onRequest={() => void ctrl.requestPersonal(row)}
                    onWithdraw={() => void ctrl.withdrawPersonal(row)}
                    onRecheck={() => void ctrl.recheckPersonal(row)}
                    onGoToChannel={onClose}
                  />
                ))}
              </div>
            </section>
          )}

          {invites === undefined && <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenGuide}
            className="h-auto justify-start rounded-lg px-2 py-2 text-left text-label font-semibold"
            data-testid="quick-add-connect-other"
          >
            <Plug className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
            <span className="flex-1">
              {formatMessage("hostedAgents.quickAdd.connectOther")}
            </span>
            <ChevronRight className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
          </Button>}
        </>
      )}

      {invites}
    </div>
  );
}
