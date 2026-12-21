import type {Message, RosterMember} from '@momo/core/lib/api';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {ScrollView, TextInput} from 'react-native';
import {Screen} from '../src/design/atoms';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {clearDraft} from '../src/features/conversation/drafts';
import {Timeline} from '../src/features/conversation/Timeline';
import {MessageRow} from '../src/features/conversation/MessageRow';
import {CHIP_WORD_UNCOLLECTED} from '@momo/core/features/agents/triggerChip';
import {FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID} from '@momo/core/features/expressions/fixtures';
import {createExpressionFixtureServer} from '@momo/core/features/expressions/fixtureServer';
import {PhoneExpressions} from '../src/features/expressions/ExpressionProvider';
import {createPhoneExpressionStore, type ExpressionFiles} from '../src/features/expressions/store';
import {RAIL_WORD} from '@momo/core/features/agents/activityRail';
import type {AgentRunProgress} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';

// =============================================================================
// 폰 대화의 좌우 배치 캡처 표면 (#6187). 실제 `Timeline`(대화 화면과 스레드 판이 함께 쓰는 목록 부품)을 대화 화면과 같은 순서로
// 세운다. 서버·레일만 없다. 사람과 대화는 모두 지어낸 것이다(달무리 스튜디오).
//
//   xcrun simctl launch <udid> app.momo.ios --args -momoMeasure SIDE-<WHICH>
//   (라이트: LIGHT-SIDE-<WHICH>)
//
//   dm       1:1 — 남의 묶음 · 같은 분에 이어 보낸 내 글 셋 · 긴 글 둘
//   dm-state 1:1 — 코드 블록만 보낸 내 글 · 보내는 중(느림) · 실패
//   dm-mid 1:1 — 반응이 달린 내 글 · 수정된 내 글 · 사진만 보낸 내 글(#6365 전에는 반응 · 수정됨 · 사진이 왼쪽 자리에 섰다)
//   channel  채널 — 사람 둘 · 에이전트 · 나
//   thread   스레드 판 — 목록 부품을 스레드 판과 같은 값(답글 표식 · 요약 줄 끔)으로 세운다
//   dm-live  같은 분에 이어 보낸 내 글 셋이 맨 아래 — 4초 뒤 같은 분에 넷째 글이 붙는다(시각이 넷째 줄로 옮겨 간다)
//   dm-swap  보내는 중인 내 글 하나 — 4초 뒤 서버 사본으로 바뀐다(같은 분 · 같은 글)
//   chip     에이전트를 부른 내 글의 상태 칩 — 가장 긴 낱말 · 승인 대기 · 이어지는 줄(행을 직접 세운다: run 은 서버 없이 못 만든다)
//
// 남의 글의 시각(#6188 — 시안 6 B1 · 덧물음 ㄱ · ㄴ · ㄷ · B4). 시각은 못 박은 날(2026-11-30, 기기 시간대)의 값이라 전 · 후가 같은 글자다.
//   other        같은 분에 이어 온 남의 글 셋 · 내 글 · 긴 남의 글(08:48 · 23:59)
//   other-media  남의 글의 사진 한 장 · 사진 둘
//   other-files  남의 글의 글 + 파일 · 링크 카드
//   other-cards  카드만 있는 에이전트 묶음 · 말풍선 + 카드 묶음
//   other-bare   코드 블록만 보낸 남의 글 · 지워진 글
//   other-live   같은 분에 이어 온 남의 글 셋이 맨 아래 — 4초 뒤 같은 분에 넷째 글이 붙는다
//   other-fix    (수리 1) 남의 글 + 같은 분에 인용 · 코드 블록만 보낸 답(시각은 인용 머리 옆) · 큰 이모티콘 여섯 개만 보낸 줄(상한 안 줄 바꿈)
//
// 내 글에 딸린 것(#6365 — 시안 6 B4 「내 글에 붙는 여덟 가지」). 시각은 못 박은 날의 값이라 전 · 후가 같은 글자다.
//   mine         내 글 + 반응 칩(한 줄 · 두 줄) · 스레드 요약 줄 · 수정됨 · 고정됨
//   mine-reply   ↳ 스레드에 답글 표식 줄이 선 내 답글 · 말풍선 없이 서는 인용 머리 + 사진
//   mine-media   내 사진 한 장 · 둘 · 넷 · 다섯(영상 파일 칸 포함)
//   mine-cards   내 글 + 파일 · 내 글 + 링크 카드 · 큰 이모티콘 · 코드 블록만 · 지워진 글
//   mine-swap    보내는 중인 내 사진 + 파일 — 4초 뒤 서버 사본으로 바뀐다
//   attach       (#6413) 에이전트를 부른 글의 「일의 상태」 줄 — 일하는 줄 · 끝난 줄(요약 칩), 내 글 · 남의 글 한 쌍씩(고정 자료, 서버 없이)
//   row-<이름>   위 표면을 「줄로 보기」 배치로(예: SIDE-ROW-OTHER)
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

