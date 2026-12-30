import {
  callDmAgent,
  dmAgentCallErrorKey,
  dmAgentPicks,
  dmAgentsWaiting,
  dmAnswerSwitch,
  dmSpeakerErrorKey,
  dmSpeakerErrorNeedsRefresh,
  fetchDmAgentSeats,
  setDmAnswerSwitch,
  setDmSpeaker,
  type DmAgentPick,
  type DmSpeaker,
} from '@momo/core/features/agents/dmAgents';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {idKey, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Channel, type Message, type RosterMember} from '@momo/core/lib/api';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {seedDmAgentMention} from './dmAgentAdd';

// =============================================================================
// 대화에 함께 있는 에이전트의 두 손 (#8126, ADR-0217 증보 3): 부르기와 「태그 없이도 답하기」. 무엇이 서는지는 코어(`dmAgents.ts`)가 정하고, 여기는 이 화면이
// 방금 한 일을 든다. 머리의 판(`DmAgentsPanel`)과 대화 정보의 「에이전트 추가」가 같은 것을 읽어, 한쪽에서 부른 것이 다른 쪽에서도 「승인 기다리는 중」이다.
//
// 대화 화면은 방을 옮겨도 다시 서지 않는다. 앞 방에서 부른 것 · 앞 방의 스위치가 이 방에 비치지 않게 모두 방의 id와 함께 든다.
// =============================================================================

/** `written`: 글 없이 부르는 길이 없는 서버라 입력칸에 `@이름`을 넣었다. 부르는 쪽은 걷히고 입력칸에 초점을 준다. */
export type DmCallOutcome = 'waiting' | 'joined' | 'written' | 'failed';

export interface DmAgentCalls {
  picks: readonly DmAgentPick[];
  /** 지금 부르고 있는 에이전트. */
  pendingId: string | null;
  error: string | null;
  clearError: () => void;
  call: (agent: RosterMember) => Promise<DmCallOutcome>;
}

const NONE: ReadonlyMap<string, string> = new Map();

export function useDmAgentCalls({workspaceId, channel, directory, selfMemberId, messages, onJoined}: {
  workspaceId: string;
  channel: Channel | null;
  directory: Directory;
  selfMemberId: string;
  /** 읽어 둔 글. 허락을 기다리는 부름을 여기서 읽는다. */
  messages: readonly Message[];
  /** 바로 들어왔다. 대화와 명부를 다시 읽는다. */
  onJoined: () => Promise<unknown>;
}): DmAgentCalls {
  const formatMessage = useFormatMessage();
  const roomId = channel === null ? null : idKey(channel.id);
  const here = useRef(roomId);
  here.current = roomId;
  const [sent, setSent] = useState<{roomId: string | null; calls: ReadonlyMap<string, string>}>({roomId, calls: NONE});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setPendingId(null);
    setError(null);
  }, [roomId]);
  const mine = sent.roomId === roomId ? sent.calls : NONE;
  const onlyMeLabel = formatMessage('hostedAgents.invite.scopePersonal');
  const picks = useMemo(
    () => dmAgentPicks(channel, directory, selfMemberId, dmAgentsWaiting(messages, Date.now(), mine), onlyMeLabel),
    [channel, directory, selfMemberId, messages, mine, onlyMeLabel],
  );

  const call = async (agent: RosterMember): Promise<DmCallOutcome> => {
    if (channel === null || roomId === null || pendingId !== null) return 'failed';
    const at = roomId;
    setPendingId(agent.id);
    setError(null);
    try {
      const {status, admissionId} = await callDmAgent(workspaceId, channel.id, agent.id);
      if (here.current !== at) return 'failed';
      if (status === 'absent') {
        if (seedDmAgentMention(channel.id, agent)) return 'written';
        // 쓰던 글이 있다. 덮지 않는다.
        setError(formatMessage('mobile.profile.addAgentBlocked'));
        return 'failed';
      }
      if (status === 'waiting' && admissionId !== null) {
        setSent(known => ({roomId: at, calls: new Map(known.roomId === at ? known.calls : NONE).set(admissionId, agent.id)}));
      }
      if (status === 'joined') await onJoined();
      return status;
    } catch (failure) {
      if (here.current === at) setError(formatMessage(dmAgentCallErrorKey(failure)));
      return 'failed';
    } finally {
      if (here.current === at) setPendingId(null);
    }
  };
  return {picks, pendingId, error, clearError: () => setError(null), call};
}

export interface DmAnswerHand {
  /** 켜졌는가. 바꿀 수 없는 대화와 이 길이 없는 서버에서는 `null` 이고 스위치를 세우지 않는다. */
  on: boolean | null;
  busy: boolean;
  /** 모두에게 함께 적용한다. 하나라도 실패하면 거짓이고, 어느 쪽이든 서버의 지금 값을 다시 읽는다. */
  set: (next: boolean) => Promise<boolean>;
  /** 부르지 않아도 답할 자리. 있으면 스위치 대신 고르는 자리를 세운다. */
  speaker: DmSpeaker | null;
  speakerBusy: boolean;
  /** 실패하면 문장 열쇠를 돌려주고, 성공하면 `null`이다. */
  setSpeaker: (agentMemberId: string | null) => Promise<PlainMessageKey | null>;
  /** 판을 열 때 한 번 다시 읽는다. 읽는 동안은 보이던 값 그대로다. */
  refresh: () => void;
}

