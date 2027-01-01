import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { ArrowRight, AtSign, Ban, Check, Copy, Flag, Mail, MessageSquare, Moon, SlidersHorizontal, Undo2, UserRound, X } from "lucide-react";
import { defaultIdentityStatusKey, isDefaultIdentity } from "@momo/core/features/workspace/avatar";
import { uuidEq, type RosterMember, type WorkspaceMemberLifecycle } from "@momo/core/lib/api";
import {
  assignableWorkspaceRoles,
  canIssuePasswordReset,
  canRemoveWorkspaceMember,
  canSeeMemberManagement,
  dmAvailability,
  profileEmail,
  roleChangeKind,
  roleKeyLabel,
  roleLabel,
  statusLabelKey,
  suspensionAction,
  workspaceRoleLock,
  type MemberLifecycleAction,
  type MemberLifecycleFailure,
  type RoleKey,
  type RoleLabels,
  type SuspensionAction,
} from "@momo/core/features/directory/model";
import type { MessageKey, MessageService } from "@momo/core/i18n";
import { AvatarWithPresence } from "@/features/presence/HumanPresence";
import { useHumanPresenceDot } from "@/features/presence/useHumanPresenceDot";
import { useNavigate } from "react-router-dom";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { useRoleLabels } from "@/features/workspace/useWorkspace";
import { cn } from "@/design/lib/cn";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { useInlineConfirm } from "@/design/ui/inlineConfirm";
import { StatusChip } from "@/design/ui/status-chip";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { IconButton } from "@/design/ui/icon-button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/design/ui/dialog";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { BlockedReason } from "@/features/common/BlockedReason";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { agentOwnerBadge, isPersonalClassifiedAgent } from "@momo/core/features/agents/agentOwner";
import { canReadAgentPrivateSettings } from "@momo/core/features/agents/hubModel";
import { AI_CONNECT_HUB_PATH } from "@momo/core/features/commands/registry";
import { myPersonalAgent } from "@/features/work/personalAgentCalling";
import { useOpenAgentProfile } from "@/features/routing/useAgentProfile";
import { AgentLivenessLabel } from "@/features/agents/AgentLivenessLabel";
import { AgentTeamMemoryProfileRow } from "@/features/memory/AgentTeamMemoryProfileRow";
import { ProfileAvatar } from "@/features/settings/shell/ProfileAvatar";
import { CustomStatusMark } from "@/features/sidebar/CustomStatusMark";
import { useCustomStatusView } from "@/features/sidebar/useCustomStatusView";
import {
  memberFor,
  useDirectory,
  type Directory,
} from "@/features/workspace/useWorkspace";
import { useMessages } from "@/i18n/useMessages";
import { PasswordResetStage } from "@/features/recovery/PasswordResetStage";
import {
  PasswordResetPhase,
  useIssuePasswordReset,
  type IssuePasswordResetHandle,
} from "@/features/recovery/useIssuePasswordReset";
import {
  useChangeWorkspaceRole,
  type ChangeWorkspaceRoleHandle,
} from "./useChangeWorkspaceRole";
import { useMemberLifecycle, type MemberLifecycleHandle } from "./useMemberLifecycle";
import { useOpenDm } from "./useOpenDm";
import type { ReportOutcome } from "@momo/core/features/moderation/report";
import { canBlockMember } from "@momo/core/features/moderation/blocks";
import { BlockStage } from "@/features/moderation/BlockParts";
import { MemberReportStage } from "@/features/moderation/MemberReportStage";
import { useBlock } from "@/features/moderation/useBlock";
import { useHidden } from "@/features/moderation/hiddenContext";
import { ReportResult } from "@/features/moderation/ReportForm";
import { usePressGuard } from "@/features/moderation/usePressGuard";
import { DIRECTORY_ROW, type MemberProfileTarget } from "./memberProfileTarget";
import { memberProfileViewState } from "./memberProfileModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: member profile dialog (a person card opened from the directory, a channel, a thread or a
// mention) for internal team users on web+Tauri, density 6/10, motion 2/10.

// =============================================================================
// 멤버 프로필 창 (#5780 — 구형 키-값 표 레이아웃을 공용 프로필 카드 문법으로 개편).
//
// 폰 프로필 시트(`clients/mobile/src/features/directory/MemberProfileSheet.tsx`, `phone-sheets.md` §5)와 같은 차례다:
//
//   큰 얼굴(점) · 이름 [정지됨·초대됨 칩] · 「@핸들 · 역할」 · 접속 낱말·한 줄 상태(차단한 사람은 그 자리에 「차단했어요」)
//   → 행동(메시지 보내기 · 멘션 복사 · 에이전트면 라우팅 설정)
//   → 정보(이메일 + 복사 · 에이전트면 책임자)
//   → 신고하기 · 차단하기(나 말고 누구에게나, 차단은 사람에게만. 서버에 그 길이 있을 때만 — ADR-0241)
//   → 관리(역할 · 비밀번호 재설정 링크 · 정지(정지된 멤버면 정지 풀기) · 워크스페이스에서 내보내기 — 소유자·관리자에게만)
//
// 옛 창의 「종류」·「상태」 키-값 줄은 없다: 종류는 얼굴 모양·이름 색·「@핸들 · 에이전트」가 말하고, 상태는 대부분 「활성」이라
// 말할 가치가 없어(`statusLabel`) 활성이 아닐 때만 이름 옆 칩이다. 옛 창의 선 넷(머리 아래·목록 위아래·바닥 위)도 없다 —
// 묶음은 선이 아니라 바탕(`bg-sheet`)으로 갈리고, 줄 사이에만 선이 선다(README §3.3 「경계는 나누는 선이다」).
// 닫기는 글자 단추가 아니라 창 오른쪽 위의 X 다(폰 시트의 원형 X 와 같은 자리로 통일).
//
// ## 역할 바꾸기
//
// 줄 안 고르개(`ListboxSelect variant="inline"`)에서 고르면 **확인 단계**가 큰 얼굴 아래 자리에 선다(`ConfirmStage`). 겹쳐 뜬
// 두 번째 대화상자가 아닌 까닭은 디자인 시스템 §3.4(#4986): 표면 위에 표면을 세우면 뒤 스크림이 앞 표면 아래에 깔린다.
// 비밀번호 재설정 단계(`PasswordResetStage`)와 같은 자리·같은 Esc 규칙이다. 확인 뒤 요청이 성공하면 고르개 옆에 「바뀜」이
// 1.6초 선다(`useInlineConfirm`) — 토스트는 이 앱에 없다(README §4 오류 규칙, 스킬 §8). 소유자로 올릴 때는 되돌릴 수 없다는
// 경고와 위험 단추를 거친다. 고르개의 선택지는 서버 사다리의 거울이다(코어 `assignableWorkspaceRoles`).
//
// ## 정지 · 정지 풀기 · 워크스페이스에서 내보내기 (#5781)
//
// 관리 묶음의 맨 아래 두 줄. 줄이 서는 조건은 서버 사다리의 거울이다(코어 `suspensionAction`·`canRemoveWorkspaceMember`:
// 자기보다 낮은 역할만 · 자기 자신 불가 · 소유자는 누구의 대상도 아님). 누르면 역할 바꾸기와 같은 확인 단계가 서고(위험 변형,
// 요청이 나간 뒤 취소 잠김), 확인 문장은 서버가 실제로 하는 일을 말한다(`directory.lifecycle.*`).
//
// 소유자·관리자의 명부는 정지된 사람도 `status: "suspended"` 로 싣는다(#5814): 정지한 뒤 창을 닫아도 멤버 탭의 「정지됨」에서
// 다시 열어 풀 수 있다. 정지·풀기가 성공하면 새 상태가 명부 캐시에 바로 들어가 창과 멤버 탭이 같은 값을 본다
// (`useMemberLifecycle`). 내보낸 사람은 명부에서 빠지므로 창이 결과로 붙든다(`held`): 결과 한 줄과 「닫기」다.
//
// ## 단계의 자리 (#5780 검수 r2 N2, #5781 검수 r1 M1)
//
// 역할 확인·정지·내보내기 단계는 큰 얼굴 묶음을 제자리에 남기고 **그 아래 자리만** 덮어 선다. 아래 자리의 본문은 떼지 않고
// 자리만 지키므로(`invisible`) 창의 위·폭·높이가 그대로이고, 대상은 큰 얼굴로 남는다. 비밀번호 재설정 단계만 **큰 얼굴까지**
// 덮는다: 다섯 줄 안내 + 비밀번호 칸이 얼굴 아래 자리보다 길어 창이 118~190px 자라고 200%에서 「링크 만들기」가 접힌 아래에
// 섰다(검수 r1 M1). 얼굴까지 덮으면 단계가 창 높이를 다 쓰고 안에서 굴러서 바닥 줄(취소·링크 만들기)이 늘 창 안이다.
// 대상의 이름은 단계 설명 첫 줄이 말한다.
//
// **차단 단계는 얼굴과 본문을 걷고 그 자리를 갖는다**(확정 시안 「사람 차단」): 물음이 이름을 부르고, 창은 물음만큼만 선다. 얼굴을 남기면 창이 71px
// 길어졌다. 걷은 것은 떼지 않는다(`hidden`): 취소하면 그대로 돌아온다. 오른쪽 위 X 도 남고, 보내는 동안에만 듣지 않는다.
//
// 허들 행동은 없다: 허들은 채널 머리(`HuddleHeaderControl`)의 채널마다의 수명이고, 프로필에서 DM을 열며 곧장 허들을 거는
// 길이 아직 없다(#5780 인계).
// =============================================================================

