import type {Message, RosterMember} from '@momo/core/lib/api';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import React, {useRef} from 'react';
import {TextInput} from 'react-native';
import {Screen} from '../src/design/atoms';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {clearDraft} from '../src/features/conversation/drafts';
import {Timeline} from '../src/features/conversation/Timeline';

// =============================================================================
// 폰 대화의 좌우 배치 캡처 표면 (#6187). 실제 `Timeline`(대화 화면과 스레드 판이 함께 쓰는 목록 부품)을 대화 화면과 같은 순서로
// 세운다. 서버·레일만 없다. 사람과 대화는 모두 지어낸 것이다(달무리 스튜디오).
//
//   xcrun simctl launch <udid> app.momo.ios --args -momoMeasure SIDE-<WHICH>
//   (라이트: LIGHT-SIDE-<WHICH>)
//
//   dm       1:1 — 남의 묶음 · 같은 분에 이어 보낸 내 글 셋 · 긴 글 둘
//   dm-state 1:1 — 코드 블록만 보낸 내 글 · 보내는 중(느림) · 실패
//   channel  채널 — 사람 둘 · 에이전트 · 나
//   thread   스레드 판 — 목록 부품을 스레드 판과 같은 값(답글 표식 · 요약 줄 끔)으로 세운다
// =============================================================================

const WS = '00000000-0000-7000-8000-0000000061a0';
const SELF = '00000000-0000-7000-8000-0000000061a1';
const DOHYUN = '00000000-0000-7000-8000-0000000061a2';
const SEOYEON = '00000000-0000-7000-8000-0000000061a3';
const AGENT = '00000000-0000-7000-8000-0000000061a4';

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '나', handle: 'me'}),
  member({id: DOHYUN, displayName: '김도현', handle: 'dohyun'}),
  member({id: SEOYEON, displayName: '박서연', handle: 'seoyeon'}),
  member({id: AGENT, kind: 'agent', displayName: '코메토', handle: 'kometo'}),
]);

// 묶음은 「같은 사람 + 같은 분」이라 분의 머리에 맞춰 시각을 놓는다(초는 분 안에서만 움직인다).
const MINUTE = 60_000;
const NOW = Date.now();
const BASE = Math.floor(NOW / MINUTE) * MINUTE - 20 * MINUTE;
const at = (minute: number, second = 0) => BASE + minute * MINUTE + second * 1000;

function message(seq: number, author: string, body: string, atMs: number, channelId = 'side'): Message {
  return {
    id: `00000000-0000-7000-8000-0000000061${String(seq).padStart(2, '0')}`,
    channelId,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: 'text',
    body,
    state: 'sent',
    createdAtMs: atMs,
  } as Message;
}

const LONG_OTHER = '그러면 오늘 안에 폰에서 다시 재 보고, 숫자랑 캡처를 같이 올릴게요. 입력창 위 간격도 함께 볼게요.';
const LONG_MINE = '확인했어요. 올려 읽을 때만 그런지, 맨 아래에서도 그런지 같이 볼게요. 숫자는 스레드에 남길게요.';
const CODE_ONLY = '```\nconst gap = 20;\nlist.padBottom = gap;\n```';

const DM_MESSAGES = [
  message(1, DOHYUN, '시안 3판 올렸어요', at(0, 5)),
  message(2, DOHYUN, '입력창 위 간격만 다시 봐 주세요', at(0, 20)),
  message(3, SELF, '지금 볼게요', at(1, 2)),
  message(4, SELF, '20으로 맞춘 그 자리죠?', at(1, 10)),
  message(5, SELF, '네', at(1, 30)),
  message(6, DOHYUN, LONG_OTHER, at(2, 0)),
  message(7, SELF, LONG_MINE, at(3, 0)),
];

// 상태 장면: 코드 블록만 보낸 내 글 · 보내는 중(느림) · 실패.
const STATE_MESSAGES = [
  message(1, DOHYUN, '코드 한 줄만 보내 주세요', at(3, 0)),
  message(8, SELF, CODE_ONLY, at(4, 0)),
];

