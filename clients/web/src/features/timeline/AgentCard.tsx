import { ExpressionApprovalCard } from "@/features/expressions/ExpressionApprovalCard";
import { expressionApprovalPayload, expressionResultPayload, expressionRunOf } from "@/features/expressions/cards";
import { ExpressionPlanCard } from "@/features/expressions/ExpressionPlanCard";
import { ExpressionSetApprovalCard } from "@/features/expressions/ExpressionSetApprovalCard";
import { EXPRESSION_SET_ACTION_ID } from "@momo/core/features/expressions/set";
import { EXPRESSION_SET_PLAN_ACTION_ID, expressionSetFromProps, expressionSetPlanFromProps, expressionSetResultFromProps } from "@momo/core/features/expressions/setWire";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useSession } from "@/app/session";
import { seedComposerText } from "@/features/chat/draftStore";
import {
  EXPIRED_CARD_COPY,
  REPROPOSE_LABEL,
  expiryPhase,
  reproposeDraft,
  reproposeTarget,
  cardReproposeReason,
  type ReproposeReason,
} from "@momo/core/features/approvals/expiry";
import {
  ACCESS_WIDENING_NOTE,
  isAccessWideningRow,
  isWorkspaceWideAction,
  WORKSPACE_WIDE_LABEL,
  WORKSPACE_WIDE_NOTE,
  WORKSPACE_WIDE_VALUE,
} from "@momo/core/features/approvals/actionRows";
import { uuidEq, type Approval } from "@momo/core/lib/api";
import { canDecideApproval } from "@momo/core/features/approvals/canDecide";
import { attachParticle } from "@momo/core/lib/koreanParticle";
import { useExpiryNow } from "./useExpiryNow";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  Check,
  ClipboardCheck,
  KeyRound,
  ShieldQuestion,
  Terminal,
  Zap,
} from "lucide-react";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { useOffline } from "@/features/common/useOffline";
import { useApprovalBlockedLine } from "@/features/common/blockedLines";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import type { OpenWorkSession } from "@/features/work/openWorkSession";
import {
  approvalCardNote,
  waitsForParticipant,
  type ApprovalCardNote,
} from "@momo/core/features/timeline/approvalNote";
// 영수증 문장은 **인박스와 같은 함수**가 짓는다 (design-review M-3). 이 카드가
// 결정한 뒤 말할 문장은 인박스 목록이 같은 원장 응답에 대해 말하는 문장과 같아야
// 하고, 그 판정은 이미 거기 landing 해 있다(원장에 적힌 **방향**까지 말한다:
// 내가 승인을 눌렀는데 원장에 거부가 적혀 있을 수 있다). 앞 판의 이 카드는
// `outcome.note` 만 읽었는데 그 필드는 409(이미 결정됨)에만 실리므로, **성공한
// 결정에는 영수증이 아예 없었다** — 리뷰가 「가장 값어치 있는 문장」이라 부른 그
// 줄이 웹에서는 그려지지도 않고 있었다.
import { decisionNote } from "@/features/inbox/approvalsPanel";
import {
  formatCount,
  formatMicroUsd,
  formatPayloadRow,
  formatToolVerb,
  resolveApprovalStatus,
  type AgentApprovalCardModel,
  type AgentCardModel,
  type AgentToolCard,
  type AgentTurnCard,
  type ApprovalStatus,
  type PayloadDetail,
} from "@momo/core/features/timeline/agentCardModel";
import {
  LOGIN_HANDOFF_DECISION_KEY,
  LOGIN_HANDOFF_DEPLOYMENT_KEY,
  loginHandoffNote,
  loginHandoffOutcomeDetailKey,
  loginHandoffSeeksControl,
  loginHandoffStoppedKey,
  loginHandoffTitle,
  loginHandoffWaitingKey,
  type LoginHandoffCard,
  type LoginHandoffNote,
} from "@momo/core/features/timeline/loginHandoffCard";
import {
  COMPLETION_CHECK_OUTCOME_LABEL_KEY,
  COMPLETION_CHECK_TONE,
  COMPLETION_GATE_SURFACE_LABEL_KEY,
  completionCellChecks,
  completionCheckCounts,
  completionGateColumns,
  completionReportTitle,
  formatElapsed,
  WORKED_ELAPSED_LABEL_KEY,
  type CompletionCheck,
  type CompletionCheckOutcome,
  type CompletionReportCard,
} from "@momo/core/features/timeline/completionReportCard";
import { COMPLETION_TONE_CLASS } from "./completionTone";
import { spawnHostGate } from "@momo/core/features/timeline/spawnHostChoice";
import {
  ApprovalChip,
  CompletionReportChip,
  LoginHandoffChip,
  StreamCaret,
  TurnChip,
} from "./StatusChip";
import {
  ApprovalActions,
  LinkOnce,
  focusDecisionControl,
} from "./ApprovalActions";
import { ActionResultBody } from "./ActionResultCard";
import { AvatarPreviewBlock } from "./AvatarPreviewBlock";
import { hasProfileAvatarPreview } from "@momo/core/features/approvals/avatarPreview";
import {
  approvalRoleCopy,
  roleRequiredCopy,
} from "@momo/core/features/approvals/actionRole";
import type { SecretOnce } from "@momo/core/features/approvals/secretOnce";
import { APPROVAL_NOTE_TONE_CLASS } from "./approvalNoteTone";
import {
  TEAM_AI_PROPOSAL_AUTHORITY_KEY,
  TEAM_AI_PROPOSAL_LABEL_KEY,
  teamAiProposalLine,
} from "@momo/core/features/timeline/teamAi";
import {
  approvalHeadTitle,
  resolveApprovalCard,
  rationaleTag,
} from "@momo/core/features/timeline/agentInitiative";
import { teamAiNameOf } from "@momo/core/features/settings/teamAiName";
import { useMaskCard } from "@/features/moderation/maskCard";
import { MessagePreviewLink } from "./MessagePreviewLink";
import {
  rememberSettledApproval,
  useSettledApproval,
} from "./settledApprovals";
import { FoldedValue } from "./FoldToggle";
import {
  isSurfaceProvided,
  serverSurface,
} from "@momo/core/features/capabilities/serverSurfaces";
import { approvalBundleCard, approvalBundleContext, openApprovalDecisionStage } from "@/features/decisionStage/stageEntry";
import { requestBundleModel, requestBundleState, runBundleCanDecide, type RequestBundleModel } from "@momo/core/features/timeline/requestBundle";
import { useChannelRuns } from "@/features/agents/agentRunProgressStore";
import { RequestBundleCard } from "./RequestBundleCard";
import { useBlockedReason } from "@/features/common/BlockedReason";

// =============================================================================
// Agent card (R-1 §4). Structured, calm, dense: a title row (icon, name, status
// chip), then typed key/value rows, then a disclosure, then the ledger action.
//
// It is the BODY of an agent message, not a floating panel: MessageRow keeps
// the shared grid, avatar and typography, and this only fills the body slot
// (design-taste-web §9, "same grid, same typography").
//
// Two primitives are deliberately not Radix, each for a stated reason:
//   - the disclosure is native <details>/<summary>. That IS the platform
//     disclosure primitive: it already ships the open state and the Space/Enter
//     keyboard path, so Radix Collapsible would only re-implement it behind a
//     dependency.
//   - the approve/reject confirmation is an inline two-step row rather than
//     AlertDialog, which is not in this client's dependency set. The guard the
//     rule actually asks for is intact (no decision fires on a single
//     unguarded click), and keeping the confirmation in the row keeps it next
//     to the evidence the human is judging instead of covering it with a modal.
// =============================================================================

/**
 * One typed key/value row. Never a raw JSON blob (design-taste-web §8).
 *
 * 내보내는 이유는 `ActionResultCard.tsx` 가 같은 행을 그리기 때문이다. 그 파일이
 * 자기 행을 다시 지으면 한 타임라인 안에서 승인 카드의 행과 결과 카드의 행이
 * 다른 여백·다른 정렬로 서고, 그 차이는 아무 뜻도 나르지 않는다.
 */
export function LabeledRow({
  label,
  children,
  testId,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="flex flex-wrap items-baseline gap-2 px-3 py-1"
      data-testid={testId}
    >
      {/* 이름표가 에이전트의 이름을 부르기도 한다(#8097). 이름이 길면 이름표가 접히고, 값의 자리는 절반보다 좁아지지 않는다. */}
      <dt className="max-w-1/2 shrink-0 break-keep break-words text-meta text-ink-muted">{label}</dt>
      <dd className="min-w-0 flex-1 break-keep break-words text-body text-ink">
        {children}
      </dd>
    </div>
  );
}

/**
 * Numeric row: mono, tabular, right aligned so the column reads down. Values
 * change at data speed, there is no count-up animation.
 */
function NumericRow({
  label,
  value,
  note,
  testId,
}: {
  label: string;
  value: string;
  note?: string;
  testId?: string;
}) {
  return (
    <div
      className="flex items-baseline justify-between gap-3 px-3 py-1"
      data-testid={testId}
    >
      <dt className="shrink-0 text-meta text-ink-muted">{label}</dt>
      <dd className="min-w-0 text-right">
        <span data-numeric className="font-mono text-meta text-ink">
          {value}
        </span>
        {note && <span className="ml-2 text-meta text-ink-muted">{note}</span>}
      </dd>
    </div>
  );
}

/**
 * Disclosure over the payload. What is behind it is the PUBLIC field set plus
 * an honest count of what the server sent and this client will not interpret.
 * Tool arguments, execution paths, grants and credentials never render, folded
 * or not (ADR-0112 basic mode, design-taste-web §9).
 */
