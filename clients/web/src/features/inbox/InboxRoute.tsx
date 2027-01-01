import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { seatWords } from "@momo/core/features/inbox/serverInbox";
import { BellRing, KeyRound } from "lucide-react";
import { useConsent } from "@/features/aiConsent/useConsent";
import { ConsentTask } from "@/features/aiConsent/TeamConsent";
import { useSession } from "@/app/session";
import { useIsMobileShell } from "@/app/shellNav";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import {
  EmptyInvite,
  InlineBanner,
  Skeleton,
} from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { loadCauseOf, loadFailureSentence } from "@/features/common/loadFailure";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import {
  formatRenotifyClockLabel,
  isEntryExcludedByRenotify,
} from "@momo/core/features/timeline/mentionRenotify";
import { Avatar } from "@/features/timeline/MessageRow";
import { memberFor } from "@/features/workspace/useWorkspace";
import { channelPath, renotifyAnchorPath, searchHitPath, watchForMessageId } from "./anchor";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import { Card } from "@/design/ui/card";
import { Button } from "@/design/ui/button";
import { FilterTabs } from "@/features/common/FilterTabs";
import { reminderIsOverdue } from "@momo/core/features/reminders/model";
import { RemindersPanel } from "@/features/reminders/RemindersPanel";
import { useReminders } from "@/features/reminders/useReminders";
import { LocalPaneInbox } from "./LocalPaneInbox";
import { isDesktop } from "@/lib/tauri";
import type { DecisionOutcome } from "@momo/core/features/timeline/approvalDecision";
import { SurfaceUnavailableSection } from "@/features/capabilities/SurfaceUnavailable";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { decisionNote, receiptSaidInPane, settledStatusLine, type DecisionNote } from "./approvalsPanel";
import { useSettledApproval, settledApprovalFor } from "@/features/timeline/settledApprovals";
import { timeLabel } from "@/features/timeline/timeLabel";
import {
  filterMailbox,
  mailboxCounts,
  mailboxFilterHasTasks,
  mailboxFilterLabelKey,
  parseMailboxFilter,
  type MailboxEntry,
  type MailboxFilter,
} from "@momo/core/features/inbox/mailbox";
import {
  findAgentArrivalLineBounded,
  unreadAgentArrivalIds,
  visibleAgentArrivals,
  type AgentInviteNotice,
} from "@momo/core/features/hostedAgents/inviteNotices";
import { actorToken, relativeLabel } from "@momo/core/features/inbox/model";
import { mailboxSource, mailboxSourceLine } from "@momo/core/features/inbox/source";
import {
  projectSignalInboxItems,
  type ProjectedSignalInboxItem,
} from "@momo/core/features/inbox/signalInbox";
import {
  claimSignalHandoff,
  resumeSignalAutomation,
} from "@momo/core/features/inbox/signalInboxApi";
import { SignalInboxSection } from "./SignalInboxSection";
import { TeamMemoryNoticesSection } from "./TeamMemoryNoticesSection";
import {
  canShowWebTeamMemoryNotices,
  filterWebTeamMemoryNotices,
} from "./teamMemoryNoticesModel";
import type { TeamMemoryAdminNotice } from "@momo/core/features/inbox/serverInbox";
import { revokeAgentTeamMemory } from "@momo/core/features/memory/agentGrantsApi";
import { useDocumentForeground } from "@/features/chat/useChannelViewingBeat";
import { useFeedContext, useInvalidateApprovals, useMentionCount, useUnreadMentionChannels, useMarkRead } from "./useInbox";
import { ReportsDesk } from "@/features/moderation/LazyReportsDesk";
import { useMaskedMailbox, useMaskEntry } from "@/features/moderation/maskInbox";
import { useOpenReports } from "@/features/moderation/useOpenReports";
import { useMailbox, useMailboxReadActions } from "./useMailbox";
import { AgentDefaultAsk } from "./AgentDefaultAsk";
import { useAgentAsk } from "./useAgentAsk";
import { agentDefaultAsk, needsMeTodo } from "@momo/core/features/inbox/needsMe";
import { useNeedsMe } from "./useNeedsMe";
import { useSignalClock } from "./useSignalClock";
import { useWorkArrivals } from "./useWorkArrivals";
import { useAgentArrivals, useReadInviteNotices } from "@/features/hostedAgents/useInviteNotices";
import { useWorkConfirmations } from "./useWorkConfirmations";
import { useWorkConfirmMoves } from "./workConfirmMoves";
import { WorkConfirmSection } from "./WorkConfirmSection";
import { useQueryClient } from "@tanstack/react-query";
import { currentAccountKey } from "@/app/queryClient";
import { InboxAskStack } from "./InboxAskStack";
import { MailboxList, type ArrivalRow } from "./MailboxList";
import { InboxDetail } from "./InboxDetail";
import {
  mailboxTabs,
  mailboxTabsSpec,
  mailFilterOf,
  parseWebMailboxFilter,
  webMailboxPanelId,
  webMailboxTabId,
} from "./mailboxTab";
import { BlockedListLine } from "@/features/common/BlockedReason";
import type { LocaleService } from "@momo/core/i18n";

// =============================================================================
// 인박스 (#3663). 메일함·알림함처럼 **나와 관련된 것의 목록**과 오른쪽의 **맥락 패널**.
//
// 한 줄은 「누가 · 어디서 · 무슨 일로 나를 찾았는가」다: DM, 나를 부른 멘션, 내 글에
// 달린 답글, 내가 허락해야 하는 일. 줄을 고르면 오른쪽에 그 대화와 답장 입력(처리할
// 일이면 결정 버튼)이 열린다. 목록의 원천과 한계는 core `mailbox.ts`와
// `useMailbox.ts` 머리말에 있다 — 서버 인박스 투영(ADR-0199)이 정본이고, 투영이 없는
// 구 서버에서는 이미 있는 읽기 계약을 모아 보여 준다. 클라이언트가 세거나 지어낸 것은 없다.
//
// 「조용한 게 정상」은 그대로다: 알림은 꺼 두는 것이 아니라 애초에 보내지 않는다.
// 이 표면은 그 급진적 감축을 안전하게 만드는 그물이다.
//
// ## 승인함이기도 하다 (goal W-AP1)
//
// 결정 컨트롤은 타임라인 카드와 공유하는 `ApprovalActions` 한 벌이다. 세 번째
// 표면을 세우면 세 번째 멱등 정책과 세 번째 409 문구가 생긴다. 이 파일은 그
// 컨트롤을 패널 안에 놓고, 결정의 답(영수증)을 한 줄로 말하는 일만 한다.
// =============================================================================

type EmptyCopy = { headline: string; detail?: string };

