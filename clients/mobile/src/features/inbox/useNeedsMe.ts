import {useQueryClient} from '@tanstack/react-query';
import {expiryChainQuery, expiryLinkQuery, keyExpiryTitle} from '@momo/core/features/inbox/keyExpiry';
import {keyAttentionCard, keyAttentionQuery, keyInboxCard, type KeyAttentionCard} from '@momo/core/features/inbox/keyAttention';
import {decidableApprovalIds} from '@momo/core/features/approvals/canDecide';
import {unreadAgentArrivalIds} from '@momo/core/features/hostedAgents/inviteNotices';
import {needsMe, waitingNoticeIds, waitingSignalIds, type NeedsMe} from '@momo/core/features/inbox/needsMe';
import type {FeedItem} from '@momo/core/features/inbox/model';
import type {ServerWorkArrival, ServerWorkConfirmation} from '@momo/core/features/inbox/serverInbox';
import {workArrivalKey} from '@momo/core/features/inbox/workArrivals';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {composedUnreadCount} from '@momo/core/features/readState/model';
import type {ReadState} from '@momo/core/lib/api';
import {useMemo} from 'react';

import {useLocaleService} from '../../i18n/useLocaleService';
import {MINUTE_MS, useNow} from '../../lib/useNow';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {useAgentArrivals} from '../hostedAgents/useInviteNotices';
import {useOpenReports} from '../moderation/useOpenReports';
import {memberFor} from '@momo/core/features/workspace/directory';
import {useChannels, useDirectory, useReadStates} from '../workspace/queries';
import {useMentionCount, useNeedsAction} from './useInbox';
import {useWorkConfirmations} from './useWorkConfirmations';

// =============================================================================
// 「나에게 필요한 일」 수의 폰 쪽 입구 (#3342, 사이드바·알림 시안 §1.2).
//
// 정의와 중복 제거는 core `needsMe`(#3337)가 갖는다 — 웹 레일·인박스·독 배지가
// 읽는 바로 그 함수다. 여기는 폰의 원천을 그 입력으로 옮기는 일만 한다. 화면마다
// 자기 합을 갖는 순간 탭은 3, 인박스 필터는 4를 말하기 시작한다.
//
// 폰에는 로컬 터미널 칸이 없다(ADR-0190 D1: PTY는 데스크탑 프로세스). 그래서
// `waitingPaneIds` 는 언제나 비고, 합은 **결정할 수 있는 대기 승인 · 내가 확인할 업무 + 나에게 온 업무 + 안 읽은 멘션**
// 과 인박스의 「처리할 일」에 서는 신호 · 안 읽은 팀 기억 알림(#8126)이다. 관리자에게는 처리함에 열려 있는 신고도 든다(ADR-0241 D11). 승인은 인박스 「결정 대기」 행이 결정 컨트롤을 세우는 규칙과 같은 것만
// 센다(대기 중이고 승인 id가 있다) — 세었는데 열어 보니 누를 것이 없는 수는 거짓이다.
//
// 앱 아이콘 배지는 이 수가 **아니다**. 그쪽은 서버가 푸시에 싣는 안 읽음 합이고(ADR-
// 0109, `push/appBadge.ts`), 시안 §7도 그것을 그대로 둔다.
// =============================================================================

/**
 * 순수 변환: 폰의 원천 → core 입력. 훅 밖에 있어 렌더 없이 못박을 수 있다.
 *
 * 로컬 칸은 일부러 인자에 없다 — 폰에는 없는 것을 「0개」로 넘기는 형태조차
 * 만들지 않는다.
 */
export function needsMeFrom(sources: {
  approvalItems: readonly FeedItem[];
  seatIds?: readonly string[];
  /** 내 확인을 기다리는 업무(#8202). 인박스의 줄과 같은 읽기다. */
  confirmations?: readonly ServerWorkConfirmation[];
  /** 나에게 온 업무(#8202). 접혀서 안 보이는 줄도 센다. */
  arrivals?: readonly ServerWorkArrival[];
  unreadMentions: number;
  /** 아직 안 읽은 「초대를 받고 들어왔어요」(#8079 · #8126). 인박스의 줄과 같은 읽기다. */
  unreadArrivalIds?: readonly string[];
  /** 처리함에 열려 있는 신고. */
  openReports?: number;
  /** 인박스의 「처리할 일」에 서는 신호와 팀 기억 알림. 줄과 같은 판정으로 고른 id다(#8126). */
  signalIds?: readonly string[];
  noticeIds?: readonly string[];
  keyCard?: KeyAttentionCard | null;
}): NeedsMe {
  return needsMe({
    decidableApprovalIds: [...decidableApprovalIds(sources.approvalItems), ...(sources.seatIds ?? [])],
    workConfirmationIds: sources.confirmations?.map(row => row.stepId),
    waitingPaneIds: [],
    unreadMentions: sources.unreadMentions,
    workArrivalKeys: sources.arrivals?.map(workArrivalKey),
    unreadArrivalIds: sources.unreadArrivalIds,
    openReports: sources.openReports,
    signalIds: sources.signalIds,
    noticeIds: sources.noticeIds,
    keyCard: sources.keyCard,
  });
}