function PayloadDisclosure({ detail }: { detail: PayloadDetail }) {
  const formatMessage = useFormatMessage();
  if (detail.rows.length === 0 && detail.withheld === 0) return null;
  return (
    <details className="border-t border-line" data-testid="agent-payload">
      <summary className="cursor-pointer px-3 py-2 text-meta text-ink-muted row-wash focus-visible:focus-ring">
        {formatMessage("timeline.card.rawData")}
      </summary>
      <dl className="pb-2">
        {detail.rows.map((detailRow) => {
          const row = formatPayloadRow(formatMessage, detailRow);
          return <LabeledRow key={detailRow.labelKey} label={row.label}>
            {/* 값에는 예산이 붙는다 (U4-e · 진단 H-8 「에이전트 카드 값 무제한」).
                행의 **개수**가 아닌 이유는 코어의 `payloadDetail`이 이름 붙은
                필드만 만들어 개수가 이미 유한하기 때문이다 — 무한한 축은 값의
                길이이고, 여러 줄짜리 결정 사유 하나가 카드를 본문보다 크게
                만든다 (fold.ts `CARD_FOLD`). */}
            <FoldedValue text={row.value} testId="agent-payload-fold" />
          </LabeledRow>;
        })}
      </dl>
      <p className="px-3 pb-2 text-meta text-ink-muted">
        {detail.withheld > 0 && (
          <span data-numeric data-testid="agent-payload-withheld">
            {formatMessage("timeline.card.withheld", { count: formatCount(detail.withheld) })}{" "}
          </span>
        )}
        {formatMessage("timeline.card.withheldExplanation")}
      </p>
    </details>
  );
}