/** 서버 투영은 읽은 것을 30일 남기고, 구 서버는 남기지 않는다. 빈 화면이 그 사실을 말한다. */
function emptyCopyFor(
  filter: MailboxFilter,
  source: "server" | "composed" | "probing",
  formatMessage: LocaleService["formatMessage"]
): EmptyCopy {
  const server = source === "server";
  switch (filter) {
    case "all":
      return { headline: formatMessage("inbox.empty.allHeadline") };
    case "unread":
      return {
        headline: formatMessage("inbox.empty.unreadHeadline"),
        detail: server
          ? formatMessage("inbox.empty.unreadServerDetail")
          : formatMessage("inbox.empty.unreadComposedDetail"),
      };
    case "mention":
      return server
        ? {
            headline: formatMessage("inbox.empty.mentionServerHeadline"),
            detail: formatMessage("inbox.empty.mentionServerDetail"),
          }
        : {
            headline: formatMessage("inbox.empty.mentionComposedHeadline"),
            detail: formatMessage("inbox.empty.mentionComposedDetail"),
          };
    case "reply":
      return {
        headline: formatMessage("inbox.empty.replyHeadline"),
        detail: formatMessage("inbox.empty.replyDetail"),
      };
    case "dm":
      return {
        headline: formatMessage("inbox.empty.dmHeadline"),
        detail: formatMessage("inbox.empty.dmDetail"),
      };
    case "thread":
      // 두 원천의 「스레드」는 약속이 다르다: 서버는 내가 참여한 스레드의 새 글, 구 서버는
      // 내가 쓴 글에 달린 새 답글만 안다. 빈 화면은 그 원천이 말할 수 있는 것만 말한다.
      return server
        ? {
            headline: formatMessage("inbox.empty.threadServerHeadline"),
            detail: formatMessage("inbox.empty.threadServerDetail"),
          }
        : {
            headline: formatMessage("inbox.empty.threadComposedHeadline"),
            detail: formatMessage("inbox.empty.threadComposedDetail"),
          };
    case "task":
      return { headline: formatMessage("inbox.empty.taskHeadline") };
  }
}

/**
 * 결정 대기가 비었는데 이 기기의 칸이 내 결정을 기다릴 때(#2776, design-review H1).
 * 「처리할 일이 없습니다」는 위의 「응답 필요」 줄과 모순이다.
 */
function emptyWithLocalWaiting(formatMessage: LocaleService["formatMessage"]): EmptyCopy {
  return {
    headline: formatMessage("inbox.empty.localWaitingHeadline"),
    detail: formatMessage("inbox.empty.localWaitingDetail"),
  };
}

// 목록 칸 폭 22rem(352). 아래 목록 칸의 `w-[22rem]`과 같은 값이다.
const INBOX_LIST_PX = 352;
// 상세가 두 칸일 때 지켜야 하는 폭 = 256(16rem). 스레드 항목의 입력 카드가 도구 줄(첨부·멘션·이모지·보내기·「예약해서
// 보내기」)을 카드 안에 담고, 메시지 이름이 한 줄로 서는 가장 좁은 칸이 252쯤이라(검수 잰 값) 리듬 배수(8)로 올렸다.
// 이 폭에 맞는 기존 토큰이 없다: `--spacing-pane-sm`(192)은 「목록으로 읽히는 폭」이고 입력 카드는 그보다 넓다.
// 이 자리의 폭이 목록 + 이 값에 못 미치면 폰 폭과 같은 한 칸(목록 ↔ 상세)이 된다. 값은 화면 폭이 아니라 **인박스
// 자리의 폭**에 건다 — 같은 창 폭도 사이드바를 펴면 자리가 332(사이드바 324 + 오른쪽 인셋 8) 줄어 상세가 36px로
// 눌렸다(#5754). 문턱은 자리 608 = 사이드바를 편 창 940이다(창 900×600 · 사이드바 펼침은 한 칸).
const INBOX_DETAIL_FLOOR_PX = 256;
const INBOX_SPLIT_MIN_PX = INBOX_LIST_PX + INBOX_DETAIL_FLOOR_PX;

