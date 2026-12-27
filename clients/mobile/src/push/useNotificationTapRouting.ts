import {deskKey} from '@momo/core/features/moderation/deskList';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {channelLabel} from '@momo/core/features/workspace/directory';
import {fetchWorkSessions} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo} from 'react-native';

import {useInvalidateApprovals} from '../features/inbox/useInbox';
import {teamBoardKey} from '../features/work/teamBoard/useTeamBoard';
import {workSessionEventsKey} from '../features/work/queries';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useChannels, useDirectory} from '../features/workspace/queries';
import type {NavAction, OpenConversation, Tab} from '../nav/state';
import {useSession} from '../session/useSession';
import {usePushArrival} from './PushProvider';
import {
  NOTIFICATION_TAP_KEYS,
  notificationLandingCopy,
  openableChannel,
  unavailableKey,
  isWorkPermissionTap,
  opensWorkSession,
  workSessionForTap,
  type NotificationTarget,
} from './tapArrival';

// =============================================================================
// 본문 탭 하나를 셸의 항법 하나로 (#2569).
//
// `PushProvider` 가 탭을 받고(세 길 중 어느 것으로 왔든), 이 훅이 그것을 **열 수
// 있는 대화**로 바꾼다. 셸에 두는 이유는 하나다: 제목을 지으려면 채널 목록과
// 명부가 있어야 하고(`channelLabel` — DM 의 제목은 상대의 이름이다), 그 둘은
// 셸 안에서만 살아 있다.
//
// ## 탭은 답이 나올 때까지 들고 있는다 (#2584 리뷰 M-1)
//
// 첫 판은 탭을 받자마자 「맡았다」고 적고 비동기로 판정했다. 그래서 목록 조회가
// 실패하면 그 자리에서 「불러오지 못해 열지 못했습니다」라는 상자를 세웠고, 목록은
// 목록대로 자기 오류 상자(「채널을 불러오지 못했습니다」·다시 시도)를 세웠다 — 한
// 사실에 상자 둘, 명사 둘. 더 나쁜 것은 「다시 시도」가 성공해도 탭은 이미 소진돼
// 착지가 다시 오지 않았다는 것이다.
//
// 이제 탭은 **답이 나올 때까지** 대기한다. #1209 의 `awaitingJump` 와 같은 모양이다:
//
//   목록에 그 방이 있다            → 착지한다.
//   목록 조회가 실패했다            → 아무 상자도 더 세우지 않는다. 실패는 목록의
//                                    `ErrorState` 가 말하고, 그 「다시 시도」가
//                                    성공하는 순간 이 탭이 착지한다.
//   목록이 탭 **뒤에** 읽혔는데 없다 → 「없어졌거나 볼 권한이 없습니다」.
//   목록이 탭보다 **앞에** 읽혔다    → 캐시다. 방금 생긴 DM 일 수 있으므로 한 번 더
//                                    묻고, 그 답이 위의 셋 중 하나가 된다.
//
// 「뒤에 읽혔다」는 react-query 의 `dataUpdatedAt` 과 탭이 닿은 시각으로 잰다. 그래서
// 「한 번 더 묻는다」는 규칙이 따로 들고 있는 상태 없이 성립한다.
//
// ## 대기 탭을 버리는 때
//
//   - 새 탭이 온다 — 새 탭이 대체한다.
//   - 사람이 **다른 대화를 연다**, 또는 탭을 옮긴다 — 사람이 이미 다른 곳을 골랐다.
//     그 뒤에 목록이 돌아왔다고 끌어가면, 사람이 방금 한 선택을 알림이 덮는다.
//
// 반대로 사람이 목록에서 기다리기만 하면 탭은 남는다. 진짜 오프라인에서는 쿼리가
// 멈춰 있고(`isPending`), 연결이 돌아와 첫 답이 오면 그때 착지한다.
//
// ## 못 가면 대화 목록에서 말한다
//
// 대화를 열 수 없을 때 사람을 두는 자리는 그 대화가 **있었어야 할 곳**, 대화
// 목록이다. 문장은 목록 머리에 인라인으로 서고(토스트가 아니다 — 디자인 시스템
// §4), 사람이 방금 한 행동의 영수증이므로 닫을 수 있다(`NoticeBlock.onDismiss`).
// =============================================================================

interface NotificationTapRouting {
  /** 탭이 갈 수 없었던 이유, 한 문장. 없으면 null. */
  notice: string | null;
  dismissNotice: () => void;
}