// 중간 모습 장면(#6187 화면 M-2): 내 글에 반응 · 수정됨 · 사진만 보낸 글. 반응 · 수정됨 · 첨부의 자리는 #6365 가 오른쪽으로 옮겼다.
const MID_MESSAGES = [
  message(1, DOHYUN, '시안 3판 올렸어요', at(0, 5)),
  message(2, SELF, '지금 볼게요', at(1, 0)),
  {...message(3, SELF, '20으로 맞춘 그 자리 맞아요', at(2, 0)), editedAtMs: at(2, 30)} as Message,
  {
    ...message(4, SELF, '', at(3, 0)),
    attachments: [{id: 'att-6187-mid', name: '간격.png', mime: 'image/png', sizeBytes: 48_000}],
  } as Message,
];
const MID_REACTIONS = {[message(2, SELF, '', 0).id]: {'👍': [DOHYUN]}};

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

// 맨 아래 묶음: 같은 분에 이어 보낸 내 글 셋(+ 넷째). 분은 지금의 분이라 메아리 장면과 같은 시계다.
const LIVE_BASE = [message(1, DOHYUN, '시안 3판 올렸어요', at(0, 5))];
const NOW_MINUTE = Math.floor(NOW / MINUTE) * MINUTE;
const LIVE_THREE = [
  message(2, SELF, '지금 볼게요', NOW_MINUTE + 1_000),
  message(3, SELF, '20으로 맞춘 그 자리죠?', NOW_MINUTE + 2_000),
  message(4, SELF, '네', NOW_MINUTE + 3_000),
];
const LIVE_FOURTH = message(5, SELF, '바로 볼게요', NOW_MINUTE + 4_000);
const SWAP_BODY = '회의실은 3층이에요';