/**
 * 홈 탭의 점: 안 읽은 글이 어딘가에 있는가. 수가 아니라 있다/없다다 — 수는 인박스
 * 알약이 말하는 「내가 해야 할 일」이고, 홈 점은 「읽을 것이 있다」 한 가지만 말한다.
 *
 * 사이드바 줄과 **같은 수**(`composedUnreadCount`)로 센다. 서버 합(`unreadCount`)으로
 * 세면 데스크탑에서 「여기부터 안 읽음」을 건 방이 줄에는 안 읽음으로 보이는데 점은
 * 꺼져 있게 된다(ADR-0178 D3).
 */
export function hasUnread(readStates: readonly ReadState[]): boolean {
  return readStates.some(state => composedUnreadCount(state) > 0);
}

interface PhoneNeedsMe extends NeedsMe {
  /** 홈 탭의 안 읽음 점. */
  homeUnread: boolean;
  /** 처리함에 열려 있는 신고. 인박스의 「신고」 칩과 같은 읽기다. */
  reports: number;
}

/** 나에게 온 신호와 안 읽은 팀 기억 알림. 고르는 판정은 인박스의 줄과 같다. */
function useWaitingIds(hasChain: boolean) {
  const {member, workspaceId} = useSession();
  const {signals, notices} = useWorkConfirmations();
  const directoryQuery = useDirectory(workspaceId);
  const channelsQuery = useChannels(workspaceId);
  const viewer = memberFor(directoryQuery.directory, member.id);
  const role = viewer?.role;
  const kind = member.kind === 'human' ? viewer?.kind : member.kind;
  const rosterReady = !directoryQuery.isPending && !directoryQuery.isError;
  const channelsReady = !channelsQuery.isPending && !channelsQuery.isError;
  // 때가 차야 서는 신호(15분째 아무도 맡지 않음)는 줄처럼 분마다 다시 고른다. 키 만료 시각도 이 시계로만 갱신한다.
  const tick = useNow(signals.length > 0 || hasChain ? MINUTE_MS : 24 * 60 * MINUTE_MS);
  const signalIds = useMemo(
    () =>
      waitingSignalIds(signals, {
        viewerMemberId: member.id,
        viewerRole: role,
        viewerMemberKind: kind,
        rosterReady,
        rosterError: directoryQuery.error,
        accessibleChannels: channelsQuery.data,
        channelsReady,
        nowMs: Math.max(tick, Date.now()),
      }),
    [signals, member.id, role, kind, rosterReady, directoryQuery.error, channelsQuery.data, channelsReady, tick],
  );
  const noticeIds = useMemo(() => waitingNoticeIds(notices, {provided: isSurfaceProvided('teamMemory'), rosterReady, role}), [notices, rosterReady, role]);
  return {signalIds, noticeIds, tick};
}

export function usePhoneNeedsMe(): PhoneNeedsMe {
  const {workspaceId, member} = useSession();
  const locale = useLocaleService();
  const human = member.kind === 'human';
  const cache = useQueryClient();
  const link = useGuardedCachedQuery(expiryLinkQuery(cache, human));
  const chain = useGuardedCachedQuery(expiryChainQuery(cache, human && link.isSuccess));
  const {signalIds, noticeIds, tick} = useWaitingIds(chain.isSuccess);
  const expiry = useMemo(() => human && link.isSuccess && chain.isSuccess
    ? keyExpiryTitle(link.data, chain.data, Math.max(tick, Date.now()), locale)
    : null, [human, link.isSuccess, link.data, chain.isSuccess, chain.data, tick, locale]);
  const keys = useGuardedCachedQuery(keyAttentionQuery(cache, human && link.isSuccess));
  const keyCard = useMemo(
    () => keyInboxCard(human && keys.isSuccess && keys.data ? keyAttentionCard(locale.formatMessage, keys.data) : null, expiry),
    [human, keys.isSuccess, keys.data, expiry, locale],
  );
  // 승인 원장이 없는 서버에서는 요청 자체를 만들지 않는다: 404를 0으로 세는 것은
  // 「결정할 것이 없다」를 지어내는 일이다. 인박스 「결정 대기」 탭과 같은 쿼리 키라
  // 두 자리가 한 번만 묻는다.
  const needsAction = useNeedsAction(isSurfaceProvided('approvals'));
  const {rows: confirmations, seats, arrivals} = useWorkConfirmations();
  const agentArrivals = useAgentArrivals();
  const unreadMentions = useMentionCount();
  const readStates = useReadStates(workspaceId);
  const homeUnread = hasUnread(readStates.data ?? []);
  const {count: reports} = useOpenReports();
  return useMemo(
    () => ({
      ...needsMeFrom({
        approvalItems: needsAction.items,
        seatIds: seats?.map(row => `seat:${row.seatRequestId}`),
        confirmations,
        arrivals,
        unreadMentions,
        unreadArrivalIds: unreadAgentArrivalIds(agentArrivals),
        openReports: reports,
        signalIds,
        noticeIds,
        keyCard,
      }),
      homeUnread,
      reports,
    }),
    [needsAction.items, confirmations, seats, arrivals, agentArrivals, unreadMentions, homeUnread, reports, signalIds, noticeIds, keyCard],
  );
}