/** 셸이 지금 서 있는 자리. 대기 탭이 「사람이 다른 곳을 골랐다」를 알아보는 데 쓴다. */
interface NotificationTapNav {
  tab: Tab;
  conversation: OpenConversation | null;
}

interface PendingTap {
  token: number;
  target: NotificationTarget;
  /** 탭이 셸에 닿은 시각. 이 뒤에 읽힌 목록만 「없다」를 말할 자격이 있다. */
  arrivedAtMs: number;
  /** 탭이 닿았을 때의 자리. 사람이 여기서 다른 곳으로 옮기면 대기를 접는다. */
  nav: NotificationTapNav;
  /** 목록 실패를 이 탭에 대해 이미 알렸는가. 한 탭에 한 번만 말한다. */
  failureSaid: boolean;
  /**
   * 「작업 끝남」 탭의 세션 조회 상태. 효과가 다시 돌아도 두 번 묻지 않는다.
   * `missed` 는 물었는데 맞는 세션이 없었다 — 그때 이 탭은 평범한 알림처럼 대화로 간다.
   */
  session: 'unasked' | 'asking' | 'missed';
}

export function useNotificationTapRouting(
  dispatch: (action: NavAction) => void,
  nav: NotificationTapNav,
): NotificationTapRouting {
  const {member, workspaceId} = useSession();
  const pushArrival = usePushArrival();
  const channels = useChannels(workspaceId);
  const roster = useDirectory(workspaceId);
  const invalidateApprovals = useInvalidateApprovals();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  // 낭독은 목록 자리 상자의 제목과 같은 사전 문장이다(#5285). 효과의 의존에 넣지 않으려고 ref 로 읽는다(언어가 바뀌어도 효과를 다시 돌리지 않는다).
  const formatMessage = useFormatMessage();
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  // 세션 조회가 끝났음을 효과에 알리는 박동. 값은 읽지 않고, 바뀐다는 사실이 전부다.
  const [resolveTick, setResolveTick] = useState(0);

  // 판정이 끝나는 순간의 명부로 제목을 짓는다. 탭이 닿을 때의 것을 붙들면, 기다리는
  // 사이에 도착한 명부가 헤더에 반영되지 않는다.
  const directoryRef = useRef(roster.directory);
  directoryRef.current = roster.directory;

  /** 마지막으로 **받은** 탭의 토큰. 같은 탭을 두 번 받지 않는다. */
  const seenTokenRef = useRef<number | null>(null);
  /** 답을 기다리는 탭. 하나뿐이다 — 새 탭이 오면 대체된다. */
  const pendingRef = useRef<PendingTap | null>(null);

  // 알림은 **새 입구**다 (#4667). 항법 층(설정·대화·에이전트…)은 `navReducer` 가 걷지만 시트·뷰어·메뉴는 그것을 연
  // 컴포넌트의 지역 상태라 리듀서가 모른다 — 입구는 이동하기 **직전에** 방송 하나로 그 표면을 모두 닫게 한다
  // (`dismissTemporarySurfaces`). 이 훅의 항법은 전부 여기를 지난다: 착지(대화·세션)만이 아니라 못 가는 때도 그렇다 —
  // 「없어졌거나 볼 권한이 없습니다」는 대화 목록에 서는데, 시트가 덮고 있으면 말하지 못한다. 시험이 이 파일에서
  // `dispatch(` 가 이 한 곳뿐임을 센다.
  const enter = useCallback(
    (action: NavAction) => {
      dismissTemporarySurfaces();
      dispatch(action);
    },
    [dispatch],
  );

  const fail = useCallback(
    (sentence: string) => {
      setNotice(sentence);
      enter({type: 'selectTab', tab: 'home'});
      // 이 문장은 사람이 누른 곳과 다른 화면에 선다. 화면을 보지 않는 사람에게는
      // 알림을 눌렀는데 아무 일도 없었던 것과 같으므로 소리로도 말한다.
      AccessibilityInfo.announceForAccessibility(sentence);
    },
    [enter],
  );

  const firstReadIn = !channels.isPending && !roster.isPending;
  const channelList = channels.data;
  const listFailed = channels.isError;
  const listFetching = channels.isFetching;
  const listReadAtMs = channels.dataUpdatedAt;
  const refetchChannels = channels.refetch;
  const navTab = nav.tab;
  const navConversation = nav.conversation;

  useEffect(() => {
    // ---- 받기 -------------------------------------------------------------
    if (pushArrival !== null && seenTokenRef.current !== pushArrival.token) {
      seenTokenRef.current = pushArrival.token;
      const {token, arrival} = pushArrival;
      if (arrival.kind === 'unavailable') {
        pendingRef.current = null;
        fail(formatMessageRef.current(unavailableKey(arrival.reason)));
        return;
      }
      // 앞선 탭의 영수증은 이 탭에 대한 말이 아니다.
      setNotice(null);
      // 「작업 끝남」 탭은 팀 보드의 단계가 바뀌었다는 뜻이다. 단계에는 realtime이 없으므로
      // (ADR-0162 증보 3 D11) 탭이 보드를 다시 읽게 한다. 화면은 대화/세션으로 가도 같다.
      if (
        arrival.target.reason === 'work_run_done' ||
        arrival.target.reason === 'work_session_idle'
      ) {
        void queryClient.invalidateQueries({
          queryKey: teamBoardKey(workspaceId),
        });
      }
      // ADR-0206 D15 (#4341): 시험 알림은 대화가 없는 알림이다 — 봉투의 채널·메시지·스레드가 모두
      // nil-UUID 센티널이라 열 곳이 없다. 앱은 이미 열려 있고 사람은 있던 곳에 그대로 남는다. 그 자리에
      // 「대화가 없어졌거나 볼 권한이 없습니다」를 띄우면 방금 누른 시험이 고장난 것처럼 보인다.
      // 목적지를 알림 설정 화면으로 옮기는 것은 상태·시험 화면(#4342)의 일이다.
      if (arrival.target.reason === 'test_notification') {
        pendingRef.current = null;
        return;
      }
      // ADR-0241 D7: 「확인할 신고가 있어요」에도 대화가 없고, 어느 신고인지도 말하지 않는다. 처리함을 열고 그 목록을 다시 읽게 한다.
      if (arrival.target.reason === 'moderation_report') {
        pendingRef.current = null;
        void queryClient.invalidateQueries({queryKey: deskKey(workspaceId, member.id)});
        enter({type: 'openReportsFromNotification'});
        return;
      }
      pendingRef.current = {
        token,
        target: arrival.target,
        arrivedAtMs: Date.now(),
        nav: {tab: navTab, conversation: navConversation},
        failureSaid: false,
        session: 'unasked',
      };
    }

    const pending = pendingRef.current;
    if (pending === null) return;

    // ---- 사람이 다른 곳을 골랐다 --------------------------------------------
    const movedTab = navTab !== pending.nav.tab;
    const openedAnother =
      navConversation !== null && navConversation !== pending.nav.conversation;
    if (movedTab || openedAnother) {
      pendingRef.current = null;
      return;
    }

    // 첫 답이 아직이다(또는 오프라인이라 쿼리가 멈춰 있다). 오면 다시 돈다.
    if (!firstReadIn) return;

    const {target} = pending;
    const channel = openableChannel(channelList, target.channelId);
    if (channel !== null) {
      // 「작업 끝남」은 대화가 아니라 **그 세션**으로 간다 (#3342). 세션 원장을 한 번
      // 읽어 이 알림의 루트와 맞는 것을 찾고, 없으면 아래의 대화 착지로 떨어진다.
      // 읽는 동안 탭은 대기로 남는다 — 사람이 다른 곳을 고르면 위에서 접힌다.
      //
      // 「작업 콘솔을 싣는가」(`workConsoleAvailable`)는 묻지 않는다. 그 판정은
      // 호스트 목록을 읽은 **뒤에야** 서는데, 콜드 런치의 탭은 그보다 먼저 온다 — 묻는
      // 순간 이 길이 닫혀 있는 것이 정상이 된다. 세션 원장이 이 서버에 없으면 읽기가
      // 실패하고, 실패는 아래에서 대화로 떨어진다.
      //
      // 맥 세션의 권한 요청(#5593)도 같은 길이다: 대화의 그 줄이 아니라 **그 세션 화면의 승인 카드**로 간다
      // (`isWorkPermissionTap` 머리말). 착지(`permission`)는 요청 이벤트 id 를 들고 가고, 그 세션의 진행 읽기는
      // 낡게 한다 — 그 캐시가 이 요청보다 먼저 읽혔으면 화면이 카드 없이 서기 때문이다(승인 원장을 다시 읽게 하는
      // 아래 `invalidateApprovals` 와 같은 이유).
      if (opensWorkSession(target) && pending.session !== 'missed') {
        if (pending.session === 'asking') return;
        pending.session = 'asking';
        void fetchWorkSessions(workspaceId)
          .then(sessions => workSessionForTap(target, sessions, member.id))
          .catch(() => null)
          .then(session => {
            // 그 사이 사람이 옮겼거나 새 탭이 왔다면 이 답은 낡았다.
            if (pendingRef.current !== pending) return;
            if (session !== null) {
              pendingRef.current = null;
              setNotice(null);
              const requestEventId = target.approvalId;
              const permission =
                isWorkPermissionTap(target) && requestEventId !== null
                  ? {requestEventId, token: pending.token}
                  : undefined;
              if (permission !== undefined) {
                void queryClient.invalidateQueries({
                  queryKey: workSessionEventsKey(
                    workspaceId,
                    session.channelId,
                    session.rootMessageId ?? '',
                  ),
                });
              }
              enter({
                type: 'openWorkSessionFromNotification',
                workSession:
                  permission === undefined
                    ? {sessionId: session.id}
                    : {sessionId: session.id, permission},
              });
              return;
            }
            // 세션을 못 찾았다: 평범한 알림처럼 대화로 연다. 효과를 다시 돌려 그
            // 길을 타게 한다.
            pending.session = 'missed';
            setResolveTick(tick => tick + 1);
          });
        return;
      }
      pendingRef.current = null;
      // 승인 카드의 컨트롤은 대기 원장에서 온다(`usePendingApprovals`). 그 캐시는
      // 이 알림보다 먼저 읽혔을 수 있고, 그러면 방금 도착한 승인이 카드에서 「인박스나
      // 데스크톱에서」라고 말한다 — 결정하라고 부른 알림이 결정할 수 없는 카드로
      // 데려가는 셈이다.
      if (target.approvalId !== null) invalidateApprovals();
      setNotice(null);
      enter({
        type: 'openFromNotification',
        conversation: {
          channelId: channel.id,
          title: channelLabel(formatMessageRef.current, channel, directoryRef.current, member.id),
          notification: {
            messageId: target.messageId,
            threadRootId: target.threadRootId,
            token: pending.token,
            noticeCopy: notificationLandingCopy(formatMessageRef.current),
          },
        },
      });
      return;
    }

    if (listFailed) {
      // 한 사실은 한 상자다. 실패는 목록의 `ErrorState` 가 말하고 그 「다시
      // 시도」가 이 탭을 착지시킨다 — 여기서는 그 상자가 **보이고 들리게** 할 뿐이다.
      // 탭은 들고 있는다.
      if (!pending.failureSaid) {
        pending.failureSaid = true;
        enter({type: 'selectTab', tab: 'home'});
        // 방금의 자리 옮김은 사람의 선택이 아니다. 그것을 기준점으로 삼는다.
        pending.nav = {tab: 'home', conversation: null};
        AccessibilityInfo.announceForAccessibility(
          formatMessageRef.current(CONNECTION_KEYS.loadChannelListTitle),
        );
      }
      return;
    }

    // 묻는 중이다. 그 답이 판정한다.
    if (listFetching) return;

    if (listReadAtMs >= pending.arrivedAtMs) {
      // 탭 뒤에 읽힌 목록에 그 방이 없다. 서버의 목록은 멤버십으로 걸러져 오므로
      // (`openableChannel` 머리말) 사라졌거나 이 사람이 거기서 나왔다는 뜻이다.
      pendingRef.current = null;
      fail(formatMessageRef.current(NOTIFICATION_TAP_KEYS.channelGone));
      return;
    }

    // 목록은 탭보다 앞의 캐시다. 방금 생긴 DM 일 수 있으니 한 번 더 묻는다 — 그
    // 답이 오면(`dataUpdatedAt` 이 오르거나 실패하거나) 이 효과가 다시 돈다.
    void refetchChannels();
  }, [
    pushArrival,
    navTab,
    navConversation,
    firstReadIn,
    channelList,
    listFailed,
    listFetching,
    listReadAtMs,
    refetchChannels,
    fail,
    invalidateApprovals,
    queryClient,
    enter,
    member.id,
    workspaceId,
    resolveTick,
  ]);

  const dismissNotice = useCallback(() => setNotice(null), []);
  return {notice, dismissNotice};
}