const NOW_MINUTE_PIN = new Date(2026, 10, 30, 14, 2).getTime();
// ---- 남의 글의 시각(#6188) — 못 박은 시각 ------------------------------------------------------------------------------------
const PINNED = (hour: number, minute: number, second = 0) => new Date(2026, 10, 30, hour, minute, second).getTime();
const OTHER_MESSAGES = [
  message(41, DOHYUN, '시안 3판 올렸어요', PINNED(8, 48, 5), 'side-o'),
  message(42, DOHYUN, '입력창 위 간격만 봐 주세요', PINNED(8, 48, 20), 'side-o'),
  message(43, DOHYUN, '급하지 않아요', PINNED(8, 48, 40), 'side-o'),
  message(44, SELF, '네, 지금 볼게요', PINNED(8, 49), 'side-o'),
  message(45, DOHYUN, LONG_OTHER, PINNED(23, 59), 'side-o'),
];
const OTHER_MEDIA_MESSAGES = [
  {...message(51, DOHYUN, '', PINNED(11, 26), 'side-om'), attachments: [{id: 'att-6188-one', name: '첫-화면.png', mime: 'image/png', sizeBytes: 48_000}]},
  {
    ...message(52, DOHYUN, '', PINNED(11, 27), 'side-om'),
    attachments: [
      {id: 'att-6188-a', name: '안-1.png', mime: 'image/png', sizeBytes: 40_000},
      {id: 'att-6188-b', name: '안-2.png', mime: 'image/png', sizeBytes: 41_000},
    ],
  },
  {...message(53, DOHYUN, '고친 판 올려요', PINNED(11, 28), 'side-om'), attachments: [{id: 'att-6188-f', name: '배포-글-2판.pdf', mime: 'application/pdf', sizeBytes: 5_000}]},
  message(54, DOHYUN, '참고한 글이에요 https://design.example/post', PINNED(11, 29), 'side-om'),
] as Message[];
const OTHER_MEDIA_UNFURLS = {
  [message(54, DOHYUN, '', 0).id]: [
    {
      id: 'u-6188',
      messageId: message(54, DOHYUN, '', 0).id,
      url: 'https://design.example/post',
      status: 'ok',
      title: '첫 화면 문구를 쓰는 다섯 가지 방법',
      description: '읽는 사람이 한 번에 알아듣는 문장',
      domain: 'design.example',
    },
  ],
} as never;
const APPROVAL_6188 = 'ap-6188';
function approvalCard(seq: number, atMs: number): Message {
  return {
    ...message(seq, AGENT, '승인 요청: 배포 글 올리기', atMs, 'side-oc'),
    type: 'approval_request',
    props: {
      approval_id: APPROVAL_6188,
      action_type: 'workspace_action',
      status: 'pending',
      title: '배포 글을 #배포에 올릴까요?',
      summary: '첫 줄을 고친 판이에요. 올리면 채널 12명이 봐요.',
      action: {id: 'message.post', rows: [{label: '채널', value: '#배포'}], required_role: 'requesting_member'},
    },
  } as unknown as Message;
}
const OTHER_CARD_MESSAGES = [
  approvalCard(61, PINNED(11, 25)),
  message(62, SELF, '잠깐만요', PINNED(11, 25, 30), 'side-oc'),
  message(63, AGENT, '올리기 전에 한 번 봐 주세요', PINNED(11, 26), 'side-oc'),
  {...approvalCard(64, PINNED(11, 26, 10)), id: '00000000-0000-7000-8000-000000006164b'} as Message,
  message(65, DOHYUN, CODE_ONLY, PINNED(14, 20), 'side-oc'),
  message(66, SELF, '확인했어요', PINNED(14, 21), 'side-oc'),
  {...message(67, DOHYUN, '지운 글', PINNED(14, 22), 'side-oc'), state: 'deleted'} as Message,
];
const OTHER_CARD_GATES = new Map([[APPROVAL_6188, {approvalId: APPROVAL_6188, reversible: false, expiresAtMs: null}]]);
const OTHER_LIVE_THREE = [
  message(71, DOHYUN, '시안 3판 올렸어요', NOW_MINUTE_PIN + 1_000, 'side-ol'),
  message(72, DOHYUN, '입력창 위 간격만 봐 주세요', NOW_MINUTE_PIN + 2_000, 'side-ol'),
  message(73, DOHYUN, '급하지 않아요', NOW_MINUTE_PIN + 3_000, 'side-ol'),
];
// 수리 1 장면: 인용 + 코드 블록만 보낸 답이 묶음의 맨 아래 · 큰 이모티콘 여섯 개(가짜 서버의 합성 그림).
const OTHER_FIX_MESSAGES = [
  message(81, SELF, '입력창 위 간격 20 맞아요?', PINNED(9, 10), 'side-of'),
  message(82, DOHYUN, '먼저 볼게요', PINNED(9, 11, 5), 'side-of'),
  {...message(83, DOHYUN, CODE_ONLY, PINNED(9, 11, 30), 'side-of'), replyToId: message(81, SELF, '', 0).id} as Message,
  message(84, SEOYEON, ':party_parrot: '.repeat(6).trim(), PINNED(9, 14), 'side-of'),
];
function base64Of(bytes: Uint8Array): string {
  let text = '';
  bytes.forEach(byte => {
    text += String.fromCharCode(byte);
  });
  return btoa(text);
}
const EXPRESSION_FILES: ExpressionFiles = {
  write: (key, bytes) => `data:${key.endsWith('.gif') ? 'image/gif' : 'image/png'};base64,${base64Of(bytes)}`,
  remove: () => {},
};
const OTHER_LIVE_FOURTH = message(74, DOHYUN, '저녁 전에만 봐 주세요', NOW_MINUTE_PIN + 4_000, 'side-ol');