function timeLabel(atMs: number): string {
  const d = new Date(atMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}`;
}

/**
 * Short ledger handle for the audit trail line (R-1 §4): the settled row reads
 * "누가 · 언제 · 원장 #xxxx", which is the visible end of the hash-chained
 * approval audit rather than a decoration.
 */
function ledgerHandle(approvalId: string): string {
  return approvalId.replace(/-/g, "").slice(0, 4).toLowerCase();
}

/**
 * 재개 제안이 설명할 것. 승인이 아니라 **다음에 무엇이 일어나는가**의 안내이므로
 * 가장 조용한 격을 쓴다(`guidance`).
 */
const RESUME_OFFER_COPY_KEY = "timeline.card.resumeOffer" as const;

/**
 * 카드의 한 줄을 **격에 맞는 옷으로** 그린다 (design-review M-3).
 *
 * 영수증·재개 안내·원장 없음 고지가 모두 `text-meta text-ink-muted` 한 벌이면
 * 가장 중요한 영수증이 가장 조용한 차림으로 묻히므로, 성격에 따라 톤을 분리한다.
 *
 * 격은 코어가 정하고(`APPROVAL_NOTE_TONE_ORDER`) 이 함수가 옷을 입힌다. **어느
 * 옷인지는 이 파일이 아니라 `approvalNoteTone.ts`가 답한다** (#1429): 그 표가
 * 코어의 역할(`APPROVAL_NOTE_TONE_SPEC`)을 이 팔레트의 토큰으로 옮기고,
 * `approvalNoteTone.test.ts`가 `tokens.css`를 파싱해 그 옮김이 옳은지 잰다.
 *
 *   * `receipt` — 본문 크기의 `text-ink`. 카드 안에서 크기로 올라오는 유일한
 *     문장이고, 그 이유는 이것이 **방금 내가 한 되돌릴 수 없는 행동의 기록**이기
 *     때문이다. 앞에 체크 아이콘이 서서 훑는 눈이 이 줄을 먼저 잡는다.
 *   * `blocked` — `text-warn`. 위험이 아니라 **때**의 문제이므로 danger가 아니고,
 *     조용한 안내에 묻히면 사람이 버튼을 계속 누르므로 muted도 아니다. 컴포저의
 *     오프라인 줄과 같은 톤이라 한 화면에서 두 자리가 같은 사실을 같은 색으로 말한다.
 *
 *     이 클라 **안에서만** 성립하는 논거다. 폰은 같은 톤을 본문 잉크로 그리고 그것도
 *     옳다 — 이 팔레트에서 「사람이 할 일이 남아 있다」를 지는 것은 `--accent`라
 *     `--warn`이 「안정 상태가 아니다」(저하·유동 포함 — thinking/streaming 턴 칩이
 *     그 사례)로 비어 있는 반면, 폰에서는 그 두 역할이
 *     `warn` 한 토큰에 겹친다. 판정과 근거는 코어 `approvalNote.ts` §색 계약.
 *   * `guidance` — 앞과 같은 `text-ink-muted`. 이 톤은 바뀌지 않았다: 길 안내는
 *     원래 이 격이 맞았고, 문제는 나머지 둘이 여기까지 내려와 있던 것이었다.
 *
 * `role`도 격을 따른다. 영수증만 `status` 다 — 방금 일어난 일을 보조기술에 알려야
 * 하는 것은 그 줄 하나이고, 나머지 둘은 화면에 서 있는 조건이지 방금 일어난 일이
 * 아니다.
 */
function ApprovalNoteLine({
  note,
  testIdPrefix = "approval-note",
}: {
  note: ApprovalCardNote | LoginHandoffNote;
  /**
   * 로그인 핸드오프 카드가 같은 격 체계를 쓰되 자기 이름으로 지목되게 한다.
   * 한 타임라인에 두 카드가 함께 서 있을 때 훅 하나가 두 요소에 답하면 안 된다
   * (`ApprovalActions`의 `testIdPrefix`와 같은 이유).
   */
  testIdPrefix?: string;
}) {
  const receipt = note.tone === "receipt";
  return (
    <p
      role={receipt ? "status" : undefined}
      data-testid={`${testIdPrefix}-${note.kind}`}
      data-tone={note.tone}
      className={cn(
        "border-t border-line px-3 py-2",
        APPROVAL_NOTE_TONE_CLASS[note.tone]
      )}
    >
      {/* 인라인이고 `align-text-bottom`이다: flex로 세우면 두 줄로 접히는 문장에서
          아이콘이 첫 줄이 아니라 상자 전체를 기준으로 서고, 세로 오프셋을 손으로
          주는 것은 이 레포의 고정 스케일 밖 값이 된다(U4-4R W-1: 스케일 밖 클래스는
          컴파일되지 않는다). */}
      {receipt && (
        <Check
          className="mr-2 inline size-4 align-text-bottom"
          aria-hidden="true"
        />
      )}
      {note.text}
    </p>
  );
}

/**
 * 「다시 요청」 단추 (#3738, #4986). 승인이 죽었거나 일이 안 됐을 때 사람이 할 수 있는 일은 하나다: 그
 * 에이전트에게 다시 해 달라고 청하는 것. 버튼은 **입력창에 초안을 넣을 뿐 보내지 않는다** — 멘션 한 줄이라도
 * 사람의 이름으로 나가는 메시지이고, 보내기 전에 한 줄을 덧붙일 수 있어야 한다. 입력창에 쓰던 글이 있으면
 * 덮지 않고 그 사실을 말한다(`seedComposerText`). 이유(`reason`)마다 초안 문장이 다르고, 생략하면 만료다.
 */
function ReproposeButton({
  target,
  reason,
  className,
}: {
  target: NonNullable<ReturnType<typeof reproposeTarget>>;
  reason?: ReproposeReason;
  className: string;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const [result, setResult] = useState<"idle" | "seeded" | "busy">("idle");
  const { agent, channelId } = target;
  return (
    <div className={className}>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="tap-target self-start"
        data-testid="approval-repropose"
        onClick={() =>
          setResult(
            seedComposerText(
              workspaceId,
              channelId,
              reproposeDraft(agent.handle, reason)
            )
              ? "seeded"
              : "busy"
          )
        }
      >
        {REPROPOSE_LABEL}
      </Button>
      {result === "seeded" && (
        <p
          role="status"
          className="text-meta text-ink-muted"
          data-testid="approval-repropose-note"
        >
          {formatMessage("timeline.card.reproposeSeeded", {
            agent: attachParticle(agent.displayName, "subject"),
          })}
        </p>
      )}
      {result === "busy" && (
        <p
          role="status"
          className="text-meta text-ink-muted"
          data-testid="approval-repropose-note"
        >
          {formatMessage("timeline.approval.reproposeBusy")}
        </p>
      )}
    </div>
  );
}

/**
 * 만료된 승인 카드가 컨트롤 대신 서는 자리 (#3738). 승인은 죽었으니 이유 문장 아래에 「다시 요청」이 선다.
 */
function ExpiredApprovalFooter({
  card,
  directory,
  repropose,
}: {
  card: AgentApprovalCardModel;
  directory: Directory;
  /** 코어 한 표(`cardReproposeReason`)가 이 만료 카드에 「다시 요청」을 건네는가(만료 카드의 이유는 만료뿐이라 null 이 아니면 건넨다). */
  repropose: boolean;
}) {
  const target = reproposeTarget(card, directory);
  return (
    <div data-testid="approval-expired">
      <p className="sr-only">{EXPIRED_CARD_COPY}</p>
      {repropose && target !== null && (
        <ReproposeButton target={target} className="flex flex-col gap-1" />
      )}
    </div>
  );
}

/**
 * 거부·실패로 닫힌 카드의 다음 행동 (#4986). 요청 고리 상태표(agent-request-loop §2.2)는 두 상태의 다음
 * 행동을 「다시 요청」으로 정한다. 무슨 일인지는 카드 본문(`request-bundle-result`)이 이미 말하므로 여기는
 * 단추만 선다 — 만료처럼 이유 문장을 덧붙이면 같은 카드에 문장이 둘이다. 단추를 세울 수 없으면 서 있을 것이 없다.
 */
function ClosedCardNextAction({
  card,
  directory,
  reason,
}: {
  card: AgentApprovalCardModel;
  directory: Directory;
  reason: ReproposeReason;
}) {
  const target = reproposeTarget(card, directory);
  if (target === null) return null;
  return (
    <div data-testid="approval-closed-next">
      <ReproposeButton target={target} reason={reason} className="flex flex-col gap-1" />
    </div>
  );
}

const NO_LEDGER_APPROVALS: readonly Approval[] = [];

function ApprovalBody({
  card,
  directory,
  askFace,
  onExpandAsk,
  onOpenStage,
  viewerMemberId,
}: {
  card: AgentApprovalCardModel;
  directory: Directory;
  askFace?: React.ReactNode;
  onExpandAsk?: () => void;
  onOpenStage?: () => void;
  viewerMemberId?: string;
}) {
  const { session, workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const [local, setLocal] = useState<{
    status: ApprovalStatus;
    decidedAtMs?: number;
    decidedByMemberId?: string;
    note?: string;
    /**
     * 결정 응답이 한 번 실어 준 1회 값 (ADR-0186 D4 · 부록 C).
     *
     * **이 state 가 그 값이 사는 유일한 자리다.** `card` 에도 store 에도
     * localStorage 에도 URL 에도 쓰지 않는다. 이 컴포넌트가 언마운트되면
     * — 탭을 닫든 새로고침하든 채널을 옮기든 — 값은 그대로 사라지고,
     * 남는 것은 영속 카드의 「1회 표시됐어요」뿐이다(부록 B).
     *
     * 자리가 `ApprovalActions` 안이 아니라 **여기**인 이유: 결정이 확정되면
     * 아래 footer 가 컨트롤에서 영수증 줄로 바뀌면서 그 컴포넌트가 언마운트된다.
     * 값을 거기 두면 그려야 할 바로 그 순간에 잃는다.
     */
    secretOnce?: SecretOnce;
  } | null>(null);
  // 결정 영수증의 두 번째 자리 (#3771). `local`은 이 마운트의 것이고 1회 값을 든다.
  // 마운트가 바뀌어도(가상 리스트가 행을 내렸다 올릴 때) 결정을 잃지 않게, 영수증은
  // 승인 id로 키 잡은 저장소에도 둔다. 서버가 메시지 `props`를 방송하지 않으므로
  // 낡은 `pending` 스냅샷이 방금 한 결정을 덮는 일을 여기서 막는다.
  const remembered = useSettledApproval(card.approvalId);
  const receipt = local ?? remembered;
  const receiptNote = local === null && remembered?.noteKey ? formatMessage(remembered.noteKey) : receipt?.note;
  // 카드 자신. y/n 단축키가 결정 버튼에 초점을 놓는 범위이고, 기한이 지날 때 초점을
  // 받는 자리다.
  const cardRef = useRef<HTMLElement | null>(null);
  const approvalsProvided = isSurfaceProvided("approvals");
  // 결정은 REST POST로 나간다. 「레일이 붙어 있는가」와 「이 요청이 나갈 수 있는가」는
  // 다른 질문이고, 승인에는 기한이 있으므로 후자를 물어야 한다 — 웹소켓이 잠깐
  // 끊겼다는 이유로 컨트롤을 감추면 할 수 있는 결정을 못 하고 만료될 수 있다.
  // 폰의 `useOnline.ts` 가 같은 판단을 NetInfo로 한다.
  const offline = useOffline();
  const blockedLine = useApprovalBlockedLine();

  const resolvedStatus = resolveApprovalStatus(receipt?.status ?? null, card.status);
  // 기한 (#3738). 카드 메시지는 스냅샷이라 서버가 승인을 만료시켜도 이 카드의
  // status 는 저절로 바뀌지 않는다. 기한이 지난 대기 카드를 「만료」로 읽는 것은
  // 이 시계의 일이다. 이미 끝난 카드·재개 제안은 시계를 돌리지 않는다.
  const watchesExpiry = resolvedStatus === "pending" && !card.isResumeOffer && requestBundleState({
    ...card.bundle, status: receipt?.status ?? card.bundle?.status ?? resolvedStatus,
  }) === "approval";
  const nowMs = useExpiryNow(card.expiresAtMs, watchesExpiry);
  const phase = watchesExpiry ? expiryPhase(card.expiresAtMs, nowMs) : "none";
  // 서버가 보는 사람에게 「못 한다」고 한 승인(원장 `canDecide:false` 또는 run 진행 bundle의 `canDecide:false`)은 카드 props가
  // 아무 말이 없어도 인라인 결정 컨트롤을 거둔다. 카드 props는 모든 멤버에게 같게 방송돼서 사람마다 다른 값은 여기에만 있다.
  const queryClient = useContext(QueryClientContext);
  const pendingApprovals = useSyncExternalStore(
    (onStoreChange) =>
      queryClient === undefined ? () => {} : queryClient.getQueryCache().subscribe(onStoreChange),
    () =>
      queryClient?.getQueryData<readonly Approval[]>(["approvals", workspaceId, "pending"]) ??
      NO_LEDGER_APPROVALS,
    () => NO_LEDGER_APPROVALS
  );
  const ledgerApproval =
    card.approvalId === null
      ? undefined
      : pendingApprovals.find((candidate) => uuidEq(candidate.id, card.approvalId as string));
  const reversible = ledgerApproval?.isReversible === false ? false : card.isReversible ?? ledgerApproval?.isReversible;
  const effectiveCard = reversible === card.isReversible ? card : { ...card, isReversible: reversible };
  const ledgerCanDecide =
    ledgerApproval === undefined
      ? undefined
      : canDecideApproval(ledgerApproval, viewerMemberId ?? session.member.id);
  const channelRuns = useChannelRuns(card.channelId ?? null);
  const run = channelRuns.find((candidate) => runBundleCanDecide(candidate, card.approvalId) !== undefined);
  const context = approvalBundleContext(card, session.member, directory, run, ledgerCanDecide);
  const isAdmin = context.isWorkspaceAdmin;
  const bundle = card.isResumeOffer ? undefined : requestBundleModel(
    approvalBundleCard(effectiveCard, receipt), { ...context, formatMessage, nowMs }
  );
  const terminalStatus: Partial<Record<NonNullable<typeof bundle>["state"], ApprovalStatus>> = {
    done: "approved", executing: "approved", declined: "rejected", expired: "expired", failed: "cancelled", cancelled: "cancelled",
  };
  const status: ApprovalStatus = bundle ? terminalStatus[bundle.state] ?? resolvedStatus : phase === "expired" ? "expired" : resolvedStatus;
  const settled = status !== "pending";
  // 컨트롤 대신 「다시 제안」이 설 자리: 만료됐고, 결정할 대상이 있는 도구·행동 승인.
  const expired =
    status === "expired" && card.approvalId !== null && !card.isResumeOffer;
  // 시계가 돌아 카드가 **보는 도중** 만료되면 포커스를 쥔 컨트롤이 사라진다. 초점이
  // 문서 처음으로 떨어지지 않게 카드가 받는다(403 착지와 같은 자리, `onLandOnCard`).
  // 이미 만료된 채 마운트된 카드는 초점을 훔치지 않는다 — 전이에서만 움직인다.
  const wasExpired = useRef(expired);
  useEffect(() => {
    if (expired && !wasExpired.current) {
      const active = document.activeElement;
      if (active === document.body || cardRef.current?.contains(active)) {
        cardRef.current?.focus();
      }
    }
    wasExpired.current = expired;
  }, [expired]);
  const decidedAtMs = receipt?.decidedAtMs ?? card.decidedAtMs;
  const decidedById = receipt?.decidedByMemberId ?? card.decidedByMemberId;
  const decidedBy = decidedById ? memberFor(directory, decidedById) : null;
  // 닫힌 카드의 다음 행동은 「다시 요청」이다 (#4986, 요청 고리 상태표 §2.2). 서는 조건의 표는 코어 한 곳(`cardReproposeReason`)이고 폰이
  // 같은 함수를 읽는다 (#5171): 만료는 영수증 줄이 없을 때만, 실패는 늘, 거부는 거부한 본인을 빼고. 거부는 방금 스스로 닫은 사람에게
  // 되돌릴 것이 없다(다음 행동은 요청한 쪽의 몫이다).
  const iDecided = decidedById !== undefined && uuidEq(decidedById, session.member.id);
  const reproposeReason = bundle ? cardReproposeReason(bundle.state, iDecided, receiptNote) : null;
  const nextAction =
    reproposeReason !== null ? (
      <ClosedCardNextAction card={card} directory={directory} reason={reproposeReason} />
    ) : null;

  // 카드를 올린 에이전트의 지금 이름. 팀 AI 카드의 두 줄(누가 제안했나 · 누가 쓴 사유인가)이 부른다(#8097).
  const agentName = teamAiNameOf(formatMessage, memberFor(directory, card.requestedByMemberId));
  const rationale = rationaleTag(formatMessage, card, agentName);

  // 카드가 컨트롤 대신 말할 줄. 판정도 순서도 코어가 진다 (design-review M-3).
  // 이 파일이 삼항 사슬로 들고 있던 동안 폰이 자기 파일에 같은 사슬을 갖고 있었고,
  // **웹에는 오프라인 갈래가 아예 없었다** — 끊긴 채로 버튼이 서 있고 누르면 실패
  // 행 하나가 남았다.
  const note = approvalCardNote({
    receiptNote: receiptNote ?? null,
    // 참여자 동의 카드(ADR-0217)의 결정자가 아닌 사람. 판정과 문장은 코어 한 곳이 지고, 묶음 카드의
    // 대기 줄(`bundle.waitingFor`)도 같은 문장을 읽는다.
    waitingForParticipant: waitsForParticipant(card.action, viewerMemberId),
    participantName: memberFor(directory, card.action?.targetMemberId)?.displayName,
    isResumeOffer: card.isResumeOffer,
    resumeOfferText: formatMessage(RESUME_OFFER_COPY_KEY),
    settled,
    hasTarget: card.approvalId !== null,
    // 이 표면은 대기 승인 목록을 구독하지 않는다(폰의 타임라인 카드는 한다).
    // 아는 것이 스냅샷뿐이므로, 스냅샷이 대기이면 여기서는 대기다.
    pendingHere: !settled,
    offline,
    offlineText: blockedLine,
    approvalsProvided,
    unsupportedText: `${serverSurface("approvals").absentReason} ${
      serverSurface("approvals").fallback
    }`,
 }, formatMessage);

  // 바로 정해도 되는지는 서버의 한 판정(`decision_mode`)이 먼저다. 그 말이 없는 카드는 되돌릴 수 있다고 확인된 일만 바로 정하고,
  // 되돌릴 수 없다고 확인된 일은 언제나 열어서 정한다.
  const mode = card.bundle?.decisionMode;
  const openStage = note === null && (reversible === false || mode === "open" || (mode !== "inline" && reversible !== true)) ? (event?: React.MouseEvent<HTMLButtonElement>) => {
    if (onOpenStage) { onOpenStage(); return; }
    openApprovalDecisionStage({ formatMessage, card: effectiveCard, member: session.member, directory, workspaceId,
      opener: event?.currentTarget ?? null, source: () => cardRef.current });
  } : undefined;
  return (
    <CardFrame
      sectionRef={cardRef}
      icon={<ShieldQuestion className="size-4" aria-hidden="true" />}
      // 먼저 제안 카드는 제목 끝의 짧은 꼬리표 하나로만 말한다(#4705). 제안자는 카드 작성자라 줄이 이미 말한다.
      title={approvalHeadTitle(formatMessage, card)}
      bundle={bundle}
      onOpenStage={openStage}
      decisionTime={decidedAtMs === undefined ? undefined : timeLabel(decidedAtMs)}
      askFace={askFace}
      onExpandAsk={onExpandAsk}
      chip={<ApprovalChip status={status} />}
      status={status}
      kind="approval"
      // 오프라인에서는 y/n 단축키도 꺼진다. 켜 두면 키가 무장까지 하고 확정이
      // 나가지 않는, 화면이 설명하지 못하는 상태가 만들어진다.
      keyboard={!onExpandAsk && !openStage && note === null && !expired && !settled && (bundle?.canDecide ?? true)}
      // y/n 은 한 번에 결정하지 않고 **버튼에 초점을 놓는다**(#3819): 키 하나로
      // 되돌릴 수 없는 결정이 나가지 않게, Enter/Space 가 결정을 만든다.
      // 이슈 1114: `y`도 버튼과 같은 문을 지난다. 자격 있는 호스트가 없으면 승인
      // 버튼은 막혀 있고(`aria-disabled`), 단축키가 그 너머로 열리지 않는다.
      onApprove={() => {
        if (expired) return;
        if (spawnHostGate(card.execution).canApprove) {
          focusDecisionControl(cardRef.current, "approve");
        }
      }}
      onReject={() => {
        if (!expired) focusDecisionControl(cardRef.current, "reject");
      }}
      detail={card.detail}
      // 「내 프로필 사진 바꾸기」(#4394): 사진과 한 문장은 서버 행 아래, 버튼 바로 위에 선다.
      // 결정이 난 카드에는 서지 않는다 — 사진은 결정 전에 보는 것이고 결과는 결과 카드가 말한다.
      note={
        !settled && hasProfileAvatarPreview(card.action) ? (
          <AvatarPreviewBlock
            card={card}
            agentName={
              memberFor(directory, card.requestedByMemberId)?.displayName ?? null
            }
          />
        ) : !settled && card.action?.messagePreview !== undefined ? (
          // 고정·고정 풀기 카드(#4705): 앞 120자만 보고 누르지 않게 전문으로 가는 문 하나.
          <MessagePreviewLink preview={card.action.messagePreview} />
        ) : undefined
      }
      footer={
        note !== null ? (
          <>
            {/* 묶음 카드의 대기 줄이 같은 문장을 이미 말하면 한 번 더 세우지 않는다(#4920).
                이 줄이 막는 일(결정 컨트롤·오프라인 문장·y/n 키)은 `note !== null`이 이어서
                맡으므로 보이는 줄만 접는다. */}
            {note.text !== bundle?.waitingFor && (settled && note.kind === "receipt"
              ? <div className="sr-only"><ApprovalNoteLine note={note} /></div>
              : <ApprovalNoteLine note={note} />)}
            {/* 버튼이 있던 자리에 링크가 선다 (ADR-0182 ① · ADR-0186 D4).
                영수증 **아래**인 것은 읽는 순서 때문이다: 방금 무엇이
                기록됐는지가 먼저이고, 그 결과로 받은 값이 그다음이다. */}
            {local?.secretOnce !== undefined && (
              <LinkOnce
                secret={local.secretOnce}
                className="border-t border-line"
              />
            )}
            {nextAction}
          </>
        ) : expired ? (
          <ExpiredApprovalFooter card={card} directory={directory} repropose={reproposeReason !== null} />
        ) : settled ? (
          // #3818: 서버가 이미 결정을 적은 카드(`props.status`·`decided_by`)는 영수증
          // 저장소가 몰라도 컨트롤이 서지 않는다. 결정 사실은 아래 원장 줄이 말한다.
          // 이 분기가 없던 때는 영수증(이번 세션의 결정)이 없는 옛 카드가 `note === null`로
          // 떨어져 거부/승인 버튼을 다시 그렸다.
          // 다만 거부·실패로 닫힌 카드는 컨트롤 대신 다음 행동(「다시 요청」)이 선다 (#4986).
          nextAction
        ) : card.approvalId !== null && (bundle?.canDecide ?? true) ? (
          <>
            {phase === "soon" && card.expiresAtMs !== undefined && (
              <ApprovalNoteLine
                note={{
                  kind: "expiry-soon",
                  tone: "blocked",
                  // 경고 줄은 결과만 말한다. 남은 시간은 같은 카드의 조용한 줄이 한 번 말한다(#5174 L7, `expiry.ts`).
                  text: formatMessage("timeline.approvalExpiry.soon"),
                }}
              />
            )}
          <ApprovalActions
            approvalId={card.approvalId}
            decisionLabel={bundle?.headline}
            lead={bundle ? "" : undefined}
            className="decision-pills p-0"
            execution={card.execution}
            forbiddenCopy={
              card.action?.requiredRole
                ? roleRequiredCopy(card.action.requiredRole, formatMessage)
                : null
            }
            onSettled={(outcome, accountKey) => {
              // 눌린 버튼은 이 렌더에서 영수증 줄로 바뀌며 사라진다. 초점이 body 로
              // 떨어지지 않게 카드가 받는다(1회 링크가 서면 그 그룹이 다시 가져간다).
              cardRef.current?.focus();
              const next: {
                status: ApprovalStatus;
                decidedAtMs?: number;
                decidedByMemberId?: string;
                note?: string;
                secretOnce?: SecretOnce;
              } = { status: outcome.status ?? "pending" };
              if (outcome.decidedAtMs !== undefined) {
                next.decidedAtMs = outcome.decidedAtMs;
              }
              if (outcome.decidedByMemberId !== undefined) {
                next.decidedByMemberId = outcome.decidedByMemberId;
              }
              // 승인으로 **확정된** 결정에만 링크가 붙는다. 방향은 우리가 보낸
              // 것이 아니라 원장이 답한 것으로 판정한다(부록 C: 「`secretOnce`
              // 는 승인 성공에만 있다」). 영수증에 상태가 없으면 그리지 않는다 —
              // 거부한 카드 자리에 링크가 서는 것보다 아무것도 없는 편이 낫다.
              if (
                outcome.kind === "committed" &&
                outcome.status === "approved" &&
                outcome.result?.secretOnce
              ) {
                next.secretOnce = outcome.result.secretOnce;
              }
              next.note = decisionNote(outcome, formatMessage).text;
              setLocal(next);
              // 1회 값은 저장소에 넘기지 않는다(ADR-0186 D4).
              const { secretOnce: _once, ...receiptOnly } = next;
              rememberSettledApproval(card.approvalId, receiptOnly, accountKey);
            }}
          />
          </>
        ) : null
      }
    >
      {/* 팀 AI가 올린 카드 (ADR-0201 D6-3). 누가 부탁했고 누가 제안했는지를 결정
          **전에** 말한다. 이름은 디렉터리가 먼저고, 없으면 서버가 박은 이름이다. */}
      {card.proposedVia && !card.proposedVia.hidden && (
        <LabeledRow label={formatMessage(TEAM_AI_PROPOSAL_LABEL_KEY)} testId="approval-team-ai">
          {teamAiProposalLine(
            formatMessage,
            agentName,
            memberFor(directory, card.proposedVia.requesterId ?? undefined)
              ?.displayName ?? card.proposedVia.requesterName
          )}
          <span className="mt-1 block text-meta text-ink-muted">
            {formatMessage(TEAM_AI_PROPOSAL_AUTHORITY_KEY)}
          </span>
        </LabeledRow>
      )}
      {card.summary && <LabeledRow label={formatMessage("timeline.card.request")}>{card.summary}</LabeledRow>}
      {/* 워크스페이스 행동의 행 (ADR-0186 부록 A).
          서버가 이름 붙여 보낸 것만, 보낸 순서대로. 이 카드가 두 얼굴을 갖되
          컴포넌트는 하나라는 것이 §6 의 결론이고, 그 하나됨이 여기 이 몇 줄이다 —
          블록이 없으면 아래는 전부 지금까지의 도구 호출 승인 그대로다. */}
      {card.action?.rows.map((row) => (
        <LabeledRow
          key={`action-${row.label}`}
          label={row.label}
          testId="approval-action-row"
        >
          {isAccessWideningRow(card.action?.id ?? "", row) ? (
            // 평문이다(부록 A: 링크·멘션 자동 변환 금지). 달라지는 것은 굵기와 아래의
            // 한 줄뿐 — 이 행은 「무엇을 만드는가」가 아니라 「누가 더 보게 되는가」다.
            <>
              <span className="font-medium">{row.value}</span>
              <span
                className="mt-1 block text-meta text-warn"
                data-testid="approval-access-widening"
              >
                {ACCESS_WIDENING_NOTE}
              </span>
            </>
          ) : (
            row.value
          )}
        </LabeledRow>
      ))}
      {card.action !== null && isWorkspaceWideAction(card.action.id) && (
        // 서버 행이 「무엇이 바뀌는가」라면 이 줄은 「누구에게 닿는가」다(ADR-0201 v2 H6-1).
        <LabeledRow label={WORKSPACE_WIDE_LABEL} testId="approval-workspace-wide">
          {WORKSPACE_WIDE_VALUE}
          <span className="mt-1 block text-meta text-ink-muted">
            {WORKSPACE_WIDE_NOTE}
          </span>
        </LabeledRow>
      )}
      {card.action !== null && card.action.omittedRows > 0 && (
        <LabeledRow label={formatMessage("timeline.card.other")} testId="approval-action-omitted">
          <span data-numeric>
            {formatMessage("timeline.card.omitted", { count: formatCount(card.action.omittedRows) })}
          </span>
        </LabeledRow>
      )}
      {card.action?.rationale && (
        // 팀 AI 카드의 사유는 모델이 쓴 글이다. 서버가 검증한 위 행과 다른 층이라는
        // 것을 이름과 한 줄로 말한다(ADR-0201 D6-1 ③: 모델 출력을 믿지 않는다).
        <LabeledRow label={rationale.label} testId="approval-action-rationale">
          {card.action.rationale}
          {rationale.note !== null && (
            <span
              className="mt-1 block text-meta text-ink-muted"
              data-testid="approval-team-ai-rationale-note"
            >
              {rationale.note}
            </span>
          )}
        </LabeledRow>
      )}
      {card.action?.requiredRole !== undefined &&
        card.action?.requiredRole !== null && (
          // 누가 결정할 수 있는지를 **결정하기 전에** 말한다. 이 줄이 없으면
          // 권한 없는 사람은 누르고 나서야 403 을 만나고, 그 실패는 화면이 미리
          // 알 수 있었던 것이다.
          <LabeledRow label={formatMessage("timeline.card.decisionRole")} testId="approval-action-role">
            {approvalRoleCopy(card.action.requiredRole, formatMessage)}
          </LabeledRow>
        )}
      {reversible === false && (
        <LabeledRow label={formatMessage("timeline.card.impact")} testId="approval-impact">
          {formatMessage("timeline.card.irreversible")}
        </LabeledRow>
      )}
      {card.estimatedMicroUsd !== undefined && (
        <NumericRow
          label={formatMessage("timeline.card.estimatedCost")}
          value={formatMicroUsd(card.estimatedMicroUsd, formatMessage)}
          note={formatMessage("timeline.card.estimated")}
          testId="approval-estimate"
        />
      )}
      {settled && (decidedBy || decidedAtMs !== undefined) && (
        <LabeledRow label={formatMessage("timeline.card.approval")} testId="approval-ledger">
          <span data-numeric>
            {[
              decidedBy?.displayName,
              decidedAtMs !== undefined ? timeLabel(decidedAtMs) : null,
              isAdmin && card.approvalId
                ? formatMessage("timeline.card.ledger", { id: ledgerHandle(card.approvalId) })
                : null,
            ]
              .filter((part): part is string => Boolean(part))
              .join(" · ")}
          </span>
        </LabeledRow>
      )}
    </CardFrame>
  );
}

/**
 * 로그인 핸드오프 카드 (LIVE-4 / ADR-0004 증보 3).
 *
 * 승인 카드와 **같은 뼈대**를 쓴다: 같은 `CardFrame`, 같은 y/n 키 경로, 같은
 * 결정 컨트롤(`ApprovalActions`, 낱말만 재개/중단). 판정은 전부 코어가 지고
 * 이 파일은 옷만 입힌다.
 *
 * ## 어포던스 부재 원칙
 *
 * 이 빌드에는 채팅에서 화면을 여는 버튼이 없다. 그래서 그 자리에 **비활성
 * 버튼을 세우지 않고** 문장 하나만 둔다(`LOGIN_HANDOFF_DEPLOYMENT_KEY`).
 * 영원히 눌리지 않는 버튼은 사람에게 「내가 뭘 잘못했나」를 묻게 하고, 그것은
 * 화면이 거짓을 말하는 가장 조용한 형태다. 대신 실제로 있는 문 하나 — 작업 세션
 * 상세 — 는 진짜 버튼으로 서고, 그 세션 화면은 세션 상세가 그린다.
 */
function LoginHandoffBody({
  card,
  directory,
  onOpenWorkSession,
}: {
  card: LoginHandoffCard;
  directory: Directory;
  onOpenWorkSession?: OpenWorkSession;
}) {
  const formatMessage = useFormatMessage();
  const [local, setLocal] = useState<{
    status: ApprovalStatus;
    decidedAtMs?: number;
    decidedByMemberId?: string;
    note?: string;
  } | null>(null);
  const remembered = useSettledApproval(card.approvalId);
  const receipt = local ?? remembered;
  const receiptNote = local === null && remembered?.noteKey ? formatMessage(remembered.noteKey) : receipt?.note;
  const cardRef = useRef<HTMLElement | null>(null);
  const approvalsProvided = isSurfaceProvided("approvals");
  const offline = useOffline();
  // 막았을 때의 문장: 막은 원인(기기 오프라인 · 서버에 닿지 못함)을 말한다(#5260).
  const blockedText = useBlockedReason("loginHandoff");

  // 로컬 영수증이 스냅샷보다 새로울 수 있는 것은 승인 카드와 같다. 다만 국면은
  // 코어가 정했으므로, 여기서는 **아직 대기인가**만 로컬로 뒤집는다.
  const settled = receipt !== null || card.phase !== "waiting";
  const underControl =
    card.control !== null && card.control.endedAtMs === null;
  const decidedById = receipt?.decidedByMemberId ?? card.decidedByMemberId;
  const decidedAtMs = receipt?.decidedAtMs ?? card.decidedAtMs;
  const decidedBy = decidedById ? memberFor(directory, decidedById) : null;

  // note 슬롯에 설 수 있는 두 조각. 이름을 붙여 두는 이유는 래퍼가 이 둘의 합을
  // 조건으로 져야 하기 때문이다 (아래 `note=`).
  const showDeployment = !settled;
  const showOpenSession =
    card.sessionId !== null && onOpenWorkSession !== undefined;

  const outcomeDetailKey = loginHandoffOutcomeDetailKey(card);
  const note = loginHandoffNote({
    receiptNote: receiptNote ?? null,
    hasTarget: card.approvalId !== null,
    settled,
    underControl,
    decidableHere: true,
    offline,
    offlineText: blockedText,
    approvalsProvided,
    unsupportedText: `${serverSurface("approvals").absentReason} ${
      serverSurface("approvals").fallback
    }`,
  }, formatMessage);

  return (
    <CardFrame
      sectionRef={cardRef}
      icon={<KeyRound className="size-4" aria-hidden="true" />}
      title={loginHandoffTitle(formatMessage, card)}
      chip={<LoginHandoffChip card={card} />}
      status={card.outcome ?? card.phase}
      kind="login_handoff"
      keyboard={note === null && !settled}
      onApprove={() => focusDecisionControl(cardRef.current, "approve")}
      onReject={() => focusDecisionControl(cardRef.current, "reject")}
      detail={card.detail}
      // 슬롯 **자체가** 조건을 진다 (design-review L1). 안의 두 조각이 모두
      // 조건부인데 래퍼만 무조건이면, 끝난 카드에 세션 딥링크까지 없을 때
      // `border-t` 와 `py-2` 만 남아 아무것도 말하지 않는 띠가 선다 — 카드에
      // 한 줄이 더 있다고 읽히는데 읽을 것이 없다.
      note={
        showDeployment || showOpenSession ? (
          <div className="border-t border-line px-3 py-2">
            {showDeployment && (
              <p
                className="text-meta text-ink-muted"
                data-testid="handoff-deployment"
              >
                {formatMessage(LOGIN_HANDOFF_DEPLOYMENT_KEY)}
              </p>
            )}
            {showOpenSession && (
              // 수제 컨트롤이었다 (design-review H1): 경계가 `--line` 이라
              // surface 위 1.32/1.43:1 로 WCAG 1.4.11 의 3:1 에 못 미쳤다.
              // `outline` 변형이 같은 모양으로 `--line-strong`(3.59/3.56:1)을
              // 들고 있고, 프리미티브에 없어서 남긴 것은 위 여백 하나뿐이다.
              //
              // 낱말은 LIVE-5 에서도 바뀌지 않는다 (LIVE-5b). 이 버튼은 이제
              // 직접 조작 동선을 함께 실어 보내지만, 그 동선이 도착지에 **설지
              // 말지는 여기서 알 수 없다**: 조작은 세션 소유자만 할 수 있고
              // (증보 3 D1), 이 카드의 props 에는 소유자가 없다. 「직접 조작으로
              // 이동」이라고 적어 두고 도착지에 조작 어포던스가 없으면 그것은
              // 비활성 버튼보다 나쁜 거짓말이다 — 눌리기까지 한다. 그래서
              // 낱말은 언제나 참인 것(이 버튼은 세션을 연다)에 머물고, 조작
              // 어포던스는 소유자를 아는 쪽이 세운다.
              <Button
                variant="secondary"
                size="sm"
                className="mt-2"
                data-testid="handoff-open-session"
                data-seeks-control={
                  loginHandoffSeeksControl(card) ? "" : undefined
                }
                onClick={() =>
                  onOpenWorkSession?.(card.sessionId!, {
                    control: loginHandoffSeeksControl(card),
                  })
                }
              >
                {formatMessage("timeline.card.openWorkSession")}
              </Button>
            )}
          </div>
        ) : null
      }
      footer={
        note !== null ? (
          <ApprovalNoteLine note={note} testIdPrefix="handoff-note" />
        ) : card.approvalId !== null && !settled ? (
          <ApprovalActions
            approvalId={card.approvalId}
            className="decision-pills border-t border-line"
            testIdPrefix="handoff"
            lead={formatMessage(LOGIN_HANDOFF_DECISION_KEY.lead)}
            verbs={{
              approve: formatMessage(LOGIN_HANDOFF_DECISION_KEY.resume),
              reject: formatMessage(LOGIN_HANDOFF_DECISION_KEY.stop),
            }}
            onSettled={(outcome, accountKey) => {
              cardRef.current?.focus();
              const next: {
                status: ApprovalStatus;
                decidedAtMs?: number;
                decidedByMemberId?: string;
                note?: string;
              } = { status: outcome.status ?? "pending" };
              if (outcome.decidedAtMs !== undefined) {
                next.decidedAtMs = outcome.decidedAtMs;
              }
              if (outcome.decidedByMemberId !== undefined) {
                next.decidedByMemberId = outcome.decidedByMemberId;
              }
              next.note = decisionNote(outcome, formatMessage).text;
              setLocal(next);
              rememberSettledApproval(card.approvalId, next, accountKey);
            }}
          />
        ) : null
      }
    >
      {card.reason && <LabeledRow label={formatMessage("timeline.card.reason")}>{card.reason}</LabeledRow>}
      {!settled && (
        <LabeledRow label={formatMessage("timeline.card.status")} testId="handoff-waiting">
          {/* 창이 이미 닫혔는데 아직 대기인 갈래에서 한 문장이 더 붙는다
              (freeze M1). 국면은 승인 원장의 것이라 뒤집지 않고, 화면이
              「지금도 조작 중」이라고 읽히는 것만 막는다. 문장도 조건도
              코어가 답한다. */}
          {formatMessage(loginHandoffWaitingKey(card))}
        </LabeledRow>
      )}
      {/* 경계 사실. 증보 3 D3이 에이전트에게 허락한 것과 같은 것만 그린다 —
          정지 시각, 재개 시각, 그리고 어떻게 끝났는지. 프레임도 키도 여기 없고,
          담을 칸조차 없다는 것이 이 세 행의 뜻이다. */}
      {card.control !== null && (
        <LabeledRow label={formatMessage("timeline.card.stopped")} testId="handoff-control-started">
          <span data-numeric>{timeLabel(card.control.startedAtMs)}</span>
        </LabeledRow>
      )}
      {card.control?.endedAtMs != null && (
        <LabeledRow label={formatMessage("timeline.card.resumed")} testId="handoff-control-ended">
          <span data-numeric>{timeLabel(card.control.endedAtMs)}</span>
        </LabeledRow>
      )}
      {/* 「지금 누가 잡고 있다」는 행이 여기 있었고, 지웠다.
          컨트롤 자리에 서는 `in-control` 줄이 같은 사실을 이미 말하고,
          거기에 **다음에 무엇을 하면 되는지**까지 붙는다. 한 카드가 같은
          사실을 두 번 말하면 읽는 사람은 두 가지가 일어났다고 읽는다. */}
      {outcomeDetailKey !== null && (
        <LabeledRow label={formatMessage("timeline.card.result")} testId="handoff-outcome">
          {/* 표를 그대로 인덱싱하지 않는다 (freeze M2): 창 없이 `returned` 인
              카드는 「화면을 돌려주었습니다」라고 말할 수 없다 — 이 배포에서는
              아무도 잡은 적이 없고, 실행기가 모델에게 하는 말도 그렇다. */}
          {formatMessage(outcomeDetailKey)}
        </LabeledRow>
      )}
      {card.phase === "stopped" && (
        <LabeledRow label={formatMessage("timeline.card.result")} testId="handoff-stopped">
          {/* 「실패」가 아니다. 사람이 멈춘 것은 사고가 아니므로 danger를 입지
              않는다 (ADR-0132의 규칙, 침묵과 같은 계열).

              문장도 조건도 코어가 답한다 (design-review H2·M1). 앞 판은 두
              문장을 인라인으로 붙여 두었고, 그래서 창이 있었던 stopped 카드에서
              바로 윗줄의 「정지」 행과 모순됐다. */}
          {formatMessage(loginHandoffStoppedKey(card))}
        </LabeledRow>
      )}
      {settled && (decidedBy || decidedAtMs !== undefined) && (
        <LabeledRow label={formatMessage("timeline.card.decision")} testId="handoff-ledger">
          <span data-numeric>
            {[
              decidedBy?.displayName,
              decidedAtMs !== undefined ? timeLabel(decidedAtMs) : null,
              card.approvalId
                ? formatMessage("timeline.card.ledger", { id: ledgerHandle(card.approvalId) })
                : null,
            ]
              .filter((part): part is string => Boolean(part))
              .join(" · ")}
          </span>
        </LabeledRow>
      )}
    </CardFrame>
  );
}

/**
 * 한 칸의 결과. 세부(`896 통과`)가 있으면 그것이 글자이고, 없으면 결과 낱말(`통과`)
 * 이 선다. 색은 결과가 지고, 세부가 낱말을 대신할 때는 보조기술을 위해 결과 낱말을
 * 숨은 글자로 함께 싣는다 — 「896 통과」만 읽어서는 통과인지 실패인지 소리로 알 수
 * 없기 때문이다.
 *
 * `<td>` 가 아니라 값(`<span>`) 하나다: 한 (표면,라벨) 셀에 겹친 칸이 여럿일 수
 * 있어(중복 라벨), 그것들이 **한 칸 안에 쌓인다**(H1). `data-outcome` 은 각 값에
 * 붙어 실패 칸이 초록에 접혀 사라지지 않는다.
 */
function GateCellValue({ check }: { check: CompletionCheck }) {
  const formatMessage = useFormatMessage();
  const toneClass = COMPLETION_TONE_CLASS[COMPLETION_CHECK_TONE[check.outcome]];
  const label = formatMessage(COMPLETION_CHECK_OUTCOME_LABEL_KEY[check.outcome]);
  return (
    <span className="block" data-outcome={check.outcome}>
      <span className={cn("text-meta", toneClass)}>{check.detail ?? label}</span>
      {check.detail !== undefined && <span className="sr-only"> {label}</span>}
    </span>
  );
}

/**
 * 표면 × 게이트 표. 커서 벤치마크의 「Surface × Lint/Test/Build/Run」을 우리
 * 원장에 실린 표면별 게이트 목록에서 재구성한다. 열(`completionGateColumns`)은
 * **처음 본 순서**의 게이트 이름 합집합이고, 어떤 표면이 그 게이트를 안 돌렸으면
 * 칸은 가운뎃점 하나로 비운다(없는 결과를 통과로도 실패로도 짓지 않는다).
 *
 * 한 (표면,라벨)에 칸이 여럿이면(중복 라벨) `completionCellChecks` 가 **전부**
 * 돌려주고 이 셀이 그것들을 쌓는다 — 최악 톤이 앞이라 실패가 절대 접히지 않는다
 * (H1). 열·셀 판정을 코어가 지므로 웹 표가 폰·집계와 같은 칸 집합을 그린다.
 *
 * 넓어질 수 있는 표라 자기 컨테이너 안에서 가로로 스크롤한다 — 페이지 몸통은
 * 절대 가로로 밀리지 않는다(design-taste-web 반응형 규칙).
 */
function CompletionGateTable({ card }: { card: CompletionReportCard }) {
  const formatMessage = useFormatMessage();
  const columns = completionGateColumns(card.gates);
  const counts = completionCheckCounts(card.gates);
  const tally: Array<{ outcome: CompletionCheckOutcome; count: number }> = (
    ["pass", "fail", "skip", "pending", "unknown"] as CompletionCheckOutcome[]
  )
    .map((outcome) => ({ outcome, count: counts[outcome] }))
    .filter((entry) => entry.count > 0);
  // 상한에 걸려 그리지 않은 것들(M3). 조용히 자르지 않고 개수를 말한다.
  const omittedParts: string[] = [];
  if (card.omitted.gates > 0)
    omittedParts.push(formatMessage("timeline.card.moreSurfaces", { count: formatCount(card.omitted.gates) }));
  if (card.omitted.checks > 0)
    omittedParts.push(formatMessage("timeline.card.moreGates", { count: formatCount(card.omitted.checks) }));

  return (
    <div className="border-t border-line" data-testid="completion-gates">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-line">
              <th
                scope="col"
                className="px-3 py-1 text-left text-meta font-medium text-ink-muted"
              >
                {formatMessage(COMPLETION_GATE_SURFACE_LABEL_KEY)}
              </th>
              {columns.map((col) => (
                <th
                  key={col}
                  scope="col"
                  className="px-3 py-1 text-left text-meta font-medium text-ink-muted"
                >
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {card.gates.map((row, rowIndex) => (
              // 표면 이름이 겹쳐도 key 가 충돌하지 않게 index 를 함께 짠다(H1).
              <tr
                key={`${row.surface}::${rowIndex}`}
                data-testid="completion-gate-row"
              >
                <th
                  scope="row"
                  className="px-3 py-1 text-left text-body font-medium text-ink"
                >
                  {row.surface}
                </th>
                {columns.map((col) => {
                  const cellChecks = completionCellChecks(row, col);
                  if (cellChecks.length === 0) {
                    return (
                      <td
                        key={col}
                        className="px-3 py-1 text-meta text-ink-muted"
                        aria-hidden="true"
                      >
                        ·
                      </td>
                    );
                  }
                  return (
                    <td key={col} className="px-3 py-1 align-baseline">
                      {/* 겹친 칸은 한 셀 안에서 한 줄씩 쌓인다. 틈은 닫힌 간격
                          스케일의 1px 실선(`gap-px`)이다 — `gap-0.5`(2px)는 스케일
                          밖이라 `--spacing: initial` 아래서 조용히 0px 로 죽는다. */}
                      <span className="flex flex-col gap-px">
                        {cellChecks.map((check, i) => (
                          <GateCellValue
                            key={`${row.surface}::${col}::${i}`}
                            check={check}
                          />
                        ))}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {tally.length > 0 && (
        <p className="px-3 py-2 text-meta text-ink-muted" data-testid="completion-tally">
          {tally.map((entry, index) => (
            <span key={entry.outcome}>
              {index > 0 && " · "}
              {formatMessage(COMPLETION_CHECK_OUTCOME_LABEL_KEY[entry.outcome])}{" "}
              <span data-numeric>{formatCount(entry.count)}</span>
            </span>
          ))}
        </p>
      )}
      {omittedParts.length > 0 && (
        <p
          className="px-3 pb-2 text-meta text-ink-muted"
          data-testid="completion-omitted"
        >
          {omittedParts.join(" · ")}
        </p>
      )}
    </div>
  );
}

/**
 * 작업 완료 리포트 카드 (UXC-A / 커서 웹 ADE 벤치마크 §3-A).
 *
 * 에이전트가 긴 작업을 끝내고 자기가 무엇을 했는지 설명하는 카드다. 승인 카드
 * 가족의 `CardFrame` 을 그대로 쓰되 결정 컨트롤이 없다 — 끝난 일의 기록이라
 * 승인·거부할 것이 없다. 그래서 키보드 y/n 도, footer 도 서지 않는다.
 *
 * 읽는 순서는 벤치마크 그대로다: ①한 문단 요약 ②경과 시간 ③무엇을 했는가(왜까지)
 * ④표면×게이트 표. 판정은 전부 코어가 지고(요약/불릿/표는 파싱, 결과는 집계) 이
 * 파일은 옷만 입힌다.
 */
function CompletionReportBody({ card }: { card: CompletionReportCard }) {
  const formatMessage = useFormatMessage();
  const elapsed = card.elapsedMs !== undefined ? formatElapsed(formatMessage, card.elapsedMs) : "";
  return (
    <CardFrame
      icon={<ClipboardCheck className="size-4" aria-hidden="true" />}
      title={completionReportTitle(formatMessage, card)}
      chip={<CompletionReportChip outcome={card.outcome} />}
      status={card.outcome}
      kind="completion_report"
      detail={card.detail}
      // 표는 <dl> 밖에 서야 유효한 HTML 이다(테이블은 dl 안에 들 수 없다). note
      // 슬롯이 정확히 그 자리다 — dl(요약·시간·불릿) 다음, 숨김 개수 앞.
      note={card.gates.length > 0 ? <CompletionGateTable card={card} /> : null}
    >
      {card.summary && (
        <LabeledRow label={formatMessage("timeline.card.summary")} testId="completion-summary">
          {card.summary}
        </LabeledRow>
      )}
      {elapsed !== "" && (
        // 성과의 단위(벤치마크 차용 C). 숫자와 한글 단위가 섞이므로 자릿폭 고정을
        // 걸지 않는다 — 걸면 음절 사이가 벌어진다(코어 `formatElapsed` 독스트링).
        // 낱말은 코어의 것이다: 작업 세션 정보의 같은 줄이 같은 상수를 쓴다(#1468).
        <LabeledRow label={formatMessage(WORKED_ELAPSED_LABEL_KEY)} testId="completion-elapsed">
          {elapsed}
        </LabeledRow>
      )}
      {card.actions.length > 0 && (
        <LabeledRow label={formatMessage("timeline.card.actionsDone")} testId="completion-actions">
          <ul className="list-disc space-y-1 pl-4 marker:text-ink-muted">
            {card.actions.map((action, index) => (
              <li key={index}>
                {action.text}
                {action.note && (
                  // 왜. 커서의 「pinned 1.83 couldn't build it」 자리다. 가장 조용한
                  // 격으로 — 읽으면 좋고 안 읽어도 무엇을 했는지는 위 줄이 말한다.
                  <span className="mt-px block text-meta text-ink-muted">
                    {action.note}
                  </span>
                )}
              </li>
            ))}
            {card.omitted.actions > 0 && (
              // 상한에 걸려 그리지 않은 불릿(M3). 조용히 자르지 않는다.
              <li className="text-ink-muted" data-testid="completion-actions-omitted">
                {formatMessage("timeline.card.moreActions", { count: formatCount(card.omitted.actions) })}
              </li>
            )}
          </ul>
        </LabeledRow>
      )}
    </CardFrame>
  );
}

function ToolBody({ card }: { card: AgentToolCard }) {
  const formatMessage = useFormatMessage();
  const live = card.status === "thinking" || card.status === "streaming";
  // 「결과」 행은 말할 것이 있을 때만 선다: 결과 문장이 있거나(서버 폴백 본문은 코어가 이미 걷었다), 아직 도는
  // 중이거나. 끝난 호출에 결과 문장이 없으면 상태 낱말은 칩이 말하고, 「결과가 없습니다.」 같은 빈 문장은
  // 쓰지 않는다(#5009).
  const outcome = (typeof card.frame.outcome === "object" && card.frame.outcome !== null
    ? formatMessage(card.frame.outcome.key)
    : card.frame.outcome) || (live ? formatMessage("timeline.card.running") : null);
  return (
    <CardFrame
      icon={<Terminal className="size-4" aria-hidden="true" />}
      title={formatToolVerb(formatMessage, card.title)}
      // 서버 만료 스윕이 남긴 줄은 실패가 아니라 소식이 없는 것이다(#4705, L4): 중립의 「만료됨」.
      chip={
        card.approvalExpired ? (
          <ApprovalChip status="expired" />
        ) : (
          <TurnChip status={card.status} />
        )
      }
      status={card.status}
      kind="tool"
      detail={card.detail}
    >
      {card.frame.object && (
        <LabeledRow label={formatMessage("timeline.card.target")}>{card.frame.object}</LabeledRow>
      )}
      {outcome !== null && (
        <LabeledRow label={formatMessage("timeline.card.result")} testId="agent-frame">
          {outcome}
          {live && <StreamCaret />}
        </LabeledRow>
      )}
      {card.errorNote && (
        // Same rule as the turn card: silence is not failure, so a stalled run
        // gets the server note without the 오류 label and without the danger
        // colour (ADR-0132).
        <LabeledRow
          label={formatMessage(card.status === "stalled" ? "timeline.card.lastSignal" : "timeline.card.error")}
          testId="tool-error"
        >
          {card.status === "stalled" ? (
            card.errorNote
          ) : (
            <span className="text-danger">{card.errorNote}</span>
          )}
        </LabeledRow>
      )}
    </CardFrame>
  );
}

function TurnBody({ card }: { card: AgentTurnCard }) {
  const formatMessage = useFormatMessage();
  const live = card.status === "thinking" || card.status === "streaming";
  const cost = card.cost;
  return (
    <CardFrame
      icon={<Zap className="size-4" aria-hidden="true" />}
      title={formatMessage(card.titleKey)}
      chip={<TurnChip status={card.status} />}
      status={card.status}
      kind="turn"
      detail={card.detail}
      // goal B8 H2: the message body is one Korean sentence for the reader
      // scrolling past, and this is the second layer for the one who stopped.
      // Folded, because "what do I do about it" is a question only some readers
      // are asking, and open by default it would be a paragraph on every failed
      // turn in the channel.
      note={
        card.failure && (
          // Ruled like the disclosure below it (`PayloadDisclosure`): two
          // sibling folds where only one carries a separator read as one
          // control and one stray line.
          <details className="border-t border-line" data-testid="turn-failure-detail">
            <summary className="cursor-pointer px-3 py-2 text-meta text-ink-muted row-wash focus-visible:focus-ring">
              {formatMessage("timeline.card.details")}
            </summary>
            {/* 실패 상세도 같은 예산을 쓴다 (진단 H-8: 「실패 상세도 별도
                무제한」). 프로바이더가 스택 트레이스를 통째로 보내는 경우가
                이 자리이고, 그때 이 접힘 하나가 카드 전체보다 길어진다. */}
            <div className="break-keep px-3 pb-2 text-meta text-ink-muted">
              <FoldedValue
                text={formatMessage(card.failure.detailKey)}
                testId="turn-failure-fold"
              />
            </div>
          </details>
        )
      }
    >
      {live && (
        <LabeledRow label={formatMessage("timeline.card.progress")}>
          {formatMessage("timeline.card.receiving")}
          <StreamCaret />
        </LabeledRow>
      )}
      {card.status === "stalled" && (
        <LabeledRow label={formatMessage("timeline.card.status")} testId="turn-stalled">
          {formatMessage("timeline.card.stalled")}
        </LabeledRow>
      )}
      {card.failure && card.status !== "stalled" && (
        // Our sentence, from the server's machine code. It replaces what used
        // to be the provider's own English error text under an 오류 label.
        <LabeledRow label={formatMessage("timeline.card.status")} testId="turn-failure">
          <span className="text-danger">{formatMessage(card.failure.labelKey)}</span>
        </LabeledRow>
      )}
      {card.errorNote &&
        // A stalled turn gets the same server note WITHOUT the failure label
        // and without the danger color: painting silence red is the false
        // story the stalled state exists to prevent (ADR-0132).
        (card.status === "stalled" ? (
          <LabeledRow label={formatMessage("timeline.card.lastSignal")} testId="turn-signal">
            {card.errorNote}
          </LabeledRow>
        ) : (
          <LabeledRow label={formatMessage("timeline.card.error")} testId="turn-error">
            <span className="text-danger">{card.errorNote}</span>
          </LabeledRow>
        ))}
      {cost?.model && <LabeledRow label={formatMessage("timeline.card.model")}>{cost.model}</LabeledRow>}
      {cost &&
        (cost.promptTokens !== undefined ||
          cost.completionTokens !== undefined) && (
          <NumericRow
            label={formatMessage("timeline.card.tokens")}
            testId="turn-tokens"
            value={`${formatCount(cost.promptTokens ?? 0)} in / ${formatCount(
              cost.completionTokens ?? 0
            )} out`}
          />
        )}
      {cost?.costMicroUsd !== undefined && (
        <NumericRow
          label={formatMessage("timeline.card.cost")}
          testId="turn-cost"
          value={formatMicroUsd(cost.costMicroUsd, formatMessage)}
          {...(cost.estimated ? { note: formatMessage("timeline.card.estimated") } : {})}
        />
      )}
    </CardFrame>
  );
}

/**
 * Shared shell. Focusable so the card carries its own keyboard path: Y arms an
 * approval, N arms a rejection, and both still route through the confirm step
 * (R-1 §4 "확인 경유"). Space toggles the disclosure natively on <summary>.
 *
 * `ActionResultCard.tsx` 가 이것을 든다(위 `LabeledRow` 와 같은 이유). 두 모듈이
 * 서로를 참조하지만 둘 다 **함수 선언**이라 호이스팅되고, 실제 호출은 렌더 시점
 * 이므로 순환이 초기화 순서를 타지 않는다.
 */
export function CardFrame({
  icon,
  title,
  chip,
  status,
  kind,
  detail,
  children,
  note,
  footer,
  keyboard = false,
  onApprove,
  onReject,
  sectionRef,
  bundle,
  decisionTime,
  askFace,
  onExpandAsk,
  onOpenStage,
}: {
  icon: React.ReactNode;
  title: string;
  chip: React.ReactNode;
  status: string;
  kind: string;
  detail: PayloadDetail;
  /** Typed rows. Only dt/dd pairs: this slot is the inside of a <dl>. */
  children: React.ReactNode;
  /** Quiet prose that must sit OUTSIDE the <dl> to stay valid HTML. */
  note?: React.ReactNode;
  footer?: React.ReactNode;
  keyboard?: boolean;
  onApprove?: () => void;
  onReject?: () => void;
  /**
   * 카드의 `section` 노드. 지금 유일한 소비자는 403 뒤 초점 착지다
   * (design-review #2540 R2 H-R2-1): 이 요소는 이름(`aria-label={title}`)과
   * house 링을 이미 갖고 있어서 키보드가 내려앉을 자리로 맞고, 결정 컨트롤은
   * 그 노드를 스스로 만들지 않으므로 참조가 밖에서 들어와야 한다.
   */
  sectionRef?: React.Ref<HTMLElement>;
  bundle?: RequestBundleModel;
  decisionTime?: string;
  askFace?: React.ReactNode;
  onExpandAsk?: () => void;
  onOpenStage?: () => void;
}) {
  return (
    <section
      ref={sectionRef}
      data-testid="agent-card"
      data-card-kind={kind}
      data-status={status}
      tabIndex={0}
      role={bundle ? "group" : undefined}
      aria-label={bundle?.headline ?? title}
      data-bundle-state={bundle?.state}
      {...(keyboard ? { "aria-keyshortcuts": "y n" } : {})}
      onKeyDown={(event) => {
        if (!keyboard) return;
        // Only when the card itself holds focus: a keystroke inside a button or
        // the disclosure belongs to that control.
        if (event.target !== event.currentTarget) return;
        const key = event.key.toLowerCase();
        if (key === "y") {
          event.preventDefault();
          onApprove?.();
        } else if (key === "n") {
          event.preventDefault();
          onReject?.();
        }
      }}
      // conversation-card: the card has a measure. Let it run the full timeline
      // width and the numeric column ends up a screen away from its label,
      // which stops reading as a card and starts reading as a banner.
      className={cn("mt-2 conversation-card min-w-0 break-words focus-visible:focus-ring", bundle ? !onExpandAsk && "bg-surface-muted" : "border border-line bg-surface-raised")}
    >
      {bundle ? (
        <RequestBundleCard
          key={onExpandAsk ? "folded" : bundle.state}
          bundle={bundle}
          face={askFace}
          decisionTime={decisionTime}
          onExpandAsk={onExpandAsk}
          footer={footer}
          note={note}
          raw={<PayloadDisclosure detail={detail} />}
          onOpenStage={onOpenStage}
        >
          {children}
        </RequestBundleCard>
      ) : <>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="shrink-0 text-ink-muted">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-body font-medium text-ink">
          {title}
        </span>
        {chip}
      </div>
      <dl className="py-1">{children}</dl>
      {note}
      <PayloadDisclosure detail={detail} />
      {footer}
      </>}
    </section>
  );
}

export function AgentCard({
  card: received,
  expressionProps,
  directory,
  viewerMemberId,
  onOpenWorkSession,
  askFace,
  onExpandAsk,
  onOpenStage,
}: {
  card: AgentCardModel;
  expressionProps?: unknown;
  directory: Directory;
  viewerMemberId?: string;
  /**
   * 작업 세션 상세로 가는 문. 로그인 핸드오프 카드만 쓴다. 없으면 딥링크 자체가
   * 그려지지 않는다 — 없는 방으로 가는 문을 그리지 않는다는 이 레포의 규율.
   */
  onOpenWorkSession?: OpenWorkSession;
  askFace?: React.ReactNode;
  onExpandAsk?: () => void;
  onOpenStage?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const card = useMaskCard()(received);
  if (card.kind === "approval") {
    if (card.action?.id === "expression.create") return <ExpressionApprovalCard card={resolveApprovalCard(formatMessage, card)} payload={expressionApprovalPayload(expressionProps)} result={expressionResultPayload(expressionProps)} run={expressionRunOf(expressionProps)} directory={directory} />;
    const agentName = teamAiNameOf(formatMessage, memberFor(directory, card.requestedByMemberId));
    // ADR-0218 §12: 세트 제안의 두 카드(계획 L2.5, 세트 L5)도 같은 행동 승인 카드의 길이다. 새 경로는 없다.
    if (card.action?.id === EXPRESSION_SET_PLAN_ACTION_ID) return <ExpressionPlanCard card={resolveApprovalCard(formatMessage, card)} plan={expressionSetPlanFromProps(expressionProps)} agentName={agentName} />;
    if (card.action?.id === EXPRESSION_SET_ACTION_ID) return <ExpressionSetApprovalCard card={resolveApprovalCard(formatMessage, card)} set={expressionSetFromProps(expressionProps)} result={expressionSetResultFromProps(expressionProps)} agentName={agentName} />;
    return <ApprovalBody askFace={askFace} onExpandAsk={onExpandAsk} card={card} directory={directory} onOpenStage={onOpenStage} viewerMemberId={viewerMemberId} />;
  }
  if (card.kind === "login_handoff") {
    return (
      <LoginHandoffBody
        card={card}
        directory={directory}
        {...(onOpenWorkSession !== undefined ? { onOpenWorkSession } : {})}
      />
    );
  }
  if (card.kind === "completion_report") {
    return <CompletionReportBody card={card} />;
  }
  if (card.kind === "action_result") {
    return <ActionResultBody card={card} directory={directory} />;
  }
  if (card.kind === "tool") return <ToolBody card={card} />;
  return <TurnBody card={card} />;
}