// 오프라인 사유를 말하는 배너 줄의 id. 잠긴 단추들이 이 줄을 `aria-describedby`로 가리킨다(#1559).
const OFFLINE_REASON_ID = "member-profile-offline-reason";

type Format = MessageService["formatMessage"];

/** 연 줄이 사라진 뒤의 초점: 이웃 줄 → 멤버 탭 검색 칸. 둘 다 없으면 `false`(초점은 기본 동작). */
function focusOpenerFallback(neighbors: string[]): boolean {
  const rows = Array.from(document.querySelectorAll<HTMLElement>(DIRECTORY_ROW));
  for (const id of neighbors) {
    const row = rows.find((candidate) => candidate.dataset.memberId !== undefined && uuidEq(candidate.dataset.memberId, id));
    if (row !== undefined) {
      row.focus();
      return true;
    }
  }
  if (neighbors.length === 0) return false;
  const search = document.querySelector<HTMLElement>('[data-testid="directory-search"]');
  if (search === null) return false;
  search.focus();
  return true;
}

/** 역할 확인 단계. 고른 역할이 서 있으면 단계가 본문 자리를 갖는다. */
interface RoleStage {
  pending: RoleKey | null;
  open: (role: RoleKey) => void;
  /** 취소 단추·Esc. 요청이 도는 동안에는 아무 일 없다(요청이 이미 나갔다, #5780 검수 r1 H1). */
  cancel: () => void;
  /** 요청이 성공한 뒤 단계를 내린다. */
  finish: () => void;
}

/** 정지·풀기·내보내기 확인 단계(#5781). 역할 단계와 같은 모양이다. */
interface LifecycleStage {
  pending: MemberLifecycleAction | null;
  open: (action: MemberLifecycleAction) => void;
  /** 취소 단추·Esc. 요청이 도는 동안에는 아무 일 없다(역할 단계와 같은 가드). */
  cancel: () => void;
  finish: () => void;
}

/** 신고 · 차단 단계(ADR-0241). 역할 단계와 같은 자리이고, 보내는 동안에는 물러서지 않는다. */
interface ReportStage {
  open: boolean;
  sending: { current: boolean };
  begin: () => void;
  end: () => void;
}

/**
 * 창이 열린 동안 붙든 사람(#5781). 내보낸 사람은 명부에서 빠지므로 창이 결과 화면으로 붙든다(`removed`).
 *
 * 정지·풀기 뒤에도 붙들지만, 그때는 **명부에 그 사람이 없을 때만** 쓰인다: 정지된 사람을 싣지 않는 옛 서버(#5814 이전)에서
 * 다시 읽은 명부가 그 사람을 빼도 창이 「명부에서 찾을 수 없음」으로 떨어지지 않게 하는 다리다. 명부에 그 사람이 있으면
 * 명부 값이 이긴다(정지·풀기의 새 상태는 이미 명부 캐시에 들어가 있다).
 */
interface HeldMember {
  member: RosterMember;
  /** 이 창에서 내보냈다: 본문 대신 결과 한 줄과 「닫기」. */
  removed: boolean;
}

/** 거절 종류 → 사전 키(#5781). 종류는 코어 `memberLifecycleFailure` 가 서버 상태 코드·문장으로 정한다. */
const LIFECYCLE_ERROR_KEYS = {
  notActive: "directory.lifecycle.errorNotActive",
  notSuspended: "directory.lifecycle.errorNotSuspended",
  lastOwner: "directory.lifecycle.errorLastOwner",
  rank: "directory.lifecycle.errorRank",
  self: "directory.lifecycle.errorSelf",
  forbidden: "directory.lifecycle.errorForbidden",
  notFound: "directory.lifecycle.errorNotFound",
  rateLimited: "directory.lifecycle.errorRateLimited",
  network: "directory.lifecycle.errorNetwork",
  unknown: "directory.lifecycle.errorUnknown",
} as const satisfies Record<MemberLifecycleFailure, MessageKey>;

function ProfileSkeleton({ label }: { label: string }) {
  return (
    <div
      className="flex flex-col items-center gap-4 px-6 pb-6 pt-8"
      data-testid="member-profile-loading"
    >
      <p className="sr-only" role="status">
        {label}
      </p>
      <span aria-hidden="true" className="avatar-hero rounded-full bg-surface-hover" />
      <span aria-hidden="true" className="h-4 w-pane-sm rounded-sm bg-surface-hover" />
      <span aria-hidden="true" className="h-4 w-action-sm rounded-sm bg-surface-hover" />
      <span aria-hidden="true" className="h-control w-full rounded-lg bg-surface-hover" />
    </div>
  );
}

/** 이름 옆 칩: 활성이 아닐 때만(정지됨·초대됨·삭제됨). 활성은 말할 가치가 없다(`statusLabel`). */
function MembershipChip({ member }: { member: RosterMember }) {
  const formatMessage = useFormatMessage();
  const labelKey = statusLabelKey(member);
  if (labelKey === null) return null;
  const label = formatMessage(labelKey);
  return (
    <span
      className="inline-flex shrink-0 rounded-full bg-surface-muted px-2 py-px text-meta text-ink-muted"
      data-testid="member-profile-status-chip"
    >
      {label}
    </span>
  );
}