// ---- 내 글에 딸린 것(#6365) — 못 박은 시각 -----------------------------------------------------------------------------------
const MINE_QUOTED = message(21, DOHYUN, '배포 글 초안이에요', PINNED(11, 20), 'side-m');
const MINE_WITH_QUOTE = {
  ...message(22, SELF, '첫 줄만 고치면 될 것 같아요', PINNED(11, 22), 'side-m'),
  replyToId: MINE_QUOTED.id,
  state: 'edited',
  editedAtMs: PINNED(11, 23),
  thread: {
    reply_count: 3,
    last_reply_seq: 30,
    last_reply_at: PINNED(11, 40),
    participant_ids: [DOHYUN, SEOYEON],
    participant_count: 2,
    unread_reply_count: 1,
  },
} as Message;
const MINE_MANY_CHIPS = message(23, SELF, '이 안으로 갈게요', PINNED(11, 24), 'side-m');
const MINE_PLAIN = message(24, SELF, '네', PINNED(11, 26), 'side-m');
const MINE_REACTIONS = {
  [MINE_QUOTED.id]: {'👍': [SEOYEON, DOHYUN]},
  [MINE_WITH_QUOTE.id]: {'👍': [SELF], '🎉': [DOHYUN, SEOYEON]},
  [MINE_MANY_CHIPS.id]: {'👍': [SELF], '🎉': [DOHYUN], '✅': [SEOYEON], '🙏': [DOHYUN], '🔥': [SEOYEON, DOHYUN, SELF, AGENT], '👀': [DOHYUN], '🚀': [SEOYEON], '😀': [DOHYUN]},
};
const MINE_PINS = {
  [MINE_WITH_QUOTE.id]: {messageId: MINE_WITH_QUOTE.id, channelId: 'side-m', createdAtMs: PINNED(11, 30), pinnedBy: DOHYUN, pinnedAtMs: PINNED(11, 30)},
} as never;
const MINE_MESSAGES = [MINE_QUOTED, MINE_WITH_QUOTE, MINE_MANY_CHIPS, MINE_PLAIN];

const MINE_ROOT = message(31, DOHYUN, '배포 글 올릴 시간 정해요', PINNED(10, 0), 'side-mr');
const MINE_REPLY_HOME = {...message(32, SELF, '오후 두 시요', PINNED(10, 2), 'side-mr'), rootId: MINE_ROOT.id} as Message;
const MINE_HEAD_ONLY = {
  ...message(33, SELF, '', PINNED(10, 4), 'side-mr'),
  replyToId: MINE_ROOT.id,
  attachments: [{id: 'att-6365-head', name: '일정.png', mime: 'image/png', sizeBytes: 30_000}],
} as Message;
const MINE_REPLY_MESSAGES = [MINE_ROOT, MINE_REPLY_HOME, MINE_HEAD_ONLY];

