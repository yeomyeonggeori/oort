import {uuidEq} from '@momo/core/lib/api';
import {useCallback, useEffect, useRef} from 'react';
import type {ComposerSendOptions} from './Composer';
import {sendLineSend} from './sendLine';

// =============================================================================
// 첫 글(`FirstMessagePage`)이 연 1:1 에서 **그 대화의 보내기**로 나가게 넘기는 자리 (#8126).
//
// 첫 글도 보통 글과 같은 길로 나가야 한다: 내 개인 에이전트를 부르는 길(#3638) · 화면의 에코 · 끊긴 사이의 자동 재전송 · 「못 보낸 글」이 모두 그 길에 있다.
// 그래서 첫 글 장은 1:1 만 열고, 글은 대화가 선 뒤 화면의 `onSend` 가 보낸다. 대화가 서기 전에 사람이 떠나면 세션의 보내기 줄로 바로 보낸다 — 보낸
// 글이 사라지지 않는다.
// =============================================================================

export interface FirstSend {
  channelId: string;
  body: string;
  options?: ComposerSendOptions;
}

export function sendFirstDirectly(workspaceId: string, authorMemberId: string, {channelId, body, options}: FirstSend): void {
  sendLineSend(workspaceId, {
    clientMsgId: options?.preparedRows?.[0]?.clientMsgId ?? crypto.randomUUID(),
    channelId,
    authorMemberId,
    body,
    createdAtMs: Date.now(),
    sinceSeq: null,
    status: 'sending',
    ...(options?.suppressUnfurl === true ? {suppressUnfurl: true} : {}),
  });
}

export function useFirstSend({workspaceId, selfMemberId, channelId, ready, send}: {
  workspaceId: string;
  selfMemberId: string;
  channelId: string;
  /** 이 대화가 섰다(채널을 알고 첫 쪽을 읽었거나 읽지 못한다고 알았다). */
  ready: boolean;
  send: (body: string, options?: ComposerSendOptions) => void;
}): (first: FirstSend) => void {
  const held = useRef<FirstSend | null>(null);
  const latest = useRef({send, workspaceId, selfMemberId});
  latest.current = {send, workspaceId, selfMemberId};
  useEffect(() => {
    const first = held.current;
    if (first === null || !ready || !uuidEq(first.channelId, channelId)) return;
    held.current = null;
    latest.current.send(first.body, first.options);
  }, [channelId, ready]);
  useEffect(() => {
    const flush = () => {
      const first = held.current;
      if (first === null) return;
      held.current = null;
      sendFirstDirectly(latest.current.workspaceId, latest.current.selfMemberId, first);
    };
    return () => {
      // 그 대화로 들어가는 중이면 남긴다. 그 대화를 떠나는 중이면 보낸다.
      if (held.current !== null && uuidEq(held.current.channelId, channelId)) flush();
    };
  }, [channelId]);
  return useCallback((first: FirstSend) => {
    held.current = first;
  }, []);
}