const sameSpeaker = (a: string | null, b: string | null): boolean =>
  a === null || b === null ? a === b : uuidEq(a, b);

export function useDmAnswerSwitch({workspaceId, channelId, enabled, revision}: {
  workspaceId: string;
  channelId: string;
  /** 함께 있는 에이전트가 있는 대화에서만 읽는다. */
  enabled: boolean;
  /** 들어옴 · 나감 · 답하는 방식이 바뀐 줄들. 바뀌면 다시 읽는다. */
  revision: string;
}): DmAnswerHand {
  const queryClient = useQueryClient();
  const [wanted, setWanted] = useState<{channelId: string; on: boolean} | null>(null);
  const [wantedSpeaker, setWantedSpeaker] = useState<{channelId: string; id: string | null} | null>(null);
  const speakerLock = useRef<string | null>(null);
  const openFetch = useRef<{channelId: string; promise: Promise<unknown>} | null>(null);
  const here = useRef(channelId);
  here.current = channelId;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 판을 열기 전에 읽어 둔다: 연 뒤에 줄이 끼어들어 판이 움직이지 않게. 아픈 서버면 스위치만 서지 않는다.
  const {data, refetch} = useGuardedCachedQuery({
    queryKey: ['dm-agent-seats', workspaceId, channelId],
    queryFn: () => fetchDmAgentSeats(workspaceId, channelId),
    enabled,
    retry: false,
    keepPrevious: true,
  });
  // 명단이나 방식이 바뀌면 다시 읽는다. 그동안에는 보이던 값 그대로다. 처음과 다른 방은 위의 열쇠가 읽는다.
  const read = useRef({channelId, enabled, revision});
  useEffect(() => {
    const before = read.current;
    read.current = {channelId, enabled, revision};
    if (enabled && before.enabled && before.channelId === channelId && before.revision !== revision) void refetch();
  }, [channelId, enabled, revision, refetch]);
  const refresh = useCallback(() => {
    if (!enabled) return;
    const promise = refetch();
    const entry = {channelId, promise};
    openFetch.current = entry;
    void promise.finally(() => {
      if (openFetch.current === entry) openFetch.current = null;
    });
  }, [enabled, refetch, channelId]);
  const mine = wanted !== null && wanted.channelId === channelId ? wanted.on : null;
  const baseSpeaker = enabled ? (data?.speaker ?? null) : null;
  const mineSpeaker = wantedSpeaker !== null && wantedSpeaker.channelId === channelId ? wantedSpeaker : null;
  const speaker: DmSpeaker | null =
    baseSpeaker === null
      ? null
      : mineSpeaker !== null
        ? {...baseSpeaker, agentMemberId: mineSpeaker.id}
        : baseSpeaker;
  const set = async (next: boolean): Promise<boolean> => {
    if (mine !== null) return true;
    setWanted({channelId, on: next});
    let done = true;
    try {
      await setDmAnswerSwitch(workspaceId, channelId, data?.agents ?? [], next);
    } catch {
      done = false;
    }
    await refetch();
    setWanted(null);
    return done;
  };
  const setSpeaker = async (nextId: string | null): Promise<PlainMessageKey | null> => {
    if (baseSpeaker === null) return null;
    const currentId = mineSpeaker !== null ? mineSpeaker.id : baseSpeaker.agentMemberId;
    if (speakerLock.current === channelId || sameSpeaker(currentId, nextId)) return null;
    const at = channelId;
    speakerLock.current = at;
    setWantedSpeaker({channelId: at, id: nextId});
    try {
      const updated = await setDmSpeaker(workspaceId, at, nextId);
      const pending = openFetch.current;
      if (pending !== null && pending.channelId === at) {
        await pending.promise.catch(() => undefined);
      }
      queryClient.setQueryData(['dm-agent-seats', workspaceId, at], updated);
      return null;
    } catch (failure) {
      if (dmSpeakerErrorNeedsRefresh(failure) && here.current === at) await refetch();
      return dmSpeakerErrorKey(failure);
    } finally {
      if (speakerLock.current === at) speakerLock.current = null;
      if (mounted.current) {
        setWantedSpeaker(current => (current !== null && current.channelId === at ? null : current));
      }
    }
  };
  return {
    on: enabled && baseSpeaker === null ? mine ?? dmAnswerSwitch(data) : null,
    busy: mine !== null,
    set,
    speaker,
    speakerBusy: mineSpeaker !== null,
    setSpeaker,
    refresh,
  };
}
