import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {channelLabel} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo} from 'react-native';

import {useChannels, useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import type {NavAction} from '../nav/state';
import {openableChannel} from '../push/tapArrival';
import {useAccounts} from '../session/accounts';
import {useSession} from '../session/useSession';
import {takeOpenArrival, useOpenArrival} from './openLink';

// =============================================================================
// 웹에서 누른 「앱에서 열기」를 대화 하나로 (#8092).
//
//   지금 워크스페이스의 것        → 그 대화를 연다. 들고 있는 목록에 없으면 한 번 더 묻고, 그래도 없으면 없다고 말한다.
//   이 폰에 든 다른 워크스페이스   → 그 계정으로 바꾼다. 링크는 그대로 두어 새로 선 셸이 마저 연다.
//   이 폰에 없는 워크스페이스      → 아직 로그인하지 않았다고 말한다. 지금 워크스페이스에서 그 id를 찾지 않는다.
//
// 알림 탭처럼 새 입구라서 떠 있던 시트를 걷고 홈 위에 대화 하나로 선다. 못 가는 말도 알림 탭과 같은 자리(대화 목록 머리)에 선다.
// =============================================================================

interface OpenLinkRouting {
  notice: string | null;
  dismissNotice: () => void;
}

export function useOpenLinkRouting(dispatch: (action: NavAction) => void): OpenLinkRouting {
  const arrival = useOpenArrival();
  const {member, workspaceId} = useSession();
  const {accounts, switchTo} = useAccounts();
  const {data: channels, isPending, isError, isFetching, isPaused, dataUpdatedAt, refetch} = useChannels(workspaceId);
  const {directory, isPending: rosterPending} = useDirectory(workspaceId);
  const formatMessage = useFormatMessage();
  const [notice, setNotice] = useState<string | null>(null);
  const now = useRef({directory, formatMessage});
  now.current = {directory, formatMessage};
  const handled = useRef<number | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const enter = useCallback(
    (action: NavAction) => {
      dismissTemporarySurfaces();
      dispatch(action);
    },
    [dispatch],
  );
  const say = useCallback(
    (key: PlainMessageKey) => {
      const sentence = now.current.formatMessage(key);
      setNotice(sentence);
      enter({type: 'selectTab', tab: 'home'});
      AccessibilityInfo.announceForAccessibility(sentence);
    },
    [enter],
  );

  useEffect(() => {
    if (arrival === null || handled.current === arrival.token) return;
    const {token, link} = arrival;
    if (!uuidEq(link.workspaceId, workspaceId)) {
      handled.current = token;
      const there = accounts.find(account => !account.needsLogin && uuidEq(account.workspaceId, link.workspaceId));
      const moving = there === undefined ? Promise.resolve(false) : switchTo(there.key).then(({ok}) => ok, () => false);
      void moving.then(moved => {
        if (moved) return;
        takeOpenArrival(token);
        if (alive.current && handled.current === token) say('getApp.openIn.elsewhere');
      });
      return;
    }
    const {channelId} = link;
    if (channelId === null) {
      takeOpenArrival(token);
      return;
    }
    // 제목은 명단에서 온다(1:1 의 제목은 상대의 이름이다). 첫 답이 오면 다시 돈다.
    if ((isPending && !isPaused) || rosterPending) return;
    const settle = () => {
      handled.current = token;
      takeOpenArrival(token);
      setNotice(null);
    };
    const channel = openableChannel(channels, channelId);
    if (channel !== null) {
      settle();
      enter({
        type: 'openFromNotification',
        conversation: {
          channelId: channel.id,
          title: channelLabel(now.current.formatMessage, channel, now.current.directory, member.id),
        },
      });
      return;
    }
    // 못 읽은 것은 목록 자리의 상자가 말한다.
    if (isError || isPaused) {
      settle();
      enter({type: 'selectTab', tab: 'home'});
      return;
    }
    if (isFetching) return;
    if (dataUpdatedAt >= arrival.at) {
      settle();
      say('getApp.openIn.gone');
      return;
    }
    // 링크보다 먼저 읽은 목록이다. 방금 생긴 대화일 수 있으니 한 번 더 묻고, 그 답이 오면 이 효과가 다시 돈다.
    void refetch();
  }, [accounts, arrival, channels, dataUpdatedAt, enter, isError, isFetching, isPaused, isPending, member.id, refetch, rosterPending, say, switchTo, workspaceId]);

  const dismissNotice = useCallback(() => setNotice(null), []);
  return {notice, dismissNotice};
}