const photo = (id: string, name = '사진.png') => ({id: 'att-6365-' + id, name, mime: 'image/png', sizeBytes: 40_000});
const MINE_MEDIA_MESSAGES = [
  {...message(41, SELF, '', PINNED(11, 26), 'side-mm'), attachments: [photo('one')]},
  {...message(42, SELF, '', PINNED(11, 27), 'side-mm'), attachments: [photo('a'), photo('b')]},
  {...message(43, SELF, '', PINNED(11, 28), 'side-mm'), attachments: [photo('c'), photo('d'), photo('e'), photo('f')]},
  {...message(44, SELF, '', PINNED(11, 29), 'side-mm'), attachments: [photo('g'), photo('h'), photo('i'), photo('j'), photo('k')]},
  {...message(45, SELF, '', PINNED(11, 30), 'side-mm'), attachments: [photo('l'), photo('m'), photo('n'), photo('o'), photo('p'), photo('q')]},
] as Message[];
const MINE_CARD_MESSAGES = [
  {...message(51, SELF, '고친 판 올려요', PINNED(11, 28), 'side-mc'), attachments: [{id: 'att-6365-f', name: '배포-글-2판.pdf', mime: 'application/pdf', sizeBytes: 5_000}]},
  {...message(52, SELF, '회의 영상이에요', PINNED(11, 29), 'side-mc'), attachments: [{id: 'att-6365-v', name: '회의.mp4', mime: 'video/mp4', sizeBytes: 9_000}]},
  message(53, SELF, '참고한 글이에요 https://design.example/post', PINNED(11, 30), 'side-mc'),
  message(54, SELF, ':party_parrot: '.repeat(3).trim(), PINNED(11, 31), 'side-mc'),
  message(55, SELF, CODE_ONLY, PINNED(11, 32), 'side-mc'),
  {...message(56, SELF, '지운 글', PINNED(11, 33), 'side-mc'), state: 'deleted'} as Message,
] as Message[];
const MINE_UNFURLS = {
  [message(53, SELF, '', 0).id]: [
    {
      id: 'u-6365',
      messageId: message(53, SELF, '', 0).id,
      url: 'https://design.example/post',
      status: 'ok',
      title: '첫 화면 문구를 쓰는 다섯 가지 방법',
      description: '읽는 사람이 한 번에 알아듣는 문장',
      domain: 'design.example',
    },
  ],
} as never;
const SWAP_ATTACHMENTS = [photo('s1', '간격.png'), {id: 'att-6365-sf', name: '간격-메모.pdf', mime: 'application/pdf', sizeBytes: 4_000}];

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

const CHIP_ROWS = [
  {
    m: message(31, SELF, '@kometo 이번 주 배포 목록을 표로 정리해 주고 막힌 칸이 있으면 알려 줘요', at(10, 0)),
    chip: {kind: 'uncollected', word: CHIP_WORD_UNCOLLECTED, mark: 'clock', tone: 'warn', label: CHIP_WORD_UNCOLLECTED, runIds: ['r1']},
    head: true,
    end: true,
  },
  {
    m: message(32, SELF, '@kometo 표로 정리해 줘요', at(11, 0)),
    chip: {kind: 'approval', word: RAIL_WORD.approval, mark: 'none', tone: 'warn', label: RAIL_WORD.approval, runIds: ['r2']},
    head: true,
    end: false,
  },
  {
    m: message(33, SELF, '@kometo 첫 줄만 고쳐 줘요', at(11, 20)),
    chip: {kind: 'working', word: RAIL_WORD.working, mark: 'dot', tone: 'working', label: RAIL_WORD.working, runIds: ['r3']},
    head: false,
    end: true,
  },
];

function ChipRows(): React.JSX.Element {
  return (
    <ScrollView>
      {CHIP_ROWS.map(entry => (
        <MessageRow
          key={entry.m.id}
          message={entry.m}
          startsGroup={entry.head}
          endsGroup={entry.end}
          directory={DIRECTORY}
          chips={[]}
          nowMs={NOW}
          requestChip={entry.chip as never}
          runStatus={[]}
          actions={ACTIONS as never}
        />
      ))}
    </ScrollView>
  );
}

