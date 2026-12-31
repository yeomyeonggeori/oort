import {failureMessageText} from '@momo/core/features/auth/failureMessage';
import {callPersonalAgent} from '@momo/core/features/auth/personalAgentCall';
import {SignerRefusal} from '@momo/core/features/auth/signedControl';
import type {Directory} from '@momo/core/features/workspace/directory';
import {isCurrentSession, sessionStamp} from '@momo/core/lib/sessionStamp';
import {
  fetchWorkHosts,
  fetchWorkSessions,
  uuidEq,
  type Channel,
  type Message,
  type RosterMember,
} from '@momo/core/lib/api';
import {useCallback, useEffect, useRef, useState} from 'react';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useWorkSessions} from '../agents/queries';
import {lazyPhoneSigner} from '../work/ask/phoneSpawnPort';
import {findSpawnedSession} from '../work/ask/model';
import {spawnPort} from '../work/ask/spawnPort';
import {consentLine} from '../aiConsent/consentLine';
import {sendLineSend} from './sendLine';
import {
  personalAgentCallTarget,
  runPersonalAgentCall,
  type CallDeps,
} from './personalAgentCallModel';
import type {TimelineSendFlags} from './useTimeline';

// =============================================================================
// 컴포저가 개인 에이전트를 부르는 한 길 (#3638, ADR-0198 증보 1 D7).
//
// `tryCall(body)`가 `true`이면 이 훅이 보내기를 맡았다(호출하는 쪽은 `timeline.send`를
// 부르지 않는다 — 코어 `callPersonalAgent`가 메시지를 직접 보내므로 두 번 보내지 않게).
// `false`이면 평범한 메시지다.
//
// 입력칸의 ✕로 미리보기를 끈 글(`flags.suppressUnfurl`, #5037)은 **메시지가 나가는 세 길 모두**에 같은 표시를
// 싣는다: 호출 길(코어 `callPersonalAgent`의 전송), 호출하지 못해 평범하게 보내는 폴백(`sendPlain`), 그리고
// 그 사이 방을 옮겨 간 뒤의 직접 전송. 한 길이라도 빠지면 사람이 끈 카드가 그 길로 나간 메시지에서만 되살아난다.
//
// 맡았을 때의 사람 말은 한 줄이고 컴포저 위에 선다(`notice`). 실패는 코어의
// `callFailureLine` 문장 그대로다. 호출이 맥에 닿으면 만들어질 세션을 기다렸다가 N3 대화로
// 간다. 못 찾으면 작업 목록으로 간다(엉뚱한 세션을 열어 주지 않는다).
// =============================================================================

const CALL_WAIT_POLL_MS = 2_000;
const CALL_WAIT_TIMEOUT_MS = 20_000;
const CALL_RECEIVED_KEY = 'chat.personalAgent.received' as const;

export interface CallNotice {
  text: string;
  /** `error`는 빨간 글씨. Face ID를 스스로 접은 것·맥이 꺼진 것 같은 안내는 `info`. */
  tone: 'info' | 'error';
}

interface WaitCue {
  before: ReadonlySet<string>;
  hostId: string;
  channelId: string;
  label: string;
}

const DEFAULT_DEPS: CallDeps = {
  fetchHosts: fetchWorkHosts,
  fetchSessionIds: async workspaceId =>
    (await fetchWorkSessions(workspaceId)).map(session => session.id),
  call: callPersonalAgent,
  newClientMsgId: () => crypto.randomUUID(),
};

/**
 * 부른 계정을 보고 있는 동안에만 다음 걸음을 떼게 한다. 부르기는 여러 요청이고 걸음마다 지금 보는 계정의 토큰이 실린다: 그사이 다른 계정으로 옮겼으면 던진다(#4289,
 * ADR-0227 I-2). 글은 아직 나가지 않았으면 아래의 평범한 길이 쓴 사람의 자리에 남긴다.
 */
function whileHere() {
  const startedAs = sessionStamp();
  return <A extends unknown[], T>(step: (...args: A) => Promise<T>) =>
    async (...args: A): Promise<T> => {
      if (!isCurrentSession(startedAs)) throw new Error();
      return step(...args);
    };
}