/** 이 상자의 폭이 두 칸에 모자란가. 폭을 모르면(0 · ResizeObserver 없음) 모자라다고 하지 않는다. */
function useRouteTooNarrow(ref: React.RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const read = () => {
      const width = node.getBoundingClientRect().width;
      if (width > 0) setNarrow(width < INBOX_SPLIT_MIN_PX);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return narrow;
}

// 대기 원장은 이력을 주지 않는다. 이 기기에서 받은 결과와 자리만 기억한다.
// 채널·사람·질문·일회용 값은 저장하지 않고, 다시 와도 결정 컨트롤을 복원하지 않는다.
export type RecordLine = { key: string; text: string; position: number; time?: string };
const DECISIONS = "inbox-decisions";
const NO_RECORDS: RecordLine[] = [];
function useAskHistory(scope: string) {
  const client = useQueryClient();
  const account = currentAccountKey();
  const key = useMemo(() => [DECISIONS, account, scope], [account, scope]);
  const visit = useMemo(() => ({ account, scope, keys: new Set<string>() }), [account, scope]).keys;
  // 서버에 묻는 값이 아니라 이 기기의 기억이라, 질의가 아니라 저장소만 구독한다.
  const subscribe = useCallback((changed: () => void) => client.getQueryCache().subscribe(changed), [client]);
  const history = useSyncExternalStore(subscribe, () => client.getQueryData<RecordLine[]>(key) ?? NO_RECORDS);
  const remember = (line: RecordLine) => {
    if (currentAccountKey() !== account) return;
    // 이미 처리한 앞줄이 원장에서 빠진 뒤에도 그 자리를 세고, 늦게 빠지는 줄은 두 번 세지 않는다.
    for (const previous of history.filter(row => visit.has(row.key)).sort((a, b) => a.position - b.position)) {
      if (previous.position <= line.position) line.position += 1;
    }
    visit.add(line.key);
    client.setQueryDefaults([DECISIONS], { gcTime: Infinity });
    client.setQueryData<RecordLine[]>(key, (old = []) => [line, ...old.filter(row => row.key !== line.key)].slice(0, 200));
  };
  return { history, visit, remember };
}

export type AskHistory = ReturnType<typeof useAskHistory>;

export function InboxRoute() {
  const { session } = useSession();
  const navigate = useNavigate();
  const locale = useLocaleService();
  const needs = useNeedsMe();
  const localWaiting = needs.panes;
  const [params, setParams] = useSearchParams();
  const confirmations = useWorkConfirmations(true);
  const isPhoneShell = useIsMobileShell();
  const routeRef = useRef<HTMLDivElement | null>(null);
  const routeTooNarrow = useRouteTooNarrow(routeRef);
  // 한 칸(목록 ↔ 상세): 폰 폭 셸이거나 이 자리가 두 칸에 모자랄 때.
  const isMobile = isPhoneShell || routeTooNarrow;
  const consent = useConsent();
  const consentCount = consent?.view?.inbox ? 1 : 0;
  const tasksProvided = isSurfaceProvided("approvals") || consentCount > 0;
  // 「답글」은 서버 투영에만 있는 종류다. 구 서버에서는 항상 빈 탭이 되므로 세우지 않는다.
  const rawFilter = params.get("filter");
  const mailbox = useMaskedMailbox(
    useMailbox(rawFilter === "reminders" ? "reminders" : parseMailboxFilter(rawFilter))
  );
  const formatMessage = useFormatMessage();
  const isServer = mailbox.source === "server";
  const reports = useOpenReports();
  // 관리자인지 아직 모르는데 「신고」로 들어왔으면 칸부터 세운다: 「전체」를 보이다가 바꾸지 않는다.
  const hasReportsTab = reports.desk === "reports" || (reports.desk === "unknown" && rawFilter === "reports");
  const tabs = useMemo(
    () => mailboxTabs(tasksProvided, isServer, hasReportsTab),
    [tasksProvided, isServer, hasReportsTab]
  );
  const filter = parseWebMailboxFilter(rawFilter, tabs);
  const mailFilter = mailFilterOf(filter);
  const context = useFeedContext();
  const mentionCount = useMentionCount();
  const reminders = useReminders(session.member.workspaceId);
  const reminderDueCount = (reminders.data?.reminders ?? []).filter((row) =>
    reminderIsOverdue(row, Date.now())
  ).length;

  const markMentionsRead = useMarkRead();
  const unreadChannels = useUnreadMentionChannels();
  const invalidateApprovals = useInvalidateApprovals();
  const {
    markRead,
    markUnread,
    markAllRead: markAllServerRead,
    markTeamMemoryNoticeRead,
    revokeTeamMemoryGrant,
  } = useMailboxReadActions();
  const offline = useOffline();
  const [confirmingAll, setConfirmingAll] = useState(false);
  const seatScope = `${session.member.workspaceId}|${session.member.id}`;
  const records = useAskHistory(seatScope);
  const currentSeatScope = useRef(seatScope);
  currentSeatScope.current = seatScope;
  const [receipt, setNote] = useState<(DecisionNote & { seatScope?: string }) | null>(null);
  const note = receipt?.seatScope && receipt.seatScope !== seatScope ? null : receipt;
  const [readError, setReadError] = useState<string | null>(null);
  const [readBusy, setReadBusy] = useState(false);

  // 고른 항목은 읽음 처리로 서버 투영에서 사라질 수 있다(읽은 멘션). 그래도 패널과
  // 목록의 그 줄은 사용자가 다른 줄을 고를 때까지 남는다 — 메일함이 읽은 편지를
  // 손 밑에서 치우지 않는 것과 같다. 스냅샷은 사라진 줄만 대신한다.
  const [picked, setSelected] = useState<MailboxEntry | null>(null);
  // 스냅샷도 가린다: 고른 뒤에 신고한 글이면 붙들어 둔 줄에 옛 이름과 글이 남아 있다.
  const maskEntry = useMaskEntry();
  const selected = useMemo(() => picked && maskEntry(picked), [picked, maskEntry]);

  // Only the current inbox snapshot can supply a seat decision, never a picked snapshot.
  const seats = confirmations.seats;
  const entries = useMemo(() => {
    if (!seats?.length || !mailboxFilterHasTasks(filter)) return mailbox.entries;
    const pending = seats.map((row): MailboxEntry => {
      const words = seatWords(row, formatMessage);
      return {
        key: `seat:${row.seatRequestId}`, kind: "task", channelId: row.channel.id, channelLabel: words.channel,
        actor: words.owner, actorMemberId: row.requester.memberId, actorIsAgent: false,
        source: mailboxSource("task", { kind: "channel", name: row.channel.name }, false),
        typeLabel: words.request, reason: `${words.request} · ${words.channel}`,
        preview: `${words.channel} · ${words.asks}`, unread: true, unreadCount: 0,
        atMs: row.requestedAtMs, timeLabel: relativeLabel(formatMessage, row.requestedAtMs, Date.now()),
      };
    });
    return [...pending, ...mailbox.entries];
  }, [seats, filter, formatMessage, mailbox.entries]);
  const seatTarget = params.get("seat");
  const openedSeat = useRef<string | null>(null);
  useEffect(() => {
    if (!seatTarget) {
      openedSeat.current = null;
      return;
    }
    if (filter !== "task" || openedSeat.current === seatTarget) return;
    const entry = entries.find(item => item.key === `seat:${seatTarget}`);
    if (entry) {
      openedSeat.current = seatTarget;
      setSelected(entry);
      setParams({ filter }, { replace: true });
    }
  }, [entries, filter, seatTarget, setParams]);

  const live = useMemo(
    () =>
      selected === null
        ? null
        : (entries.find((entry) => entry.key === selected.key) ?? null),
    [entries, selected]
  );

  // **승인은 예외다** (#5116). 승인 원장이 답했는데 고른 승인이 목록에 없으면 그 승인은 더 이상 결정을
  // 기다리지 않는다: 이 클라이언트가 방금 결정했든, 다른 기기에서 결정됐든(원장은 카드의 `message.edited`
  // 신호로 바로 다시 읽힌다, `ApprovalsLiveSync`) 같다. 스냅샷은 읽은 멘션 같은 줄을 손 밑에서 치우지
  // 않으려는 장치이지 결정이 끝난 승인을 선택된 채 붙들어 두는 장치가 아니다 — 되돌릴 수 없는 액션이라
  // 낡은 컨트롤이 남는 값이 다르다. 이 렌더부터 패널과 줄이 없고, 아래 효과가 선택을 놓고 초점을 잇는다.
  const approvalGone =
    selected !== null &&
    selected.task !== undefined &&
    live === null &&
    mailbox.ledgerAnswered;
  // 접근 상실·재알림 비노출 대상이 된 줄은 응답 순서와 무관하게 선택 스냅샷이 목록·상세에 되살리지 않는다(High 2).
  const selectedSuppressed =
    selected !== null &&
    isEntryExcludedByRenotify(
      selected,
      mailbox.mentionRenotifyExclusion,
      mailbox.suppressedChannelIds,
      mailbox.accessibleChannelIds
    );
  // 목록에서 이미 빠진 선택 줄은 최신 채널 접근 확인이 끝나기 전(오프라인·재조회 대기·실패)에는 미리보기를 숨긴다.
  const selectedUnverified =
    selected !== null &&
    live === null &&
    (offline || mailbox.channelsAccessVerified === false);
  const selectedGone = approvalGone || selectedSuppressed || (selected?.key.startsWith("seat:") === true &&
    (!live || records.history.some(row => row.key === selected.key)));
  const active: MailboxEntry | null =
    selectedGone || selectedUnverified ? null : (live ?? selected);

  // 상세 패널이나 결과 줄이 이미 말하는 결정은 배너가 낭독만 맡는다(#5174 L5).
  const activeSeat = seats?.find(row => active?.key === `seat:${row.seatRequestId}`);
  const paneApprovalId = active?.task?.approvalId;
  const paneReceipt = useSettledApproval(paneApprovalId);
  const recorded = note?.approvalId && records.history.some(row => row.key === `approval:${note.approvalId}`)
    ? settledApprovalFor(note.approvalId) : null;
  const bannerYields = (recorded && note?.text === settledStatusLine(recorded.status, formatMessage)) || receiptSaidInPane(note, {
    approvalId: paneApprovalId,
    line: paneReceipt === null ? null : settledStatusLine(paneReceipt.status, formatMessage),
  });

  const counts = useMemo(() => mailboxCounts(mailbox.entries), [mailbox.entries]);

  const shown = useMemo(() => {
    if (mailFilter === null) return [];
    const filtered = filterMailbox(entries, mailFilter);
    if (
      selected === null ||
      selectedGone ||
      selectedUnverified ||
      filtered.some((e) => e.key === selected.key)
    ) {
      return filtered;
    }
    // 고른 줄이 필터 밖으로 빠졌다(읽음으로 바뀐 줄이 「안 읽음」에서 빠지는 식).
    // 사용자가 보고 있는 줄이므로 그 자리에 남긴다.
    return [...filtered, active ?? selected].sort((a, b) =>
      a.kind === "task" && b.kind !== "task"
        ? -1
        : b.kind === "task" && a.kind !== "task"
          ? 1
          : b.atMs - a.atMs
    );
  }, [entries, mailFilter, selected, active, selectedGone, selectedUnverified]);

  const asks = shown.filter(row => row.kind === "task");
  const letters = shown.filter(row => row.kind !== "task");
  const visibleRecords = records.history;
  const hasAsks = mailboxFilterHasTasks(filter) && (asks.length > 0 || visibleRecords.length > 0);
  const rememberResult = (entry: MailboxEntry, text: string, at?: number) => {
    const position = asks.filter(row => !records.history.some(line => line.key === row.key))
      .findIndex(row => row.key === entry.key);
    records.remember({
      key: entry.key, text: entry.task?.approvalAction && !entry.hidden ? [text, entry.task.approvalAction].join(" · ") : text, position: Math.max(0, position),
      ...(at !== undefined ? { time: timeLabel(at) } : {}),
    });
  };

  useEffect(() => {
    setNote(null);
  }, [filter, seatScope]);

  // 원장이 뺀 승인의 자리를 이웃 줄로 잇는다(#5116). 디자인 시스템의 「행이 사라질 때 초점은 다음 행으로,
  // 다음이 없으면 앞 행으로, 행이 하나도 없으면 목록으로」 규칙을 따른다. **줄을 대신 고르지는 않는다**:
  // 초점은 줄에 앉을 뿐 선택이 아니다(Enter·클릭이 선택이다, `MailboxList`). 다음 줄을 자동으로 열면
  // 안 읽은 줄이 읽음이 되고(열어서 읽는 것이 읽음이다), 되돌릴 수 없는 결정 컨트롤이 방금 누른 자리에
  // 그대로 선다 — 누른 손이 다음 승인을 결정하게 된다.
  const listPaneRef = useRef<HTMLDivElement | null>(null);
  // 마지막으로 그린 목록의 줄 순서: 사라진 줄이 어디에 있었는지는 사라진 뒤에는 알 수 없다.
  const shownKeys = useRef<string[]>([]);
  useEffect(() => {
    if (!selectedGone && !selectedUnverified) {
      shownKeys.current = shown.map((entry) => entry.key);
    }
  });
  useEffect(() => {
    if (!selectedGone || selected === null) return;
    const before = shownKeys.current;
    const at = before.indexOf(selected.key);
    const remaining = new Set(shown.map((entry) => entry.key));
    const neighbor = [
      ...before.slice(at + 1),
      ...before.slice(0, Math.max(at, 0)).reverse(),
    ].find((key) => remaining.has(key));
    setSelected(null);
    // 초점이 패널·줄과 함께 사라졌을 때만 옮긴다. 사용자가 이미 다른 곳(사이드바, 다른 줄)에 있으면 뺏지 않는다.
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body && document.body.contains(focused)) {
      return;
    }
    const pane = listPaneRef.current;
    const row = Array.from(
      pane?.querySelectorAll<HTMLElement>("[data-mailbox-row]") ?? []
    ).find((element) => element.getAttribute("data-entry-key") === neighbor);
    (row ?? pane)?.focus();
  }, [selectedGone, selected, shown]);

  // 한 칸에서 열었다 돌아오면 열었던 줄에 초점을 주고 목록 스크롤을 되돌린다(목록 칸이 떼였다 다시 붙어 맨 위로 갔다).
  const openedRef = useRef<{ key: string; scrollTop: number } | null>(null);
  // 읽음을 보낸 대화의 자리(열쇠와 순번). 고를 때와 아래 효과가 같은 글을 두 번 보내지 않는다.
  const talkReadSent = useRef("");
  const select = useCallback(
    (entry: MailboxEntry) => {
      openedRef.current = {
        key: entry.key,
        scrollTop: listPaneRef.current?.scrollTop ?? 0,
      };
      setReadError(null);
      setSelected(entry);
      if (entry.kind === "task") requestAnimationFrame(() => {
        routeRef.current?.querySelector<HTMLElement>('[data-testid="inbox-detail"]')?.focus();
      });
      // 열어서 읽는 것이 읽음이다. 처리할 일은 결정이 닫는다.
      if (entry.unread && entry.kind !== "task" && !offline) {
        talkReadSent.current = `${entry.key}:${entry.seq}`;
        setSelected({ ...entry, unread: false, unreadCount: 0 });
        void markRead(entry).catch(() => {
          // 서버가 거절하면 되돌려 사실대로 안 읽음으로 둔다(이미 선택이 비었거나 바뀐 경우 되살리지 않는다).
          setSelected((current) => (current?.key === entry.key ? entry : current));
          setReadError(formatMessage("inbox.error.markRead"));
        });
      }
    },
    [formatMessage, markRead, offline]
  );

  const toggleRead = useCallback(
    async (entry: MailboxEntry) => {
      setReadBusy(true);
      setReadError(null);
      try {
        if (entry.unread) {
          await markRead(entry);
          setSelected((current) =>
            current?.key === entry.key ? { ...entry, unread: false, unreadCount: 0 } : current
          );
        } else {
          await markUnread(entry);
          setSelected((current) =>
            current?.key === entry.key ? { ...entry, unread: true } : current
          );
        }
      } catch {
        setReadError(formatMessage("inbox.error.toggleRead"));
      } finally {
        setReadBusy(false);
      }
    },
    [formatMessage, markRead, markUnread]
  );

  // 열어 둔 대화에 온 답은 그 자리에서 읽힌다(#8126). 대화 화면을 보고 있을 때와 같이, 창이 앞에 있을 때만이다.
  const watching = useDocumentForeground(active?.talk === true);
  const arrivedSeq = live?.talk === true && live.unread && active !== null && !offline && watching ? live.seq : undefined;
  useEffect(() => {
    if (arrivedSeq === undefined || live === null || talkReadSent.current === `${live.key}:${arrivedSeq}`) return;
    talkReadSent.current = `${live.key}:${arrivedSeq}`;
    void markRead(live, "arrival_flush").catch(() => undefined);
  }, [arrivedSeq, live, markRead]);

  const onDecided = (outcome: DecisionOutcome, approvalId: string) => {
    const row = asks.find(item => item.task?.approvalId === approvalId);
    const line = outcome.status && settledStatusLine(outcome.status, formatMessage);
    if (row && line) {
      const result = outcome.status === "approved" ? formatMessage("inbox.row.decisionApproved")
        : outcome.status === "rejected" ? formatMessage("inbox.row.decisionRejected")
        : outcome.status === "expired" ? formatMessage("inbox.row.decisionExpired")
        : formatMessage("inbox.row.decisionCancelled");
      rememberResult(row, result, outcome.decidedAtMs);
    }
    setNote({ ...decisionNote(outcome, formatMessage), approvalId });
    invalidateApprovals();
  };

  // 초대를 받고 들어온 에이전트(#8079, 시안 A). 메시지가 아니라 알림이라 투영과 따로 읽고, 종류를 가르지 않는 두 탭에만 선다.
  const arrivals = useAgentArrivals();
  const readNotices = useReadInviteNotices();
  const arrivalsHere = filter === "all" || filter === "unread";
  const unreadArrivalIds = unreadAgentArrivalIds(arrivals);
  const arrivalRows = useMemo<ArrivalRow[]>(() => {
    return visibleAgentArrivals(arrivals, {
      filter,
      hasMore: mailbox.hasMore,
      oldestEntryAtMs: mailbox.entries.at(-1)?.atMs,
    }).map((notice) => ({
      kind: "arrival",
      key: notice.id,
      member: memberFor(context.directory, notice.agentMemberId) ?? null,
      actor: actorToken(context.actorFor(notice.agentMemberId)),
      actorIsAgent: true,
      sourceLine: mailboxSourceLine(mailboxSource("mention", context.placeFor(notice.channelId), false), formatMessage),
      preview: formatMessage("hostedAgents.invite.enteredNotice"),
      atMs: notice.createdAtMs,
      timeLabel: relativeLabel(formatMessage, notice.createdAtMs, Date.now()),
      unread: !notice.read,
      unreadCount: notice.read ? 0 : 1,
    }));
  }, [arrivals, context, filter, formatMessage, mailbox.entries, mailbox.hasMore]);
  // 누르면 읽은 것이 되고, 그 채널의 도착 줄(「내보내기」가 선 자리)로 간다. 줄을 못 찾아도 채널은 연다.
  const openingArrival = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const openArrival = useCallback(
    async (notice: AgentInviteNotice) => {
      if (openingArrival.current) return;
      openingArrival.current = true;
      const line = await findAgentArrivalLineBounded(session.member.workspaceId, notice);
      openingArrival.current = false;
      // 떠날 때 적는다: 먼저 적으면 「안 읽음」 탭에서 누른 줄이 손 밑에서 사라진 채 기다린다. 적지 못했으면 다시 안 읽음으로 선다.
      if (!notice.read && !offline) void readNotices([notice.id]).catch(() => undefined);
      if (!mounted.current) return;
      navigate(line === null ? channelPath(notice.channelId) : searchHitPath(notice.channelId, line.id, line.seq));
    },
    [navigate, offline, readNotices, session.member.workspaceId]
  );

  const markAllRead = useCallback(() => {
    setConfirmingAll(false);
    if (isServer) {
      // 항목만 읽음이 된다. 채널의 읽음 위치는 움직이지 않는다. 「두 번 쓰였어요」는 답해야 닫히므로 여기서 읽지 않는다.
      setReadError(null);
      const seen = arrivalsHere ? unreadArrivalIds : [];
      void Promise.all([markAllServerRead(mailFilter ?? "all"), readNotices(seen)]).catch(() => {
        setReadError(formatMessage("inbox.error.markAllRead"));
      });
      return;
    }
    for (const channel of unreadChannels) {
      void markMentionsRead(channel.channelId, channel.seq);
    }
  }, [arrivalsHere, mailFilter, formatMessage, isServer, markAllServerRead, markMentionsRead, readNotices, unreadArrivalIds, unreadChannels]);

  // 서버 경로는 읽어 온 쪽만 알 수 있어서 종류별 수를 지어내지 않는다. 서버가 센
  // 전체 안 읽음 수(와 이 목록에 함께 서는 들어온 에이전트)만 「전체」·「안 읽음」에 쓴다.
  const serverUnread =
    mailbox.serverUnreadCount === null && unreadArrivalIds.length === 0
      ? undefined
      : (mailbox.serverUnreadCount ?? 0) + unreadArrivalIds.length;
  const tabCounts: Partial<Record<(typeof tabs)[number], number>> = isServer
    ? {
        all: serverUnread,
        unread: serverUnread,
        task: needsMeTodo(needs) + consentCount,
        reminders: reminderDueCount,
        reports: reports.count,
      }
    : {
        all: counts.all,
        unread: counts.unread,
        mention: counts.mention,
        dm: counts.dm,
        thread: counts.thread,
        task: needsMeTodo(needs) + consentCount,
        reminders: reminderDueCount,
        reports: reports.count,
      };

  const showDetail = active !== null && mailFilter !== null;
  const listHidden = isMobile && showDetail;
  const wasListHidden = useRef(false);
  useLayoutEffect(() => {
    const returned = wasListHidden.current && !listHidden;
    wasListHidden.current = listHidden;
    const opened = openedRef.current;
    const pane = listPaneRef.current;
    if (!returned || opened === null || pane === null) return;
    pane.scrollTop = opened.scrollTop;
    // 칸 수만 바뀐 경우(사이드바 접기·펴기, 상세는 그대로)에는 초점을 건드리지 않는다.
    if (showDetail) return;
    const row = Array.from(
      pane.querySelectorAll<HTMLElement>("[data-mailbox-row]")
    ).find((element) => element.getAttribute("data-entry-key") === opened.key);
    row?.focus({ preventScroll: true });
  }, [listHidden, showDetail]);

  const viewerMember = memberFor(context.directory, session.member.id);
  const viewerRole = viewerMember?.role;
  const viewerMemberKind =
    session.member.kind === "human" ? viewerMember?.kind : session.member.kind;
  const signalNow = useSignalClock((mailbox.signalItems ?? []).length > 0);
  const projectedSignals = useMemo(
    () =>
      projectSignalInboxItems(mailbox.signalItems ?? [], {
        viewerMemberId: session.member.id,
        viewerRole,
        viewerMemberKind,
        rosterReady: context.rosterReady ?? false,
        rosterError: context.rosterError,
        accessibleChannels: context.channels,
        channelsReady: context.channelsReady ?? false,
        nowMs: signalNow,
      }),
    [
      mailbox.signalItems,
      session.member.id,
      viewerRole,
      viewerMemberKind,
      context.rosterReady,
      context.rosterError,
      context.channels,
      context.channelsReady,
      signalNow,
    ]
  );
  const visibleSignals =
    filter === "task" || filter === "all" ? projectedSignals : [];
  const hasVisibleSignals = visibleSignals.length > 0;

  // 내 확인을 기다리는 업무와 나에게 온 업무(#8202)는 승인처럼 처리할 일이 섞이는 탭에 선다.
  const confirmationsHere = mailboxFilterHasTasks(filter);
  const visibleConfirmations = confirmationsHere ? confirmations.rows : [];
  const settledConfirmation = useCallback((text: string) => setNote({ tone: "neutral", text }), []);
  const confirmMoves = useWorkConfirmMoves(confirmations.rows, settledConfirmation);
  const workArrivals = useWorkArrivals(confirmations.arrivals, confirmations.readAt, confirmationsHere && !listHidden, confirmMoves);
  const hasVisibleWork = visibleConfirmations.length > 0 || workArrivals.shown.length > 0;
  const focusList = useCallback(() => {
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const pane = listPaneRef.current;
      (pane?.querySelector<HTMLElement>("[data-mailbox-row]") ?? pane)?.focus();
    });
  }, []);

  const canShowTeamMemoryNotices = canShowWebTeamMemoryNotices({
    teamMemoryProvided: isSurfaceProvided("teamMemory"),
    directoryReady: context.rosterReady ?? false,
    role: viewerRole,
  });
  const memoryAsk = useAgentAsk(session.member.workspaceId, session.member.id, agentDefaultAsk(confirmations.notices)?.id);
  const showConsent = confirmationsHere && consentCount > 0;
  const expiry = filter === "all" || filter === "task" ? needs.keyExpiryTitle : undefined;
  const showAsk = canShowTeamMemoryNotices && (filter === "all" || filter === "task") && memoryAsk.visible;
  const visibleTeamMemoryNotices = useMemo(
    () =>
      filterWebTeamMemoryNotices(
        mailbox.teamMemoryNotices ?? [],
        filter,
        canShowTeamMemoryNotices
      ),
    [mailbox.teamMemoryNotices, filter, canShowTeamMemoryNotices]
  );
  const hasVisibleTeamMemoryNotices = visibleTeamMemoryNotices.length > 0;

  const handleOpenTeamMemoryAllowlist = useCallback(
    (notice: TeamMemoryAdminNotice) => {
      void markTeamMemoryNoticeRead?.(notice);
    },
    [markTeamMemoryNoticeRead]
  );

  const handleRevokeTeamMemoryFromNotice = useCallback(
    async (notice: TeamMemoryAdminNotice) => {
      if (!notice.agentMemberId) return;
      if (revokeTeamMemoryGrant) {
        await revokeTeamMemoryGrant(notice.agentMemberId);
      } else {
        await revokeAgentTeamMemory(session.member.workspaceId, notice.agentMemberId);
      }
      void markTeamMemoryNoticeRead?.(notice);
    },
    [revokeTeamMemoryGrant, session.member.workspaceId, markTeamMemoryNoticeRead]
  );

  const openSignalConversation = useCallback(
    (item: ProjectedSignalInboxItem) => {
      const seqQuery = item.messageSeq > 0 ? `?seq=${item.messageSeq}` : "";
      navigate(`/w/${session.member.workspaceId}/c/${item.channelId}${seqQuery}`);
    },
    [navigate, session.member.workspaceId]
  );

  const handleClaimSignal = useCallback(
    async (item: ProjectedSignalInboxItem) => {
      await claimSignalHandoff(session.member.workspaceId, item.signalId);
      mailbox.refetch();
      confirmations.refetch();
      openSignalConversation(item);
    },
    [session.member.workspaceId, mailbox, confirmations, openSignalConversation]
  );

  const handleOpenSignalAddress = useCallback(
    (item: ProjectedSignalInboxItem) => {
      if (!item.addressPolicy.canOpenAddress) return;
      navigate(`/w/${session.member.workspaceId}/settings`);
    },
    [navigate, session.member.workspaceId]
  );

  const handleResumeSignalAutomation = useCallback(
    async (item: ProjectedSignalInboxItem) => {
      if (!item.addressPolicy.canResumeAutomation) return;
      await resumeSignalAutomation(session.member.workspaceId, item.installationId);
      mailbox.refetch();
      confirmations.refetch();
    },
    [session.member.workspaceId, mailbox, confirmations]
  );

  // 옛 「에이전트」 탭 딥링크는 활동으로 보낸다(#3337). 이 이른 return 은 모든 훅 **아래**에 둔다 —
  // 위에 두면 인박스가 열린 채 그 링크로 올 때 훅 수가 달라져 화면이 죽는다(#5754 검수 2회차).
  if (params.get("filter") === "agents") {
    return <Navigate to="/activity" replace />;
  }

  // 로딩과 오류는 **이 탭에 보일 줄**이 없을 때만 말한다. 전체 항목 수(`entries`)로 가르면 투영에 줄이
  // 있는 순간 「처리할 일」 탭이 원장의 실패·로딩을 가리고 「지금 처리할 일이 없어요」라고 말한다 —
  // 그 탭의 내용은 승인 원장 하나다(#5092).
  // 오프라인에서는 재알림 묶음·미리보기를 화면 계층에서도 닫는다(High 1).
  const visibleMentionRenotify = offline ? null : (mailbox.mentionRenotify ?? null);
  const hasVisibleItems =
    showConsent || !!expiry || showAsk || hasAsks || shown.length > 0 ||
    visibleMentionRenotify != null ||
    hasVisibleSignals ||
    hasVisibleTeamMemoryNotices ||
    arrivalRows.length > 0 ||
    hasVisibleWork;
  // 아직 모르거나 읽지 못한 것을 「비어 있어요」라고 하지 않는다.
  const loadingRows = mailbox.isLoading || (confirmationsHere && confirmations.isPending);
  const failedRows = mailbox.error || (confirmationsHere && confirmations.isError);
  const state =
    loadingRows && !hasVisibleItems
      ? "loading"
      : failedRows && !hasVisibleItems
        ? "error"
        : !hasVisibleItems
          ? "empty"
          : "list";

  // 오프라인 띠의 「마지막 동기화 …. 아래는 그때의 상태예요」는 **아래에 받아 둔 목록이 서 있을 때만** 참이다(#5307 L4, 검수 5b). 스켈레톤이나 오류 상자
  // 위에서는 그때의 상태가 아래에 없으므로 「아직 이 목록을 한 번도 받지 못했어요」로 말한다. 시각은 값이 없으면(0) 같은 갈래다.
  // 「나중에」와 「신고」 탭은 자기 목록이 자기 로딩을 말하므로 그 목록의 시각을 그대로 쓴다.
  const bandSyncedAtMs = filter === "reminders" ? reminders.dataUpdatedAt : filter === "reports" ? reports.dataUpdatedAt : mailbox.updatedAtMs;
  const bandListBelow = mailFilter === null || hasVisibleItems || !(mailbox.isLoading || mailbox.error);
  const bandRelativeTime = bandListBelow && bandSyncedAtMs > 0 ? relativeLabel(formatMessage, bandSyncedAtMs, Date.now()) : null;

  const emptyCopy =
    filter === "task" && localWaiting > 0
      ? emptyWithLocalWaiting(formatMessage)
      : emptyCopyFor(mailFilter ?? "all", mailbox.source, formatMessage);
  const scopeLabel = formatMessage(mailboxFilterLabelKey(mailFilter ?? "all"));
  const serverUnreadHere = shown.some((e) => e.itemId !== undefined && e.unread);
  const canMarkAllServer =
    mailFilter !== null &&
    mailFilter !== "task" &&
    (serverUnreadHere ||
      ((filter === "all" || filter === "unread") &&
        (serverUnread ?? 0) > 0));

  return (
    <div ref={routeRef} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="inbox-route">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <SidebarDrawerToggle />
          <h1 className="text-title font-semibold">{formatMessage("inbox.route.title")}</h1>
        </div>
        <TryOnHeadSlot className="ms-auto" />
        <FilterTabs
          spec={mailboxTabsSpec(tabs)}
          value={filter}
          onChange={(next) => {
            // 필터를 바꾸면 고른 줄을 놓는다: 다른 종류의 줄이 새 필터의 목록과 패널에
            // 남아 있으면 「DM만」이 DM만이 아니게 된다.
            setSelected(null);
            setParams({ filter: next }, { replace: true });
          }}
          counts={tabCounts}
        />
      </header>

      {isDesktop() ? <LocalPaneInbox /> : null}

      {note && (
        // 같은 노드가 두 모습을 가진다: 패널이 같은 문장을 말하는 동안은 `sr-only`(낭독만, 닫기 단추 없음: 보이지 않는
        // 단추에 초점이 앉지 않게), 패널이 닫히면 눈에 보이는 배너. 노드를 갈아 끼우면 낭독이 두 번 된다.
        // 클래스는 정적 문자열이고 모습은 `data-said-in-pane`이 고른다(직접 문구 장부가 JSX 식 안의 문자열을 세므로).
        <div
          className="data-said-in-pane:sr-only"
          data-said-in-pane={bannerYields ? "" : undefined}
        >
          <InlineBanner
            tone={note.tone === "error" ? "error" : "neutral"}
            message={note.text}
            actionLabel={formatMessage("notifications.banner.dismiss")}
            onAction={bannerYields ? undefined : () => setNote(null)}
            testId="inbox-decision-note"
          />
        </div>
      )}

      {readError && (
        <InlineBanner
          tone="error"
          message={readError}
          actionLabel={formatMessage("notifications.banner.dismiss")}
          onAction={() => setReadError(null)}
          testId="inbox-read-error"
        />
      )}

      {offline && (
        <InlineBanner
          tone="neutral"
          message={<BlockedListLine relativeTime={bandRelativeTime} />}
          messageId="inbox-offline-reason"
          testId="inbox-offline"
        />
      )}

      {mailFilter === null ? (
        <div
          role="tabpanel"
          id={webMailboxPanelId(filter)}
          aria-labelledby={webMailboxTabId(filter)}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {filter === "reports" ? <ReportsDesk /> : <RemindersPanel />}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {!listHidden && (
            <div
              ref={listPaneRef}
              tabIndex={-1}
              role="tabpanel"
              id={webMailboxPanelId(filter)}
              aria-labelledby={webMailboxTabId(filter)}
              data-testid="inbox-list-pane"
              className={
                isMobile
                  ? "min-h-0 flex-1 overflow-y-auto focus-visible:focus-ring"
                  : "min-h-0 w-[22rem] shrink-0 overflow-y-auto border-r border-line focus-visible:focus-ring"
              }
            >
              {state === "error" ? (
                <LoadFailureBox
                  titleKey={CONNECTION_KEYS.loadInboxTitle}
                  cause={loadCauseOf(mailbox.failure)}
                  onRetry={() => {
                    mailbox.refetch();
                    if (confirmations.isError) confirmations.refetch();
                  }}
                  testId="inbox-error"
                />
              ) : filter === "task" && !seats?.length && mailbox.tasksAbsent && !showConsent && !expiry && !showAsk && !hasVisibleTeamMemoryNotices && !hasVisibleSignals && !hasVisibleWork ? (
                <SurfaceUnavailableSection
                  surface="approvals"
                  testId="inbox-unavailable"
                />
              ) : (
                <Skeleton ready={state !== "loading"} rows={4} className="p-4">
                  {state === "empty" ? (
                    <EmptyInvite
                      headline={emptyCopy.headline}
                      detail={emptyCopy.detail}
                      // 설명이 붙은 빈 상태는 왼쪽에서 읽고, 한 줄뿐인 것(「전체」 · 「처리할 일」)은 가운데에 옅게 선다.
                      quiet={emptyCopy.detail === undefined}
                      testId="inbox-empty"
                    />
                  ) : (
                    <>
                      {showConsent && <ConsentTask offline={offline} />}
                      {visibleMentionRenotify && (() => {
                        const { renotify, entry } = visibleMentionRenotify;
                        const member =
                          entry.actorMemberId === undefined
                            ? null
                            : (memberFor(context.directory, entry.actorMemberId) ?? null);
                        const sourceText = formatMessage("inbox.renotify.sourceMention", {
                          channel: entry.channelLabel,
                        });
                        const clock = formatRenotifyClockLabel(locale, renotify.requestedAtMs, Date.now());
                        // 다시 부른 사람이 곧 쓴 사람이다: 가린 글이면 때만 남는다.
                        const metaText = entry.hidden ? clock : formatMessage("inbox.renotify.metaLine", { name: entry.actor, time: clock });
                        return (
                          <section
                            aria-label={formatMessage("inbox.renotify.sectionTitle")}
                            data-testid="inbox-renotify-section"
                            className="border-b border-line pb-2 pt-2"
                          >
                            <div className="px-4 pb-1 text-meta font-semibold text-ink-muted">
                              {formatMessage("inbox.renotify.sectionTitle")}
                            </div>
                            <div className="mx-3 overflow-hidden rounded-xl border border-line bg-surface-raised">
                              <Link
                                to={renotifyAnchorPath(
                                  renotify.channelId,
                                  renotify.messageId,
                                  entry.seq
                                )}
                                data-mailbox-row=""
                                data-testid="inbox-renotify-row"
                                data-message-id={renotify.messageId.toLowerCase()}
                                aria-label={formatMessage("inbox.renotify.rowAriaLabel", {
                                  section: formatMessage("inbox.renotify.sectionTitle"),
                                  actor: entry.actor,
                                  source: sourceText,
                                  time: entry.timeLabel,
                                  preview: entry.preview,
                                  meta: metaText,
                                })}
                                onClick={() => {
                                  if (!offline) {
                                    void markRead(entry).catch(() => undefined);
                                  }
                                  watchForMessageId(renotify.messageId);
                                }}
                                className="flex w-full items-start gap-3 px-3 py-2 text-left row-wash focus-visible:focus-ring"
                              >
                                <span className="relative shrink-0 pt-px">
                                  <Avatar member={member} />
                                  <span
                                    aria-hidden="true"
                                    className="absolute -bottom-1 -right-1 flex size-4 items-center justify-center rounded-full bg-signal text-on-signal ring-2 ring-surface-raised"
                                  >
                                    <BellRing className="size-3" />
                                  </span>
                                </span>
                                <span className="flex min-w-0 flex-1 flex-col gap-px">
                                  <span className="flex items-baseline gap-1">
                                    <span className="shrink-0 text-body font-semibold text-ink">
                                      {entry.actor}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-meta text-ink-muted">
                                      {sourceText}
                                    </span>
                                    <span
                                      className="shrink-0 text-timestamp text-ink-muted"
                                      data-numeric
                                    >
                                      {entry.timeLabel}
                                    </span>
                                  </span>
                                  <span className="flex items-center gap-2">
                                    <span className="min-w-0 flex-1 line-clamp-2 text-body text-ink">
                                      {entry.preview}
                                    </span>
                                    <span
                                      data-testid="inbox-renotify-unread"
                                      aria-hidden="true"
                                      className="size-2 shrink-0 rounded-full bg-signal"
                                    />
                                  </span>
                                  <span className="flex items-center gap-1 pt-px text-meta text-ink-muted">
                                    <BellRing className="size-3 shrink-0" aria-hidden="true" />
                                    <span className="truncate">{metaText}</span>
                                  </span>
                                </span>
                              </Link>
                            </div>
                          </section>
                        );
                      })()}
                      {expiry && (
                        <Card className="mx-2 my-2 flex flex-col gap-3 p-card" data-testid="inbox-key-expiry">
                          <h2 className="flex items-center gap-2 break-keep wrap-anywhere text-body font-semibold">
                            <KeyRound aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                            {expiry}
                          </h2>
                          <Button className="self-end" onClick={() => navigate({ pathname: aiHubSection("teamKeys").path, hash: "#ai-team-keys-card-title" })}>
                            {formatMessage("aiHub.teamKeys.changeKey")}
                          </Button>
                        </Card>
                      )}
                      {showAsk && (
                        <AgentDefaultAsk ask={memoryAsk} directory={context.directory} offline={offline}
                          count={needsMeTodo(needs) + consentCount} />
                      )}
                      {hasVisibleWork && (
                        <WorkConfirmSection
                          rows={visibleConfirmations}
                          arrivals={workArrivals}
                          whole={filter === "task"}
                          directory={context.directory}
                          moves={confirmMoves}
                          onLeft={focusList}
                        />
                      )}
                      {hasVisibleTeamMemoryNotices && (
                        <TeamMemoryNoticesSection
                          notices={visibleTeamMemoryNotices}
                          directory={context.directory}
                          offline={offline}
                          offlineReasonId="inbox-offline-reason"
                          onOpenAllowlist={handleOpenTeamMemoryAllowlist}
                          onRevoke={handleRevokeTeamMemoryFromNotice}
                        />
                      )}
                      {hasVisibleSignals && (
                        <SignalInboxSection
                          items={visibleSignals}
                          onClaim={handleClaimSignal}
                          onOpenSignal={openSignalConversation}
                          onOpenAddress={handleOpenSignalAddress}
                          onResumeAutomation={handleResumeSignalAutomation}
                        />
                      )}
                      {hasAsks && (
                        <InboxAskStack key={seatScope} entries={asks} records={{ ...records, history: visibleRecords }} seats={seats}
                          active={active?.key} directory={context.directory} viewer={session.member.id}
                          offline={offline} select={select} close={() => setSelected(null)} onDecided={onDecided} />
                      )}
                      {(letters.length > 0 || arrivalRows.length > 0) && (
                        <MailboxList
                          entries={letters}
                          arrivals={arrivalRows}
                          selectedKey={active?.key ?? null}
                          onSelect={select}
                          onOpenArrival={(key) => {
                            const notice = arrivals.find((one) => one.id === key);
                            if (notice) void openArrival(notice);
                          }}
                          directory={context.directory}
                          channels={context.channels}
                          selfMemberId={session.member.id}
                        />
                      )}
                      {mailbox.capped && (
                        <p
                          className="px-4 py-3 text-meta text-ink-muted"
                          data-testid="inbox-capped"
                        >
                          {formatMessage("inbox.mailbox.capped")}
                        </p>
                      )}
                      {isServer && mailbox.hasMore && filter !== "task" && (
                        <div className="px-4 py-3">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={mailbox.fetchMore}
                            disabled={mailbox.isFetchingMore}
                            aria-busy={mailbox.isFetchingMore}
                            data-testid="inbox-load-more"
                          >
                            {formatMessage(mailbox.moreError ? "common.action.retry" : "inbox.action.loadMore")}
                          </Button>
                          {mailbox.moreError && (
                            <p
                              className="pt-2 text-meta text-ink-muted"
                              role="status"
                              data-testid="inbox-more-error"
                            >
                              {loadFailureSentence(
                                formatMessage,
                                CONNECTION_KEYS.loadInboxMoreTitle,
                                loadCauseOf(mailbox.failure)
                              )}
                            </p>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </Skeleton>
              )}
              {/* 에이전트가 한 일 전체는 활동에서 본다(#3337). 인박스는 나에게 필요한 것만 담으므로 「전체」를 다 본 끝에 글 한 줄로만 선다.
                  비었거나 못 불러왔을 때도 이 길은 남는다. */}
              {filter === "all" && state !== "loading" && (
                <p className="px-4 py-3">
                  <Link
                    to="/activity"
                    className="rounded-sm text-meta text-ink-muted underline underline-offset-2 press hover:text-ink focus-visible:focus-ring"
                    data-testid="inbox-activity-link"
                  >
                    {formatMessage("inbox.activity.allWork")}
                  </Link>
                </p>
              )}
            </div>
          )}
          {showDetail && active ? (
            <InboxDetail
              key={active.key}
              entry={active}
              seat={activeSeat}
              seatUnavailable={confirmations.isError}
              onSeatResult={result => {
                if (currentSeatScope.current !== seatScope) return false;
                if (result.tone === "neutral") rememberResult(active, result.text);
                setNote({ ...result, seatScope });
                return true;
              }}
              directory={context.directory}
              offline={offline}
              onBack={isMobile ? () => setSelected(null) : undefined}
              onToggleRead={(entry) => void toggleRead(entry)}
              onDecided={onDecided}
              readBusy={readBusy}
            />
          ) : !isMobile && state === "list" ? (
            <div
              className="flex min-w-0 flex-1 items-center justify-center px-6"
              data-testid="inbox-detail-empty"
            >
              <p className="max-w-sm break-keep text-center text-body text-ink-muted">
                {isServer
                  ? formatMessage("inbox.detailEmpty.server")
                  : formatMessage("inbox.detailEmpty.composed")}
              </p>
            </div>
          ) : null}
        </div>
      )}

      {/* 안전 영역은 바깥 칸이, 여백은 안쪽 칸이 진다. 한 칸에 함께 두면 폰 폭에서 안전 영역(0일 때도)이 아래 여백을 덮어 단추가 화면 끝에 붙었다. */}
      <footer className="safe-area-bottom border-t border-line">
        <div className="flex flex-wrap items-center gap-3 px-4 py-2">
        {isServer ? (
          confirmingAll ? (
            <>
              <span className="text-meta text-ink" role="status" data-testid="mark-all-text">
                {formatMessage("inbox.markAll.serverConfirm", { scope: scopeLabel })}
              </span>
              {/* 누른 버튼이 확인 줄로 바뀌므로 포커스를 확인 버튼으로 옮긴다. */}
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setConfirmingAll(false)}
              >
                {formatMessage("common.action.cancel")}
              </Button>
              <Button
                size="sm"
                onClick={markAllRead}
                autoFocus
                data-testid="mark-all-confirm"
              >
                {formatMessage("inbox.action.markRead")}
              </Button>
            </>
          ) : mailFilter === null || mailFilter === "task" ? null : (
            <Button
              size="sm"
              variant="ghost"
              disabled={!canMarkAllServer}
              onClick={() => setConfirmingAll(true)}
              data-testid="mark-all-read"
            >
              {formatMessage("inbox.markAll.all")}
            </Button>
          )
        ) : confirmingAll ? (
          <>
            <span className="text-meta text-ink">
              {formatMessage("inbox.markAll.mentionsConfirm", { count: mentionCount })}
            </span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setConfirmingAll(false)}
            >
              {formatMessage("common.action.cancel")}
            </Button>
            <Button size="sm" onClick={markAllRead} data-testid="mark-all-confirm">
              {formatMessage("inbox.action.markRead")}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={mentionCount === 0}
            onClick={() => setConfirmingAll(true)}
            data-testid="mark-all-read"
          >
            {formatMessage("inbox.markAll.mentions")}
          </Button>
        )}
        {/* Land on the 알림 규칙 panel, not the settings root: SettingsRoute reads
            ?section= (default 프로필), so a bare /settings dropped this link on the
            first panel instead of the rules it names (ADR-0124 증보 1). */}
        <Link
          to="/settings?section=notifications"
          className="rounded-sm text-meta text-ink-muted underline underline-offset-2 hover:text-ink focus-visible:focus-ring"
          data-testid="inbox-notification-rules"
        >
          {formatMessage("inbox.action.notificationRules")}
        </Link>
        </div>
      </footer>
    </div>
  );
}