const ATTACH_RUN = {
  id: '0199aa11-2222-7000-8000-0000000000c1',
  channelId: 'side',
  agentMemberId: AGENT,
  triggerMessageId: message(41, SELF, '', 0).id,
  triggerSummary: '표로 정리해 줘',
  status: 'running',
  phase: 'running',
  leaseState: 'live',
  stepCount: 3,
  ahead: [],
  createdAtMs: NOW - 12 * MINUTE,
  claimedAtMs: NOW - 12 * MINUTE,
  startedAtMs: NOW - 12 * MINUTE,
  lastEventAtMs: NOW - 20_000,
  updatedAtMs: NOW - 20_000,
} as unknown as AgentRunProgress;
const ATTACH_DONE = {
  ...ATTACH_RUN,
  status: 'succeeded',
  phase: 'succeeded',
  leaseState: 'none',
  finishedAtMs: NOW - 7 * MINUTE,
} as unknown as AgentRunProgress;
const ATTACH_ROWS = [
  {m: message(41, SELF, '@kometo 이번 주 배포 목록을 표로 정리해 줘요', at(10, 0)), run: ATTACH_RUN},
  {m: message(42, SELF, '@kometo 표로 정리해 줘요', at(12, 0)), run: ATTACH_DONE},
  {m: message(43, DOHYUN, '@kometo 이번 주 배포 목록을 표로 정리해 줘요', at(14, 0)), run: ATTACH_RUN},
  {m: message(44, DOHYUN, '@kometo 표로 정리해 줘요', at(16, 0)), run: ATTACH_DONE},
];
const ATTACH_CLIENT = new QueryClient({defaultOptions: {queries: {retry: false}}});
const CONNECTED = {rail: null, status: 'connected', subscriptionsWanted: true} as never;

function AttachRows(): React.JSX.Element {
  return (
    <QueryClientProvider client={ATTACH_CLIENT}>
      <RealtimeContext.Provider value={CONNECTED}>
        <ScrollView>
          {ATTACH_ROWS.map(entry => (
            <MessageRow
              key={entry.m.id}
              message={entry.m}
              startsGroup
              endsGroup
              directory={DIRECTORY}
              chips={[]}
              nowMs={NOW}
              requestThinking
              requestRun={entry.run}
              runStatus={[]}
              actions={ACTIONS as never}
            />
          ))}
        </ScrollView>
      </RealtimeContext.Provider>
    </QueryClientProvider>
  );
}