export function usePersonalAgentCall(input: {
  workspaceId: string;
  selfId: string;
  channel: Channel | null;
  directory: Directory;
  members: readonly RosterMember[];
  /**
   * 평범한 메시지로 보낸다(`timeline.send`). 같은 키로 — 호출 경로가 이미 한 번 시도했을 수 있다. 켠 때만 세 번째
   * 인자가 간다(꺼진 전송은 이 인자 이전과 같은 호출이다).
   */
  sendPlain: (body: string, clientMsgId: string, flags?: TimelineSendFlags) => void;
  /** 서버가 확정한 호출 메시지를 타임라인에 합친다(`timeline.ingest`). */
  ingest: (message: Message) => void;
  onOpenWorkSession?: (sessionId: string) => void;
  onOpenWorkList?: () => void;
  /** 시험의 이음매. */
  deps?: CallDeps;
  waitTimeoutMs?: number;
}): {
  tryCall: (body: string, flags?: TimelineSendFlags) => boolean;
  notice: CallNotice | null;
  dismissNotice: () => void;
} {
  const [notice, setNotice] = useState<CallNotice | null>(null);
  const [wait, setWait] = useState<WaitCue | null>(null);
  const sessions = useWorkSessions(
    input.workspaceId,
    wait !== null,
    wait !== null ? CALL_WAIT_POLL_MS : undefined,
  );
  const latest = useRef(input);
  latest.current = input;
  // 안내는 만들 때의 언어로 풀어 둔다(이 상태는 다른 묶음의 문장과 한 줄에 선다).
  const formatMessage = useFormatMessage();
  const formatRef = useRef(formatMessage);
  formatRef.current = formatMessage;
  const openedRef = useRef(false);

  // 안내는 부른 방의 것이다. 다른 방으로 옮기면 걷는다(디자인 검수 M1: 이전 방의 실패 문장이
  // 다른 방 컴포저 위에 남지 않게).
  const roomId = input.channel?.id ?? null;
  useEffect(() => {
    setNotice(null);
  }, [roomId]);

  useEffect(() => {
    if (wait === null) return;
    const found = findSpawnedSession(sessions.data ?? [], wait.before, {
      selfId: input.selfId,
      hostId: wait.hostId,
      channelId: wait.channelId,
      label: wait.label,
    });
    if (found !== null && !openedRef.current) {
      openedRef.current = true;
      setWait(null);
      setNotice(null);
      latest.current.onOpenWorkSession?.(found);
    }
  }, [wait, sessions.data, input.selfId]);

  const timeout = input.waitTimeoutMs ?? CALL_WAIT_TIMEOUT_MS;
  useEffect(() => {
    if (wait === null) return;
    const id = setTimeout(() => {
      setWait(null);
      setNotice(null);
      latest.current.onOpenWorkList?.();
    }, timeout);
    return () => clearTimeout(id);
  }, [wait, timeout]);

  const tryCall = useCallback((body: string, flags?: TimelineSendFlags): boolean => {
    const current = latest.current;
    // 보내는 길이 이 빌드에 없으면 평범한 메시지다(AI 시트·시트 입구와 같은 게이트).
    if (!spawnPort().wired) return false;
    const target = personalAgentCallTarget({
      body,
      channel: current.channel,
      directory: current.directory,
      members: current.members,
      selfId: current.selfId,
    });
    if (target === null || current.channel === null) return false;
    // 허락을 거친 글은 기존 줄이 보낸다. 같은 서버 확정 뒤에만 작업을 만든다.
    const sendId = flags?.preparedRows?.[0].clientMsgId;
    const confirmation = sendId && consentLine.confirmation(sendId);
    if (sendId && !confirmation) return false;
    const channelId = current.channel.id;
    const workspaceId = current.workspaceId;
    // 켠 때만 키가 간다 — 켜지 않은 호출은 이 필드 이전과 같은 입력·같은 요청이다.
    const suppress = flags?.suppressUnfurl === true;
    setNotice(null);
    const here = whileHere();
    const deps = current.deps ?? DEFAULT_DEPS;
    const signer = lazyPhoneSigner({workspaceId, memberId: current.selfId});
    void (async () => {
      const run = await runPersonalAgentCall(
        {
          workspaceId,
          channelId,
          selfId: current.selfId,
          body,
          target,
          signer: {
            sign: async control => {
              const signed = await here(() => signer.sign(control))();
              // Face ID 가 떠 있던 사이에도 옮겨 갈 수 있다.
              return here(async () => signed)();
            },
          },
          ...(suppress ? {suppressUnfurl: true} : {}),
        },
        {...deps, fetchSessionIds: here(deps.fetchSessionIds),
          newClientMsgId: () => sendId ?? deps.newClientMsgId(),
          call: here(request => deps.call(confirmation ? {...request, deliver: () => confirmation} : request)),
        },
      ).catch(
        () => ({kind: 'unsent', clientMsgId: sendId ?? crypto.randomUUID()} as const),
      );
      if (confirmation && run.kind !== 'sent') {
        if (run.kind === 'plain') setNotice({text: failureMessageText(formatRef.current, run.message), tone: 'info'});
        return;
      }
      const live = latest.current;
      if (run.kind === 'plain' || run.kind === 'unsent') {
        // 그 사이 사람이 다른 방으로 옮겨 갔을 수 있다(화면은 방마다 새로 마운트되지 않는다).
        // 타임라인의 `send`는 지금 방으로 가므로 쓰지 않고, 쓰던 방으로 직접 보낸다(보안 검수 H1). 직접 보내도 세션의 보내기 줄을 지난다(#6805):
        // 잠깐 끊긴 사이라면 같은 키로 스스로 다시 보내고, 같은 5분 선이다.
        if (live.channel !== null && uuidEq(live.channel.id, channelId)) {
          if (suppress) live.sendPlain(body, run.clientMsgId, {suppressUnfurl: true});
          else live.sendPlain(body, run.clientMsgId);
        } else {
          sendLineSend(workspaceId, {
            clientMsgId: run.clientMsgId,
            channelId,
            authorMemberId: current.selfId,
            body,
            createdAtMs: Date.now(),
            sinceSeq: null,
            status: 'sending',
            ...(suppress ? {suppressUnfurl: true} : {}),
          });
        }
        if (run.kind === 'plain') {
          setNotice({text: failureMessageText(formatRef.current, run.message), tone: 'info'});
        }
        return;
      }
      if (!confirmation) live.ingest(run.message);
      if (run.call.state === 'called') {
        openedRef.current = false;
        setNotice({text: formatRef.current(CALL_RECEIVED_KEY), tone: 'info'});
        if (run.wait !== null) setWait(run.wait);
        else live.onOpenWorkList?.();
        return;
      }
      const cancelled =
        run.call.state === 'not_delivered' &&
        run.call.error instanceof SignerRefusal &&
        run.call.error.cancelled;
      setNotice({
        text: failureMessageText(formatRef.current, run.call.message),
        tone: cancelled ? 'info' : 'error',
      });
    })();
    return true;
  }, []);

  const dismissNotice = useCallback(() => setNotice(null), []);
  return {tryCall, notice, dismissNotice};
}