function ProfileHero({
  member: shown,
  removed,
  blocked,
  personalBadge,
  t,
}: {
  member: RosterMember;
  removed: boolean;
  blocked: boolean;
  personalBadge: string | null;
  t: Format;
}) {
  // 내보낸 사람은 이 워크스페이스에 더는 없다: 접속 점·낱말을 세우지 않는다(검수 r1 M5 — 코어 `humanPresenceDot` 은 활성이
  // 아닌 사람에게 점이 없다). 칩은 세우지 않는다(「삭제됨」으로 말하지 않는다 — 결과 문장이 말한다).
  const member: RosterMember = removed ? { ...shown, status: "deleted" } : shown;
  const { workspaceId } = useSession();
  const labels = useRoleLabels(workspaceId);
  const { visible: custom } = useCustomStatusView(member);
  // 선언 상태(자리 비움·방해 금지)가 먼저이고, 선언이 없으면 접속 여부(온라인·오프라인)다. 접속 여부를 모르면
  // (서버가 못 읽은 응답, 구서버) 아무 말도 하지 않는다 - 모름은 오프라인이 아니다(#4692, ADR-0160 D3).
  // 점은 보조기술에서 숨으므로 같은 사실을 낱말로도 둔다.
  const presence = useHumanPresenceDot(member);
  const declared = presence?.label ?? null;
  const isAgent = member.kind === "agent";
  const kindWord = isAgent ? t("directory.profile.kindAgent") : roleLabel(member, labels, t);
  const face = <ProfileAvatar member={member} size="hero" />;
  return (
    <div className="flex min-w-0 flex-col items-center gap-3 text-center" data-testid="member-profile-hero">
      {isAgent ? (
        face
      ) : blocked ? (
        <span className="block-face">
          {face}
          <i aria-hidden="true"><Ban className="size-4" /></i>
        </span>
      ) : (
        // 점의 크기·자리는 아바타 점 한 부품이 큰 얼굴(112)의 비율로 정한다(#5786).
        <AvatarWithPresence member={member} face={112}>
          {face}
        </AvatarWithPresence>
      )}
      <div className="flex min-w-0 max-w-full flex-col items-center gap-1">
        <div className="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-2">
          <p
            className={cn(
              "min-w-0 break-keep text-display font-semibold [overflow-wrap:anywhere]",
              isAgent ? "text-agent" : "text-ink"
            )}
            data-testid="member-profile-name"
          >
            {member.displayName}
          </p>
          {removed ? null : <MembershipChip member={member} />}
          {isAgent && member.status === "active" && <AgentLivenessLabel agentId={member.id} />}
        </div>
        <p className="min-w-0 max-w-full break-all text-body text-ink-muted" data-testid="member-profile-handle">
          @{member.handle}
          {kindWord ? ` · ${kindWord}` : ""}
          {personalBadge ? ` · ${personalBadge}` : ""}
        </p>
        {blocked ? (
          // 차단한 사람은 접속 · 상태 자리에 이 표시 하나다. 폰의 프로필과 같다(확정 시안 「사람 차단」).
          <StatusChip tone="danger" icon={<Ban />} testId="member-profile-blocked">{t("moderation.block.tag")}</StatusChip>
        ) : declared || custom ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 text-meta text-ink-muted">
            {declared ? <span data-testid="member-profile-presence">{declared}</span> : null}
            {custom ? <CustomStatusMark status={custom} wrap className="text-meta text-ink-muted" /> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 묶음: 선이 아니라 바탕으로 갈린다. 줄 사이에만 선이 선다. */
function Group({
  children,
  testId,
  className,
  as: Tag = "div",
}: {
  children: ReactNode;
  testId?: string;
  className?: string;
  as?: "div" | "dl";
}) {
  return (
    <Tag
      className={cn("flex min-w-0 flex-col divide-y divide-line rounded-lg bg-sheet", className)}
      data-testid={testId}
    >
      {children}
    </Tag>
  );
}

const ROW_CLASS = "flex min-h-control-lg min-w-0 items-center gap-3 px-4 py-2";

/** 줄 끝의 아이콘 단추(복사). 이름은 `aria-label`, 눈에는 공용 툴팁. */
function IconAction({
  label,
  done,
  onClick,
  testId,
}: {
  label: string;
  done: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <IconButton
      size="md"
      label={label}
      tooltipSide="top"
      tooltipAlign="end"
      onClick={onClick}
      data-testid={testId}
      data-done={done ? "" : undefined}
      className="tap-target text-ink-muted"
    >
      {done ? <Check aria-hidden="true" className="size-4" /> : <Copy aria-hidden="true" className="size-4" />}
    </IconButton>
  );
}

function InfoGroup({
  member,
  email,
  ownerName,
  personalBadge,
  onlyMine,
  t,
}: {
  member: RosterMember;
  email: string | null;
  ownerName: string | null;
  personalBadge: string | null;
  onlyMine: boolean;
  t: Format;
}) {
  const emailCopy = useClipboardCopy(email ?? "");
  const isAgent = member.kind === "agent";
  const asleepKey = defaultIdentityStatusKey(member);
  // 팀이 함께 쓰는 코메토에는 주인이 없다(#8092).
  const ownable = isAgent && !isDefaultIdentity(member);
  if (email === null && !ownable && asleepKey === null) return null;
  // 묶음 상자 자체가 `dl` 이다(`dl > div > dt + dd`). 감싸는 `display: contents` 는 WebKit 에서 목록 뜻을 잃을 수 있다.
  return (
    <Group as="dl" testId="member-profile-info">
        {email !== null ? (
          <div className={ROW_CLASS}>
            <dt className="flex shrink-0 items-center text-ink-muted">
              <Mail aria-hidden="true" className="size-4" />
              <span className="sr-only">{t("directory.profile.emailLabel")}</span>
            </dt>
            <dd className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 flex-1 select-text break-all text-body text-ink" data-testid="member-profile-email">
                {email}
              </span>
              <IconAction
                label={emailCopy.copied ? t("directory.profile.copied") : t("directory.profile.copyEmail")}
                done={emailCopy.copied}
                onClick={() => void emailCopy.copy()}
                testId="member-profile-email-copy"
              />
            </dd>
          </div>
        ) : null}
        {ownable ? (
          <div className={ROW_CLASS}>
            <dt className="flex shrink-0 items-center text-ink-muted">
              <UserRound aria-hidden="true" className="size-4" />
              <span className="sr-only">{t("directory.profile.ownerLabel")}</span>
            </dt>
            <dd className="min-w-0 flex-1 break-keep text-body text-ink" data-testid="member-profile-owner">
              {onlyMine
                ? t("timeline.emptyChannel.dmDetailOnlyMe")
                : personalBadge !== null
                  ? personalBadge
                  : ownerName !== null
                    ? t("directory.profile.ownerLine", { name: ownerName })
                    : t("directory.profile.ownerUnknown")}
            </dd>
          </div>
        ) : null}
        {asleepKey !== null ? (
          // 기본 신원(코메토)이 잠든 동안의 상태 글(#6826, 장면 K-10). 깨어났거나 모르면 이 줄이 없다.
          <div className={ROW_CLASS}>
            <dt className="flex shrink-0 items-center text-ink-muted">
              <Moon aria-hidden="true" className="size-4" />
              <span className="sr-only">{t("presence.menu.statusRow")}</span>
            </dt>
            <dd className="min-w-0 flex-1 break-keep text-body text-ink" data-testid="member-profile-asleep">
              {t(asleepKey)}
            </dd>
          </div>
        ) : null}
    </Group>
  );
}

function RoleRow({
  member,
  assignable,
  labels,
  offline,
  busy,
  receipt,
  roleRowRef,
  lockReason,
  onPick,
  t,
}: {
  member: RosterMember;
  assignable: readonly RoleKey[];
  /** 고르개 대신 글이 설 때 그 까닭(「못 고르는 선택지는 이유와 함께」). 라벨 아래 한 줄. */
  lockReason: string | null;
  labels: RoleLabels;
  offline: boolean;
  busy: boolean;
  receipt: boolean;
  roleRowRef: RefObject<HTMLDivElement>;
  onPick: (role: RoleKey) => void;
  t: Format;
}) {
  const labelId = useId();
  const current = member.role;
  return (
    <div ref={roleRowRef} className={cn(ROW_CLASS, "justify-between")} data-testid="member-profile-role-row">
      <div className="flex min-w-0 flex-col">
        <span id={labelId} className="text-body text-ink">
          {t("directory.role.label")}
        </span>
        {lockReason ? (
          <span className="break-keep text-meta text-ink-muted" data-testid="member-profile-role-locked">
            {lockReason}
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center justify-end gap-2">
        {/* 영수증 자리는 늘 서 있다: 낭독 영역이 미리 등록되고, 글이 와도 고르개가 밀리지 않는다(오른쪽 끝 정렬). */}
        <span
          role="status"
          className="inline-flex shrink-0 items-center gap-1 text-meta text-ink-muted"
          data-testid="member-profile-role-receipt"
        >
          {receipt ? (
            <>
              <Check aria-hidden="true" className="size-4" />
              {t("directory.role.changed")}
            </>
          ) : null}
        </span>
        {assignable.length > 0 ? (
          <ListboxSelect
            variant="inline"
            aria-label={t("directory.role.label")}
            aria-busy={busy || undefined}
            aria-describedby={offline ? OFFLINE_REASON_ID : undefined}
            disabled={offline}
            value={current ?? ""}
            data-testid="member-profile-role"
            onValueChange={(next) => {
              if (next !== current) onPick(next);
            }}
            placeholder={t("directory.role.placeholder")}
            options={assignable.map((role) => ({ value: role, label: roleKeyLabel(role, labels, t) }))}
          />
        ) : (
          <span
            tabIndex={-1}
            className="rounded-md px-2 text-label font-semibold text-ink focus-visible:focus-ring"
            data-testid="member-profile-role-text"
          >
            {roleLabel(member, labels, t)}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * 문장 안의 역할 이름은 워크스페이스가 바꿔 쓴 이름(역할 라벨)을 따른다: 고르개·얼굴 아래 줄과 한 화면에 두 이름이 섞이지
 * 않게(#5780 검수 r1 M1). 이름 뒤에 받침에 따라 바뀌는 조사를 붙이지 않는 문장으로 쓴다(「{admin} 역할은」·「{owner}끼리는」).
 */
function roleNames(labels: RoleLabels, t: Format) {
  return {
    owner: roleKeyLabel("owner", labels, t),
    admin: roleKeyLabel("admin", labels, t),
    member: roleKeyLabel("member", labels, t),
    guest: roleKeyLabel("guest", labels, t),
  };
}

function ManageSection({ children, t }: { children: ReactNode; t: Format }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2" data-testid="member-profile-manage">
      <h3 id={headingId} className="px-4 text-meta font-semibold text-ink-muted">
        {t("directory.manage.heading")}
      </h3>
      <Group>{children}</Group>
    </section>
  );
}

function RoleConfirm({
  member,
  to,
  labels,
  offline,
  roleChange,
  onCancel,
  onDone,
  t,
}: {
  member: RosterMember;
  to: RoleKey;
  labels: RoleLabels;
  offline: boolean;
  roleChange: ChangeWorkspaceRoleHandle;
  onCancel: () => void;
  onDone: (to: RoleKey) => void;
  t: Format;
}) {
  const from = member.role;
  const kind = roleChangeKind(from, to);
  const fromLabel = from ? roleKeyLabel(from, labels, t) : "";
  const toLabel = roleKeyLabel(to, labels, t);
  const names = roleNames(labels, t);
  // 관리자가 실제로 할 수 있는 일(서버 `workspace_authorization.rs`: 멤버·게스트의 역할 바꾸기·정지·내보내기·비밀번호 재설정,
  // `bins/momo-server/src/routes/channels.rs`: 채널 만들기·채널에 사람 넣고 빼기)을 줄이지 않고 말한다(#5780 검수 r1 M1).
  const consequence =
    kind === "grantAdmin"
      ? t("directory.role.confirmGrantAdmin", { admin: names.admin, member: names.member, guest: names.guest })
      : kind === "revokeAdmin"
        ? t("directory.role.confirmRevokeAdmin", { member: names.member, guest: names.guest })
        : null;
  return (
    <ConfirmStage
      // 「누구의」 역할인지는 단계 위에 그대로 남은 큰 얼굴 묶음이 말한다(#5780 검수 r2 N2 — 단계 안의 작은 대상 줄은 없다).
      testId="member-profile-role-stage"
      title={t("directory.role.confirmTitle", { name: member.displayName })}
      description={
        <div className="flex flex-col gap-2">
          <p className="text-body text-ink">
            {/* 눈에는 「관리자 → 멤버」, 귀에는 조사 없이 두 값을 부르는 문장. 역할 이름은 워크스페이스가 바꿀 수 있어 조사를 붙이지 않는다. */}
            <span aria-hidden="true" className="inline-flex flex-wrap items-center gap-2" data-testid="member-profile-role-pair">
              {fromLabel ? <span>{fromLabel}</span> : null}
              {fromLabel ? <ArrowRight className="size-4 text-ink-muted" /> : null}
              <span className="font-semibold">{toLabel}</span>
            </span>
            <span className="sr-only">{t("directory.role.confirmPair", { from: fromLabel, to: toLabel })}</span>
          </p>
          {consequence ? <p className="break-keep text-body text-ink-muted">{consequence}</p> : null}
        </div>
      }
      // 소유자로 올리면 무엇을 넘기는지(나와 같은 권한, 소유자끼리는 서로의 역할을 바꾸거나 내보낼 수 없음)와 되돌릴 수 없음을 말한다.
      warning={
        kind === "promoteOwner"
          ? t("directory.role.confirmOwnerWarning", { name: member.displayName, owner: names.owner })
          : undefined
      }
      tone={kind === "promoteOwner" ? "destructive" : "default"}
      confirmLabel={t("directory.role.confirmAction")}
      busyLabel={t("directory.role.confirmBusy")}
      cancelLabel={t("directory.role.cancel")}
      busy={roleChange.pending}
      error={roleChange.error}
      lockedReason={offline ? <BlockedReason frame="changeIt" /> : undefined}
      onCancel={onCancel}
      onConfirm={() => {
        void roleChange.apply(member, to).then((ok) => {
          if (ok) onDone(to);
        });
      }}
    />
  );
}

/**
 * 관리 묶음 맨 아래의 정지(또는 정지 풀기)·내보내기 줄 (#5781). 줄 전체가 단추이고, 되돌리기 어려운 쪽(정지·내보내기)은
 * 위험색이다. 정지 풀기는 막는 일이 아니라 여는 일이라 잉크색이다. 성공하면 정지 줄 오른쪽 끝에 그 자리 영수증이 선다
 * (역할 줄의 「바뀜」과 같은 규칙 — 토스트는 이 앱에 없다).
 */
function LifecycleRows({
  suspension,
  removable,
  offline,
  receipt,
  rowsRef,
  onPick,
  t,
}: {
  suspension: SuspensionAction | null;
  removable: boolean;
  offline: boolean;
  receipt: SuspensionAction | null;
  rowsRef: RefObject<HTMLDivElement>;
  onPick: (action: MemberLifecycleAction) => void;
  t: Format;
}) {
  // 한 줄 행동은 최소 48이고, 이용 정지는 설명 한 줄을 늘 보여서 그만큼 높아진다. 전폭 행이라 눌림은 크기 변형(`press`)이
  // 아니라 채움이다(ADR-0179 D5 · B4-3, `pressLedger.test.ts`).
  const rowButton =
    "flex min-h-control-lg w-full min-w-0 flex-1 flex-col items-start justify-center px-4 py-3 text-start text-body row-wash focus-visible:focus-ring disabled:opacity-50";
  const suspendHintId = "member-profile-suspend-hint";
  return (
    <div ref={rowsRef} className="flex min-w-0 flex-col divide-y divide-line" data-testid="member-profile-lifecycle">
      {suspension !== null ? (
        <div className="flex min-w-0 items-center">
          <button
            type="button"
            className={cn(rowButton, suspension === "suspend" ? "text-danger" : "text-ink", !removable && "rounded-b-lg")}
            disabled={offline}
            aria-label={suspension === "suspend" ? t("directory.lifecycle.suspend") : t("directory.lifecycle.reinstate")}
            aria-describedby={
              [offline ? OFFLINE_REASON_ID : null, suspension === "suspend" ? suspendHintId : null]
                .filter((id): id is string => id !== null)
                .join(" ") || undefined
            }
            data-testid={suspension === "suspend" ? "member-profile-suspend" : "member-profile-reinstate"}
            onClick={() => onPick(suspension)}
          >
            <span>{suspension === "suspend" ? t("directory.lifecycle.suspend") : t("directory.lifecycle.reinstate")}</span>
            {suspension === "suspend" ? (
              <span id={suspendHintId} className="break-keep text-meta text-ink-muted" data-testid="member-profile-suspend-hint">
                {t("directory.lifecycle.suspendHint")}
              </span>
            ) : null}
          </button>
          {/* 영수증 자리는 늘 서 있다(낭독 영역이 미리 등록된다). 줄 높이는 단추가 정하고, 글이 와도 줄 높이가 움직이지 않는다. */}
          <span
            role="status"
            className={cn("inline-flex shrink-0 items-center gap-1 text-meta text-ink-muted", receipt !== null && "pe-4")}
            data-testid="member-profile-lifecycle-receipt"
          >
            {receipt !== null ? (
              <>
                <Check aria-hidden="true" className="size-4" />
                {receipt === "suspend"
                  ? t("directory.lifecycle.suspendedReceipt")
                  : t("directory.lifecycle.reinstatedReceipt")}
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      {removable ? (
        <button
          type="button"
          className={cn(rowButton, "rounded-b-lg text-danger")}
          disabled={offline}
          aria-describedby={offline ? OFFLINE_REASON_ID : undefined}
          data-testid="member-profile-remove"
          onClick={() => onPick("remove")}
        >
          {t("directory.lifecycle.remove")}
        </button>
      ) : null}
    </div>
  );
}

/**
 * 정지·정지 풀기·내보내기 확인 단계 (#5781). 문장은 서버가 실제로 하는 일이다(`routes/member_lifecycle.rs`·
 * `membership_lifecycle.rs`·`session_end.rs`·`join.rs` 를 읽고 맞췄다):
 *
 * - 정지: 모든 토큰·세션·푸시 등록이 끝나고(로그아웃, 폰 알림 멈춤), 정지된 동안 로그인은 403 이다. 글·채널 멤버십은 그대로다.
 *   정지된 사람은 소유자·관리자의 명부에만 실린다(#5814): 그 둘에게는 글쓴이 이름이 그대로, 다른 사람에게는 「나간 멤버」다.
 *   소유자·관리자는 멤버 탭의 「정지됨」에서 다시 열어 풀 수 있다.
 * - 정지 풀기: 상태만 활성으로 돌린다(`credentials_restored: false`) — 다시 로그인해야 한다. 채널은 그대로다. 정지할 때 보류된
 *   예약 메시지(`hold_member_schedules_in_tx`: `failed` + `sessions_ended`)는 풀어도 그대로라 저절로 나가지 않는다.
 * - 내보내기: 모든 채널·DM 멤버십이 지워지고 세션이 끝나며 예약 메시지가 취소된다. 글은 남는다. 같은 이메일은 다시 들어오지 못한다
 *   (`join.rs`: 지워진 계정의 주소는 409 `EmailUnavailable`) — 그래서 「되돌릴 수 없어요」다.
 */
function LifecycleConfirm({
  member,
  action,
  labels,
  offline,
  lifecycle,
  onCancel,
  onApplied,
  t,
}: {
  member: RosterMember;
  action: MemberLifecycleAction;
  labels: RoleLabels;
  offline: boolean;
  lifecycle: MemberLifecycleHandle;
  onCancel: () => void;
  onApplied: (result: WorkspaceMemberLifecycle) => void;
  t: Format;
}) {
  const name = member.displayName;
  // 정지된 사람은 소유자·관리자의 명부에만 실린다(#5814): 글쓴이 이름과 「정지됨」 묶음이 누구에게 보이는지를 역할 이름으로 말한다.
  const viewers = { owner: roleKeyLabel("owner", labels, t), admin: roleKeyLabel("admin", labels, t) };
  const lines =
    action === "suspend"
      ? [
          t("directory.lifecycle.suspendSignOut"),
          t("directory.lifecycle.suspendKeeps", viewers),
          t("directory.lifecycle.suspendUndo", viewers),
        ]
      : action === "reinstate"
        ? [t("directory.lifecycle.reinstateBody"), t("directory.lifecycle.reinstateSchedules")]
        : [t("directory.lifecycle.removeLeaves"), t("directory.lifecycle.removeKeeps")];
  // 사전 문장은 자기 인자만 받는다(남는 인자를 주면 문장 대신 「내용을 볼 수 없어요」가 선다): 소유자 이름은 그 문장에만.
  const error =
    lifecycle.failure === null
      ? null
      : lifecycle.failure === "lastOwner"
        ? t(LIFECYCLE_ERROR_KEYS.lastOwner, { owner: roleKeyLabel("owner", labels, t) })
        : t(LIFECYCLE_ERROR_KEYS[lifecycle.failure]);
  return (
    <ConfirmStage
      testId="member-profile-lifecycle-stage"
      title={
        action === "suspend"
          ? t("directory.lifecycle.suspendTitle", { name })
          : action === "reinstate"
            ? t("directory.lifecycle.reinstateTitle", { name })
            : t("directory.lifecycle.removeTitle", { name })
      }
      description={
        <div className="flex flex-col gap-2" data-testid="member-profile-lifecycle-lines">
          {lines.map((line) => (
            <p key={line} className="break-keep text-body text-ink-muted">
              {line}
            </p>
          ))}
        </div>
      }
      warning={action === "remove" ? t("directory.lifecycle.removeWarning") : undefined}
      tone={action === "reinstate" ? "default" : "destructive"}
      confirmLabel={
        action === "suspend"
          ? t("directory.lifecycle.suspend")
          : action === "reinstate"
            ? t("directory.lifecycle.reinstate")
            : t("directory.lifecycle.removeAction")
      }
      busyLabel={
        action === "suspend"
          ? t("directory.lifecycle.suspendBusy")
          : action === "reinstate"
            ? t("directory.lifecycle.reinstateBusy")
            : t("directory.lifecycle.removeBusy")
      }
      cancelLabel={t("directory.lifecycle.cancel")}
      busy={lifecycle.pending}
      error={error}
      lockedReason={offline ? <BlockedReason frame="changeIt" /> : undefined}
      onCancel={onCancel}
      onConfirm={() => {
        void lifecycle.run(member, action, onApplied);
      }}
    />
  );
}

/** 이 창에서 내보낸 뒤(#5781): 결과 한 줄과 「닫기」. 그 사람은 명부에서 빠졌으므로 본문(행동·관리)은 서지 않는다. */
function RemovedResult({ member, close, t }: { member: RosterMember; close: () => void; t: Format }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="flex min-w-0 flex-col gap-3 p-4" data-testid="member-profile-removed">
      <p role="status" className="break-keep text-title font-semibold text-ink [overflow-wrap:anywhere]">
        {t("directory.lifecycle.removedTitle", { name: member.displayName })}
      </p>
      <div className="flex justify-end pt-1">
        <Button ref={closeRef} type="button" size="sm" className="tap-target" onClick={close} data-testid="member-profile-removed-close">
          {t("directory.lifecycle.removedClose")}
        </Button>
      </div>
    </div>
  );
}

/** 신고하기와 차단하기의 줄. 줄 전체가 단추다. */
function PlainRow({ className, offline, busy = false, onClick, testId, children }: { className: string; offline: boolean; busy?: boolean; onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button
      type="button"
      className={cn(ROW_CLASS, "w-full text-start text-body row-wash focus-visible:focus-ring disabled:opacity-50", className)}
      disabled={offline}
      aria-busy={busy || undefined}
      aria-describedby={offline ? OFFLINE_REASON_ID : undefined}
      onClick={onClick}
      data-testid={testId}
    >
      {children}
    </button>
  );
}

/** 신고하기 줄. 보낸 뒤에는 그 자리가 결과다. */
function ReportRow({ outcome, offline, onOpen, rowRef, edge, t }: {
  outcome: ReportOutcome | null;
  offline: boolean;
  onOpen: () => void;
  rowRef: RefObject<HTMLDivElement>;
  /** 아래에 차단 줄이 있으면 위 모서리만 둥글다. */
  edge: string;
  t: Format;
}) {
  const guard = usePressGuard(outcome);
  const plain = outcome?.sent === true && !outcome.nameHidden && !outcome.noteDropped;
  return (
    <div ref={rowRef} onClickCapture={outcome === null ? undefined : guard}>
      {outcome === null ? (
        <PlainRow className={cn("text-ink", edge)} offline={offline} onClick={onOpen} testId="member-profile-report">
          <Flag aria-hidden="true" className="size-4 text-ink-muted" />
          {t("moderation.report.action")}
        </PlainRow>
      ) : (
        <div tabIndex={-1} className={cn(ROW_CLASS, "focus-visible:focus-ring", edge)} data-testid="member-profile-reported">
          {plain ? (
            <>
              <Flag aria-hidden="true" className="size-4 text-ink-muted" />
              <span className="min-w-0 flex-1 text-body text-ink-muted">{t("moderation.report.action")}</span>
              <span role="status" className="text-meta text-ink-muted">{t("moderation.report.sent")}</span>
            </>
          ) : (
            <ReportResult outcome={outcome} target="member" className="flex-1" />
          )}
        </div>
      )}
    </div>
  );
}

/** 차단하기 줄(ADR-0241 D11). 차단한 사람이면 같은 자리가 「차단 풀기」다: 묻지 않고 푼다. */
function BlockRow({ member, blocked, offline, onOpen, rowRef, edge, t }: {
  member: RosterMember;
  blocked: boolean;
  offline: boolean;
  onOpen: () => void;
  rowRef: RefObject<HTMLDivElement>;
  edge: string;
  t: Format;
}) {
  const { unblock, busy, error } = useBlock(member.id);
  const guard = usePressGuard(blocked);
  return (
    <div ref={rowRef} onClickCapture={guard}>
      <PlainRow
        className={cn(blocked ? "text-ink" : "text-danger", edge)}
        offline={offline}
        busy={busy}
        onClick={blocked ? unblock : onOpen}
        testId={blocked ? "member-profile-unblock" : "member-profile-block"}
      >
        {blocked ? <Undo2 aria-hidden="true" className="size-4 text-ink-muted" /> : <Ban aria-hidden="true" className="size-4" />}
        {t(!blocked ? "moderation.block.action" : busy ? "moderation.block.undoBusy" : "moderation.block.undo")}
      </PlainRow>
      {error !== null && <p role="alert" className="px-4 pb-2 text-meta text-danger" data-testid="member-profile-block-error">{error}</p>}
    </div>
  );
}

function ReadyProfile({
  member,
  directory,
  close,
  reset,
  roleChange,
  roleStage,
  lifecycle,
  lifecycleStage,
  reportStage,
  blockStage,
  held,
  hold,
}: {
  member: RosterMember;
  directory: Directory;
  close: () => void;
  reset: IssuePasswordResetHandle;
  roleChange: ChangeWorkspaceRoleHandle;
  roleStage: RoleStage;
  lifecycle: MemberLifecycleHandle;
  lifecycleStage: LifecycleStage;
  reportStage: ReportStage;
  blockStage: ReportStage;
  /** 이 창이 붙든 사람(명부에서 빠진 뒤에도 보이는 값). 없으면 명부의 값이 그대로다. */
  held: HeldMember | null;
  hold: (next: HeldMember) => void;
}) {
  const { session, workspaceId } = useSession();
  const messages = useMessages();
  const t = messages.formatMessage;
  const labels = useRoleLabels(workspaceId);
  const { pendingMemberId, error, openDm } = useOpenDm();
  const openAgentProfile = useOpenAgentProfile();
  const navigate = useNavigate();
  // 내 개인 에이전트(#8124): 나만 부를 수 있다는 것을 여기서 말하고, 설정은 내 도구 화면으로 간다.
  const onlyMine = myPersonalAgent(member, session.member.id) !== null;
  const owner =
    member.kind === "agent"
      ? memberFor(directory, member.ownerHumanId ?? member.owner?.id)
      : null;
  const ownerName = owner?.displayName.trim() || member.owner?.displayName.trim() || null;
  const personalOwner =
    member.kind === "agent" &&
    isPersonalClassifiedAgent(member) &&
    uuidEq(member.ownerHumanId ?? member.owner?.id, session.member.id);
  const personalBadge = personalOwner
    ? agentOwnerBadge(member, directory, session.member.id, t("hostedAgents.invite.scopePersonal"))
    : null;
  const viewer = memberFor(directory, session.member.id);
  const viewerRole = viewer?.role;
  const assignable = assignableWorkspaceRoles(viewerRole, session.member.id, member);
  const lock = workspaceRoleLock(viewerRole, session.member.id, member);
  const canManage = canSeeMemberManagement(viewerRole, session.member.id, member);
  // 「재설정 링크 만들기」(ADR-0215 D6, #4603). 서버 사다리의 거울이고 권위는 서버다.
  const canIssueReset = canIssuePasswordReset(viewerRole, session.member.id, member);
  const email = profileEmail(viewerRole, member);
  // 정지·내보내기 줄(#5781). 서버 사다리의 거울이고 권위는 서버다.
  const suspension = suspensionAction(viewerRole, session.member.id, member);
  const removable = canRemoveWorkspaceMember(viewerRole, session.member.id, member);
  const removed = held?.removed === true;
  const resetOpenRef = useRef<HTMLButtonElement | null>(null);
  const roleRowRef = useRef<HTMLDivElement>(null);
  const lifecycleRowsRef = useRef<HTMLDivElement>(null);
  const stageFrameRef = useRef<HTMLDivElement>(null);
  const receipt = useInlineConfirm();
  const lifecycleReceipt = useInlineConfirm();
  const [lifecycleDone, setLifecycleDone] = useState<SuspensionAction | null>(null);
  const wasStaged = useRef(false);
  const wasLifecycleStaged = useRef(false);
  const mention = useClipboardCopy(`@${member.handle}`);
  const [mentionFailed, setMentionFailed] = useState(false);
  // 확인 단계를 취소하면 초점이 단계를 연 단추로 돌아온다(단추가 다시 그려진 뒤에).
  useEffect(() => {
    if (reset.cancelTick === 0) return;
    resetOpenRef.current?.focus();
  }, [reset.cancelTick]);
  // 역할 확인 단계가 내려가면(취소·Esc·성공) 초점이 역할 자리로 돌아온다. 소유자로 올린 뒤에는 고르개가 글이 되므로 그 글로.
  useEffect(() => {
    if (roleStage.pending !== null) {
      wasStaged.current = true;
      return;
    }
    if (!wasStaged.current) return;
    wasStaged.current = false;
    roleRowRef.current
      ?.querySelector<HTMLElement>('[data-testid="member-profile-role"], [data-testid="member-profile-role-text"]')
      ?.focus();
  }, [roleStage.pending]);
  // 정지·풀기 단계가 내려가면(취소·Esc·성공) 초점이 정지 줄로 돌아온다(정지한 뒤에는 같은 자리의 「정지 풀기」). 내보내기를
  // 취소하면 내보내기 줄로. 내보낸 뒤에는 결과의 「닫기」가 초점을 받는다(`RemovedResult`).
  const lastLifecycle = useRef<MemberLifecycleAction | null>(null);
  useEffect(() => {
    if (lifecycleStage.pending !== null) {
      wasLifecycleStaged.current = true;
      lastLifecycle.current = lifecycleStage.pending;
      return;
    }
    if (!wasLifecycleStaged.current) return;
    wasLifecycleStaged.current = false;
    if (removed) return;
    const selector =
      lastLifecycle.current === "remove"
        ? '[data-testid="member-profile-remove"]'
        : '[data-testid="member-profile-suspend"], [data-testid="member-profile-reinstate"]';
    lifecycleRowsRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [lifecycleStage.pending, removed]);
  // 신고 단계가 내려가면(취소 · Esc · 보냄) 초점이 신고하기 줄로 돌아온다. 보낸 뒤에는 그 자리의 결과가 받는다.
  const { canReport, canBlock, blocks } = useHidden();
  const reportable = canReport && member.status === "active" && !uuidEq(member.id, session.member.id);
  const [reported, setReported] = useState<ReportOutcome | null>(null);
  const reportRowRef = useRef<HTMLDivElement>(null);
  const wasReporting = useRef(false);
  useEffect(() => {
    if (wasReporting.current && !reportStage.open) {
      reportRowRef.current
        ?.querySelector<HTMLElement>('[data-testid="member-profile-report"], [data-testid="member-profile-reported"]')
        ?.focus({ preventScroll: true });
    }
    wasReporting.current = reportStage.open;
  }, [reportStage.open]);
  // 차단 단계도 같다: 취소하면 「차단하기」로, 차단했으면 같은 자리의 「차단 풀기」로 돌아온다.
  const blocked = blocks.some((one) => uuidEq(one.memberId, member.id));
  const blockable = canBlock && (blocked || canBlockMember(member, session.member.id));
  const blockRowRef = useRef<HTMLDivElement>(null);
  const wasBlocking = useRef(false);
  useEffect(() => {
    if (wasBlocking.current && !blockStage.open) {
      const row = blockRowRef.current?.querySelector("button");
      row?.focus({ preventScroll: true });
      // 본문을 걷은 동안 바깥 스크롤이 맨 위로 갔다. 낮은 창에서도 초점 받은 줄이 보이게 한다.
      row?.scrollIntoView?.({ block: "nearest" });
    }
    wasBlocking.current = blockStage.open;
  }, [blockStage.open]);
  const availability = dmAvailability(member, session.member.id);
  const offline = useOffline();
  const opening = pendingMemberId === member.id;

  async function startDm() {
    if (opening || offline || availability.kind !== "ready") return;
    if (await openDm(member)) close();
  }

  const dmUnavailable =
    availability.kind === "self"
      ? t("directory.profile.dmSelf")
      : availability.kind === "inactive"
        ? t("directory.profile.dmInactive", { status: t(availability.labelKey) })
        : null;

  const finishRoleStage = (to: RoleKey) => {
    roleStage.finish();
    roleChange.clearError();
    receipt.confirm();
    // 붙든 사람(정지된 멤버 — 명부에 없다)의 역할은 다시 읽은 명부가 고쳐 주지 않는다: 붙든 값을 고친다.
    if (held !== null) hold({ ...held, member: { ...held.member, role: to } });
  };

  // 정지·풀기·내보내기가 성공했다(#5781). 명부 캐시를 고친 뒤, 다시 읽기 전에 불린다(`useMemberLifecycle`): 단계를 내리고,
  // 그 사람을 붙든다(정지·풀기는 명부에서 빠지는 옛 서버를 위한 다리, 내보내기는 결과 화면). 내보낸 사람은 상태를 바꾸지 않고
  // 결과로 넘어간다.
  const applyLifecycle = (action: MemberLifecycleAction, result: WorkspaceMemberLifecycle) => {
    lifecycle.clearError();
    if (action === "remove") {
      hold({ member, removed: true });
    } else {
      hold({ member: { ...member, status: result.status }, removed: false });
      setLifecycleDone(action);
      lifecycleReceipt.confirm();
    }
    lifecycleStage.finish();
  };

  const stageUp =
    reset.phase !== PasswordResetPhase.Idle ||
    roleStage.pending !== null ||
    lifecycleStage.pending !== null ||
    reportStage.open ||
    blockStage.open ||
    removed;
  // 오프라인 사유 줄. 잠긴 단추들이 이 문장을 `aria-describedby` 로 가리키므로 한 번만 선다: 단계가 서 있으면 단계 위의 띠
  // (창 위 모서리를 따라 둥글게 — 창은 넘치는 것을 자르지 않는다), 프로필 본문이면 얼굴 아래·행동 위의 둥근 줄
  // (오른쪽 위 X 자리와 겹치지 않게, 그리고 잠긴 「메시지 보내기」 바로 위에서 까닭을 말하게).
  const offlineBanner = (placement: "band" | "inline") => (
    <InlineBanner
      tone="neutral"
      message={t("directory.profile.offline")}
      messageId={OFFLINE_REASON_ID}
      separator={placement === "band"}
      className={placement === "band" ? "rounded-t-2xl" : "rounded-lg"}
      testId="member-profile-offline"
    />
  );

  const lifecycleAction = lifecycleStage.pending;
  const resetUp = reset.phase !== PasswordResetPhase.Idle;
  // 얼굴 아래 자리만 덮는 단계(역할·정지·풀기·내보내기, 내보낸 결과). 재설정은 얼굴까지 덮는다(아래 `resetUp`).
  const stage = resetUp ? null : roleStage.pending !== null ? (
      <RoleConfirm
        member={member}
        to={roleStage.pending}
        labels={labels}
        offline={offline}
        roleChange={roleChange}
        onCancel={roleStage.cancel}
        onDone={finishRoleStage}
        t={t}
      />
    ) : lifecycleAction !== null ? (
      <LifecycleConfirm
        member={member}
        action={lifecycleAction}
        labels={labels}
        offline={offline}
        lifecycle={lifecycle}
        onCancel={lifecycleStage.cancel}
        onApplied={(result) => applyLifecycle(lifecycleAction, result)}
        t={t}
      />
    ) : removed ? (
      <RemovedResult member={member} close={close} t={t} />
    ) : reportStage.open ? (
      <MemberReportStage
        member={member}
        sending={reportStage.sending}
        onCancel={reportStage.end}
        onDone={(outcome) => {
          setReported(outcome);
          reportStage.end();
        }}
      />
    ) : blockStage.open ? (
      <BlockStage member={member} sending={blockStage.sending} onCancel={blockStage.end} onDone={blockStage.end} />
    ) : null;

  // 단계가 서면 그 단계가 보이게 바깥 스크롤을 가장 적게 움직인다(좁은 창·200%에서 큰 얼굴 아래 단계가 접힌 아래에 서지 않게).
  // 단계는 서는 순간 초점을 자기 안으로 가져가되 스크롤은 막는다(`ConfirmStage` 의 `preventScroll`) — 움직임은 여기 한 곳이다.
  const stageKey =
    roleStage.pending !== null
      ? "role"
      : lifecycleStage.pending !== null
        ? "lifecycle"
        : removed
          ? "removed"
          : reportStage.open
            ? "report"
            : blockStage.open
              ? "block"
              : null;
  const underHero = stageUp && !resetUp;
  const blockUp = stageKey === "block";
  useEffect(() => {
    if (stageKey === null) return;
    stageFrameRef.current?.firstElementChild?.scrollIntoView?.({ block: "nearest" });
  }, [stageKey]);

  // 역할 확인·정지·내보내기 단계는 큰 얼굴 묶음을 제자리에 남기고 **그 아래 자리만** 덮어 선다(#5780 검수 r2 N2): 아래 자리의
  // 본문과 단계가 한 격자 칸에 겹치고, 본문은 단계가 서 있는 동안 자리만 지킨다(`invisible` — 보이지도, 초점이 닿지도,
  // 보조기술에 읽히지도 않는다). 그래서 창 높이는 얼굴 + (본문과 단계 중 큰 쪽)이고, 단계가 서고 내려갈 때 창이 뛰지 않는다
  // (r1 M2: 전에는 548 → 157). 본문은 떼지 않으므로 스크롤 자리·「바뀜」 낭독 자리도 그대로다. 단계의 내용과 단추는 한
  // 덩어리로 얼굴 바로 아래에 선다(단추를 바닥에 떼어 두지 않는다 — r2 N2 의 빈 자리).
  //
  // 비밀번호 재설정 단계는 바깥 격자 칸에서 **얼굴을 포함한 스크롤 그릇 전체**와 겹친다(#5781 검수 r1 M1, #5780 r2 의 모양):
  // 창 높이는 그대로이고, 단계는 그 높이 안에서 굴러 바닥 줄이 늘 창 안에 선다.
  return (
    <>
      {offline && stageUp ? offlineBanner("band") : null}
      <div className="grid min-h-0 grid-cols-1 grid-rows-1" data-testid="member-profile-cover">
        <div
          className={cn(
            "col-start-1 row-start-1 flex min-h-0 flex-col gap-6 overflow-y-auto",
            // 차단 단계는 제 여백을 스스로 든다. 프로필의 여백까지 두르면 시안보다 아래가 24px 더 빈다.
            blockUp ? "pt-6" : "px-6 pb-6 pt-8",
            resetUp && "invisible"
          )}
          aria-hidden={resetUp || undefined}
          data-testid="member-profile-scroll"
        >
          <div className={cn("min-w-0", blockUp && "hidden")}>
            <ProfileHero member={member} removed={removed} blocked={blocked} personalBadge={personalBadge} t={t} />
          </div>
          <div className="grid min-w-0 grid-cols-1 grid-rows-1" data-testid="member-profile-frame">
            <div
              className={cn("col-start-1 row-start-1 flex min-w-0 flex-col gap-6", blockUp ? "hidden" : underHero && "invisible")}
              aria-hidden={underHero || undefined}
              data-testid="member-profile-body"
            >
              {offline && !stageUp ? offlineBanner("inline") : null}

              <div className="flex flex-col items-center gap-2">
                <ButtonRow className="justify-center" data-testid="member-profile-actions">
                  {availability.kind === "ready" && (
                    <Button
                      type="button"
                      // 차단한 사람에게는 보낼 수 없다. 지난 대화를 보는 단추로 바뀐다(#8175, 확정 시안).
                      variant={blocked ? "secondary" : "default"}
                      autoFocus
                      disabled={offline}
                      aria-describedby={offline ? OFFLINE_REASON_ID : undefined}
                      aria-busy={opening || undefined}
                      data-testid="member-profile-dm"
                      onClick={() => void startDm()}
                    >
                      <MessageSquare aria-hidden="true" />
                      {opening ? t("directory.profile.messageBusy") : blocked ? t("directory.profile.openBlocked") : t("directory.profile.message")}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid="member-profile-copy-mention"
                    data-done={mention.copied ? "" : undefined}
                    onClick={() =>
                      void mention.copy().then((ok) => {
                        setMentionFailed(!ok);
                      })
                    }
                  >
                    {mention.copied ? <Check aria-hidden="true" /> : <AtSign aria-hidden="true" />}
                    {mention.copied ? t("directory.profile.copied") : t("directory.profile.copyMention")}
                  </Button>
                  {member.kind === "agent" &&
                    canReadAgentPrivateSettings(
                      { id: session.member.id, kind: session.member.kind, role: viewerRole },
                      member
                    ) && (
                    <Button
                      type="button"
                      variant="secondary"
                      data-testid="member-profile-routing"
                      onClick={(event) => {
                        // WebKit does not focus a clicked button by default. Give the
                        // nested routing dialog an explicit active opener for Esc return.
                        event.currentTarget.focus();
                        if (onlyMine) {
                          close();
                          navigate(AI_CONNECT_HUB_PATH);
                          return;
                        }
                        openAgentProfile(member.id);
                      }}
                    >
                      <SlidersHorizontal aria-hidden="true" />
                      {t(onlyMine ? "timeline.requestCard.agentSettings" : "directory.profile.routing")}
                    </Button>
                  )}
                </ButtonRow>
                {mentionFailed ? (
                  <p role="alert" className="break-keep text-meta text-danger" data-testid="member-profile-copy-error">
                    {t("directory.profile.copyFailed")}
                  </p>
                ) : null}
                {dmUnavailable && (
                  <p className="break-keep text-center text-meta text-ink-muted" data-testid="member-profile-dm-unavailable">
                    {dmUnavailable}
                  </p>
                )}
              </div>

              {error?.memberId === member.id && (
                <InlineBanner
                  message={error.message}
                  actionLabel={t("directory.profile.retry")}
                  actionBusy={opening}
                  onAction={() => void startDm()}
                  separator={false}
                  testId="member-profile-dm-error"
                />
              )}

              <InfoGroup
                member={member}
                email={email}
                ownerName={ownerName}
                personalBadge={personalBadge}
                onlyMine={onlyMine}
                t={t}
              />

              {member.kind === "agent" && (
                <AgentTeamMemoryProfileRow
                  workspaceId={workspaceId}
                  agent={member}
                  viewerMemberId={session.member.id}
                  viewerRole={viewerRole}
                  offline={offline}
                  offlineReasonId={OFFLINE_REASON_ID}
                />
              )}

              {(reportable || blockable) && (
                <Group testId="member-profile-report-group">
                  {reportable && (
                    <ReportRow outcome={reported} offline={offline} onOpen={reportStage.begin} rowRef={reportRowRef} edge={blockable ? "rounded-t-lg" : "rounded-lg"} t={t} />
                  )}
                  {blockable && (
                    <BlockRow
                      member={member}
                      blocked={blocked}
                      offline={offline}
                      onOpen={blockStage.begin}
                      rowRef={blockRowRef}
                      edge={reportable ? "rounded-b-lg" : "rounded-lg"}
                      t={t}
                    />
                  )}
                </Group>
              )}

              {canManage && (
                <ManageSection t={t}>
                  {(assignable.length > 0 || member.role !== undefined) && (
                    <RoleRow
                      member={member}
                      assignable={assignable}
                      labels={labels}
                      offline={offline}
                      busy={roleChange.pending}
                      receipt={receipt.confirmed}
                      roleRowRef={roleRowRef}
                      lockReason={
                        lock === "ownerPeer"
                          ? t("directory.role.lockedOwnerPeer", { owner: roleKeyLabel("owner", labels, t) })
                          : lock === "adminCeiling"
                            ? t("directory.role.lockedAdminCeiling", {
                                admin: roleKeyLabel("admin", labels, t),
                                owner: roleKeyLabel("owner", labels, t),
                              })
                            : null
                      }
                      onPick={(role) => {
                        roleChange.clearError();
                        roleStage.open(role);
                      }}
                      t={t}
                    />
                  )}
                  {canIssueReset && (
                    <div className={cn(ROW_CLASS, "flex-wrap justify-between")} data-testid="member-profile-reset-row">
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="text-body text-ink">{t("recovery.issue.factTerm")}</span>
                        <span className="break-keep text-meta text-ink-muted">{t("recovery.issue.entryHint")}</span>
                      </div>
                      <Button
                        ref={resetOpenRef}
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="tap-target shrink-0"
                        disabled={offline}
                        aria-describedby={offline ? OFFLINE_REASON_ID : undefined}
                        data-testid="member-profile-reset-open"
                        onClick={reset.begin}
                      >
                        {t("recovery.issue.entryAction")}
                      </Button>
                    </div>
                  )}
                  {suspension !== null || removable ? (
                    <LifecycleRows
                      suspension={suspension}
                      removable={removable}
                      offline={offline}
                      receipt={lifecycleReceipt.confirmed ? lifecycleDone : null}
                      rowsRef={lifecycleRowsRef}
                      onPick={(action) => {
                        lifecycle.clearError();
                        lifecycleStage.open(action);
                      }}
                      t={t}
                    />
                  ) : null}
                </ManageSection>
              )}
            </div>
            {stage !== null ? (
              <div
                ref={stageFrameRef}
                className="col-start-1 row-start-1 flex min-w-0 flex-col"
                data-testid="member-profile-stage-frame"
              >
                {stage}
              </div>
            ) : null}
          </div>
        </div>
        {resetUp ? (
          <div className="col-start-1 row-start-1 flex min-h-0 flex-col" data-testid="member-profile-reset-frame">
            <PasswordResetStage
              member={member}
              reset={reset}
              offline={offline}
              offlineReasonId={offline ? OFFLINE_REASON_ID : undefined}
              close={close}
            />
          </div>
        ) : null}
      </div>
    </>
  );
}

export function CloseButton({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <div className="absolute right-3 top-3">
      <IconButton
        size="default"
        label={label}
        tooltipSide="bottom"
        tooltipAlign="end"
        onClick={onClose}
        data-testid="member-profile-close"
        className="tap-target text-ink-muted"
      >
        <X aria-hidden="true" className="size-4" />
      </IconButton>
    </div>
  );
}

function MemberProfilePanel({
  target,
  close,
}: {
  target: MemberProfileTarget;
  close: () => void;
}) {
  const { workspaceId } = useSession();
  const messages = useMessages();
  const t = messages.formatMessage;
  const offline = useOffline();
  const reset = useIssuePasswordReset();
  const roleChange = useChangeWorkspaceRole();
  const [pendingRole, setPendingRole] = useState<RoleKey | null>(null);
  // 역할 단계를 「취소」로 내리는 길(취소 단추·Esc)은 이 가드 하나를 거친다: 요청이 나갔으면 취소는 아무것도 되돌리지 못하니
  // 단계는 그대로 서서 결과를 기다린다(#5780 검수 r1 H1). 바깥 누름은 아래 `onInteractOutside` 가 같은 조건으로 막는다.
  const cancelRoleStage = () => {
    if (roleChange.pending) return;
    setPendingRole(null);
    roleChange.clearError();
  };
  const roleStage: RoleStage = {
    pending: pendingRole,
    open: setPendingRole,
    cancel: cancelRoleStage,
    finish: useCallback(() => setPendingRole(null), []),
  };
  const lifecycle = useMemberLifecycle();
  const [pendingLifecycle, setPendingLifecycle] = useState<MemberLifecycleAction | null>(null);
  // 정지·풀기·내보내기 단계도 같은 가드를 거친다(#5781): 요청이 나간 뒤의 취소·Esc 는 아무 일 없다.
  const cancelLifecycleStage = () => {
    if (lifecycle.pending) return;
    setPendingLifecycle(null);
    lifecycle.clearError();
  };
  const lifecycleStage: LifecycleStage = {
    pending: pendingLifecycle,
    open: setPendingLifecycle,
    cancel: cancelLifecycleStage,
    finish: useCallback(() => setPendingLifecycle(null), []),
  };
  const [reporting, setReporting] = useState(false);
  const reportSending = useRef(false);
  const reportStage: ReportStage = {
    open: reporting,
    sending: reportSending,
    begin: () => setReporting(true),
    end: () => setReporting(false),
  };
  const [blocking, setBlocking] = useState(false);
  const blockSending = useRef(false);
  const blockStage: ReportStage = {
    open: blocking,
    sending: blockSending,
    begin: () => setBlocking(true),
    end: () => setBlocking(false),
  };
  const [held, setHeld] = useState<HeldMember | null>(null);
  const query = useDirectory(workspaceId);
  const live = memberFor(query.directory, target.memberId);
  // 내보낸 뒤에는 명부가 무엇이든 결과를 보인다. 그 밖에는 명부가 이기고, 붙든 값은 명부에 그 사람이 없을 때만(옛 서버) 쓴다.
  const member = held?.removed === true ? held.member : (live ?? held?.member ?? null);
  const hasNoCachedRoster = query.directory.members.length === 0;
  const viewState = memberProfileViewState({
    hasMember: member !== null,
    pending: query.isPending,
    failed: query.error !== null,
    hasCachedRoster: !hasNoCachedRoster,
    offline,
  });
  const title = member
    ? t("directory.profile.title", { name: member.displayName })
    : t("directory.profile.titleUnknown");
  // X 는 단계(비밀번호 재설정·역할 확인·정지·내보내기, 내보낸 결과)가 서 있지 않을 때만 선다: 링크가 선 뒤에는 「닫기」만
  // 닫아야 하고(다시 볼 길이 없는 값), 확인 단계에서는 그 단계의 취소가 문이다(Esc 도 단계만 내린다).
  // 차단 단계는 창 전체를 갖는 한 장이라 X 도 선다(확정 시안). 보내는 동안에는 닫지 않는다.
  // 그 사람이 명부에서 사라졌으면(그사이 다른 사람이 내보냄 → 다시 읽은 명부) 단계는 서지 않으니 X 가 선다.
  const showClose =
    member === null ||
    (reset.phase === PasswordResetPhase.Idle && pendingRole === null && pendingLifecycle === null && !reporting && held?.removed !== true);

  return (
    <DialogContent
      opener={target.opener}
      data-testid="member-profile-dialog"
      className="gap-0"
      // 연 줄이 사라졌으면(내보낸 사람의 멤버 탭 줄) 초점을 문서 맨 위로 떨어뜨리지 않고 그 목록의 이웃 줄이나 검색 칸으로
      // 돌린다(#5781 검수 r1 M3). 연 줄이 그대로 있으면 `DialogContent` 가 그 줄로 돌린다.
      onCloseAutoFocus={(event) => {
        if (target.opener?.isConnected) return;
        if (focusOpenerFallback(target.neighbors)) event.preventDefault();
      }}
      // Esc는 가장 위 층의 것이다(§3.4): 확인 단계가 서 있으면 그 단계만 닫고, 요청이 나갔거나
      // 링크가 선 뒤에는 아무것도 닫지 않는다. 링크는 다시 볼 길이 없는 값이라 Esc 한 번과
      // 바깥 누름 한 번에 사라지게 두지 않고 「닫기」만 닫는다.
      onEscapeKeyDown={(event) => {
        // 그 사람을 그리지 못하면 단계도 없다: Esc 는 창을 닫는다.
        if (member === null) return;
        if (reset.phase !== PasswordResetPhase.Idle) {
          event.preventDefault();
          reset.cancel();
          return;
        }
        if (pendingRole !== null) {
          event.preventDefault();
          // 단계만 내린다(요청이 도는 동안은 아무 일 없다). 초점은 `ReadyProfile` 이 역할 자리로 돌린다.
          cancelRoleStage();
          return;
        }
        if (pendingLifecycle !== null) {
          event.preventDefault();
          cancelLifecycleStage();
          return;
        }
        if (reporting) {
          event.preventDefault();
          if (!reportSending.current) setReporting(false);
          return;
        }
        if (blocking) {
          event.preventDefault();
          if (!blockSending.current) setBlocking(false);
        }
      }}
      onInteractOutside={(event) => {
        if (
          reset.phase === PasswordResetPhase.Issuing ||
          reset.phase === PasswordResetPhase.Issued ||
          roleChange.pending ||
          lifecycle.pending ||
          reportSending.current ||
          blockSending.current
        ) {
          event.preventDefault();
        }
      }}
    >
      {member ? (
        <>
          <DialogTitle className="sr-only">{title}</DialogTitle>
          <DialogDescription className="sr-only">{t("directory.profile.description")}</DialogDescription>
        </>
      ) : (
        <div className="flex flex-col gap-1 p-4">
          {/* 오른쪽 위 X(12 + 34)를 비킨다: 칸 여백 16 + 32 = 48. */}
          <DialogTitle className="pe-8">{title}</DialogTitle>
          <DialogDescription className="sr-only">{t("directory.profile.description")}</DialogDescription>
        </div>
      )}

      <DialogBody className="pt-0" scrollClassName="px-0">
        {member ? (
          <ReadyProfile
            member={member}
            directory={query.directory}
            close={close}
            reset={reset}
            roleChange={roleChange}
            roleStage={roleStage}
            lifecycle={lifecycle}
            lifecycleStage={lifecycleStage}
            reportStage={reportStage}
            blockStage={blockStage}
            held={held}
            hold={setHeld}
          />
        ) : viewState === "loading" ? (
          <ProfileSkeleton label={t("directory.profile.loading")} />
        ) : viewState === "error" ? (
          <LoadFailureBox
            titleKey={CONNECTION_KEYS.loadMemberProfileTitle}
            cause={loadCauseOf(query.error)}
            onRetry={() => void query.refetch()}
            testId="member-profile-error"
          />
        ) : (
          <>
            {offline && (
              <InlineBanner
                tone="neutral"
                message={t("directory.profile.offlineMissing")}
                testId="member-profile-offline"
              />
            )}
            <EmptyInvite
              headline={t("directory.profile.emptyHeadline")}
              detail={t("directory.profile.emptyDetail")}
              actions={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void query.refetch()}
                >
                  {t("directory.profile.emptyAction")}
                </Button>
              }
              testId="member-profile-empty"
            />
          </>
        )}
      </DialogBody>

      {/* X 는 DOM 끝에 둔다: 열릴 때 첫 초점이 X 가 아니라 주 행동(메시지 보내기)으로 가고, 자리는 오른쪽 위다. */}
      {showClose ? <CloseButton label={t("directory.profile.close")} onClose={() => !(blocking && blockSending.current) && close()} /> : null}
    </DialogContent>
  );
}

/** 프로필 창. 여는 문은 `MemberProfileProvider`이고, 이 파일은 처음 열 때 받는다. */
export function MemberProfileDialog({ target, close }: { target: MemberProfileTarget | null; close: () => void }) {
  return (
    <Dialog open={target !== null} onOpenChange={(next) => !next && close()}>
      {target && <MemberProfilePanel key={target.memberId} target={target} close={close} />}
    </Dialog>
  );
}