const CHANNEL_MESSAGES = [
  message(1, SEOYEON, '온보딩 첫 화면 문구 두 안 올렸어요', at(0, 5), 'side-ch'),
  message(2, DOHYUN, '저는 둘째 안이 좋아요', at(1, 0), 'side-ch'),
  message(3, SELF, '@kometo 두 안의 차이만 표로 정리해 줘요', at(2, 0), 'side-ch'),
  message(4, AGENT, '두 안의 차이는 세 곳이에요. 단추 문구, 첫 줄, 그림이에요.', at(3, 0), 'side-ch'),
  message(5, SELF, '고마워요', at(4, 0), 'side-ch'),
  message(6, SELF, '목록에 넣어 둘게요', at(4, 20), 'side-ch'),
];

const THREAD_MESSAGES = [
  message(1, SEOYEON, '온보딩 첫 화면 문구, 금요일 배포에 넣을까요?', at(0, 0), 'side-th'),
  message(2, DOHYUN, '넣어요. 번역만 확인하면 돼요', at(1, 0), 'side-th'),
  message(3, SELF, '번역은 제가 볼게요', at(2, 0), 'side-th'),
  message(4, SELF, '오후 2시까지요', at(2, 15), 'side-th'),
  message(5, SEOYEON, '좋아요', at(3, 0), 'side-th'),
];

function pending(id: string, body: string, status: PendingMessage['status'], createdAtMs: number): PendingMessage {
  return {
    clientMsgId: id,
    channelId: 'side',
    authorMemberId: SELF,
    body,
    createdAtMs,
    sinceSeq: 8,
    status,
  } as PendingMessage;
}

// 보내는 중(느림 — 보낸 지 기준 시간을 넘겨 시계가 선다)과 실패. 둘은 다른 분이라 각자 묶음이다.
const DM_PENDING = [
  pending('c-6187-failed', '회의실은 3층이에요', 'failed', NOW - 2 * MINUTE),
  pending('c-6187-slow', '자료는 제가 챙길게요', 'sending', NOW - 20_000),
];

const NO_TOP = {paddingTop: 0} as const;
// 대화 화면처럼 행 동작을 준다 — 내 글 판정(`myMemberId`)과 말풍선 색이 실제 화면과 같은 길을 지난다.
const ACTIONS = {
  myMemberId: SELF,
  workspaceId: WS,
  onToggleReaction: async () => {},
  onEdit: async () => {},
  onDelete: async () => {},
};
const DRAFT_KEY = 'measure:side-layout';

export function SideLayoutSurface({which}: {which: string}): React.JSX.Element {
  const inputRef = useRef<TextInput | null>(null);
  useState0();
  const channel = which === 'channel';
  const thread = which === 'thread';
  const state = which === 'dm-state';
  const messages = channel ? CHANNEL_MESSAGES : thread ? THREAD_MESSAGES : state ? STATE_MESSAGES : DM_MESSAGES;
  return (
    <Screen style={NO_TOP}>
      <ConversationHeader
        title={channel ? '디자인' : thread ? '스레드' : '김도현'}
        kind={channel ? 'public' : 'dm'}
        peerId={channel || thread ? undefined : DOHYUN}
        directory={DIRECTORY}
        onBack={() => {}}
        onOpenMenu={() => {}}
        railStatus="connected"
      />
      <ConversationLayout
        list={
          <Timeline
            messages={messages}
            directory={DIRECTORY}
            status="ready"
            channelKind={channel ? 'public' : 'dm'}
            myMemberId={SELF}
            nowMs={NOW}
            pending={state ? DM_PENDING : undefined}
            onResendPending={() => {}}
            onDiscardPending={() => {}}
            actions={ACTIONS}
            {...(thread ? {markReplies: false, showRollup: false} : {})}
          />
        }
        composer={
          <Composer
            recipient={channel || thread ? 'place' : 'person'}
            channelLabel={channel ? '디자인' : thread ? '스레드' : '김도현'}
            directory={DIRECTORY}
            draftKey={DRAFT_KEY}
            attachmentTarget={{workspaceId: WS, channelId: 'side'}}
            inputRef={inputRef}
            onSend={() => {}}
          />
        }
      />
    </Screen>
  );
}

// 초안은 MMKV 라 실행을 넘어 남는다 — 매 실행 첫 렌더 전에 지운다.
function useState0(): void {
  React.useState(() => {
    clearDraft(DRAFT_KEY);
    return null;
  });
}