export function SideLayoutSurface({which: named}: {which: string}): React.JSX.Element {
  const inputRef = useRef<TextInput | null>(null);
  useState0();
  // 「줄로 보기」 배치는 바깥(`surfaces.tsx`)이 `side-row-` 접두사로 못 박는다 — 여기서는 같은 표면을 고른다.
  const which = named.startsWith('row-') ? named.slice('row-'.length) : named;
  const other = which === 'other';
  const otherMedia = which === 'other-media';
  const otherCards = which === 'other-cards';
  const otherFiles = which === 'other-files';
  const otherBare = which === 'other-bare';
  const otherLive = which === 'other-live';
  const otherFix = which === 'other-fix';
  const mine = which === 'mine';
  const mineReply = which === 'mine-reply';
  const mineMedia = which === 'mine-media';
  const mineCards = which === 'mine-cards';
  const mineSwap = which === 'mine-swap';
  const needsExpressions = otherFix || mineCards;
  const expressionStore = useState(() => {
    const server = createExpressionFixtureServer();
    return createPhoneExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, {request: async request => server.request(request)}, EXPRESSION_FILES);
  })[0];
  useEffect(() => {
    if (!needsExpressions) return undefined;
    expressionStore.start();
    void expressionStore.refresh(true);
    return () => expressionStore.dispose();
  }, [needsExpressions, expressionStore]);
  const channel = which === 'channel';
  const thread = which === 'thread';
  const state = which === 'dm-state';
  const mid = which === 'dm-mid';
  const live = which === 'dm-live';
  const swap = which === 'dm-swap';
  // 4초 뒤 한 번 바뀐다(넷째 글이 붙거나, 메아리가 서버 사본으로 바뀐다).
  const [stepped, setStepped] = useState(false);
  useEffect(() => {
    if (!live && !swap && !otherLive && !mineSwap) return undefined;
    const timer = setTimeout(() => setStepped(true), 4000);
    return () => clearTimeout(timer);
  }, [live, swap, otherLive, mineSwap]);
  const swapAt = useState(() => Date.now())[0];
  const messages = mine
    ? MINE_MESSAGES
    : mineReply
    ? MINE_REPLY_MESSAGES
    : mineMedia
    ? MINE_MEDIA_MESSAGES
    : mineCards
    ? MINE_CARD_MESSAGES
    : mineSwap
    ? [message(61, DOHYUN, '자료 올릴게요', PINNED(11, 20), 'side-ms'), ...(stepped ? [{...message(62, SELF, '', swapAt, 'side-ms'), attachments: SWAP_ATTACHMENTS} as Message] : [])]
    : other
    ? OTHER_MESSAGES
    : otherMedia
    ? OTHER_MEDIA_MESSAGES.slice(0, 2)
    : otherFiles
    ? OTHER_MEDIA_MESSAGES.slice(2)
    : otherCards
    ? OTHER_CARD_MESSAGES.slice(0, 4)
    : otherBare
    ? OTHER_CARD_MESSAGES.slice(4)
    : otherFix
    ? OTHER_FIX_MESSAGES
    : otherLive
    ? [...OTHER_LIVE_THREE, ...(stepped ? [OTHER_LIVE_FOURTH] : [])]
    : live
    ? [...LIVE_BASE, ...LIVE_THREE, ...(stepped ? [LIVE_FOURTH] : [])]
    : swap
    ? [...LIVE_BASE, ...(stepped ? [message(9, SELF, SWAP_BODY, swapAt)] : [])]
    : channel ? CHANNEL_MESSAGES : thread ? THREAD_MESSAGES : state ? STATE_MESSAGES : mid ? MID_MESSAGES : DM_MESSAGES;
  if (which === 'attach') {
    return (
      <Screen>
        <AttachRows />
      </Screen>
    );
  }
  if (which === 'chip') {
    return (
      <Screen>
        <ChipRows />
      </Screen>
    );
  }
  const pendingRows = mineSwap && !stepped
    ? [{...pending('c-6365-swap', '', 'sending', swapAt), sinceSeq: 61, attachments: SWAP_ATTACHMENTS} as PendingMessage]
    : state
    ? DM_PENDING
    : swap && !stepped
    ? [{...pending('c-6187-swap', SWAP_BODY, 'sending', swapAt), sinceSeq: 1}]
    : undefined;
  return (
    <PhoneExpressions.Provider value={needsExpressions ? expressionStore : null}>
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
            pending={pendingRows}
            onResendPending={() => {}}
            onDiscardPending={() => {}}
            actions={ACTIONS}
            {...(mid ? {reactions: MID_REACTIONS} : {})}
            {...(otherFiles ? {unfurls: OTHER_MEDIA_UNFURLS} : {})}
            {...(mineCards ? {unfurls: MINE_UNFURLS} : {})}
            {...(mine ? {reactions: MINE_REACTIONS, pins: MINE_PINS} : {})}
            {...(otherCards ? {approvalGates: OTHER_CARD_GATES} : {})}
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
    </PhoneExpressions.Provider>
  );
}

// 초안은 MMKV 라 실행을 넘어 남는다 — 매 실행 첫 렌더 전에 지운다.
function useState0(): void {
  React.useState(() => {
    clearDraft(DRAFT_KEY);
    return null;
  });
}
