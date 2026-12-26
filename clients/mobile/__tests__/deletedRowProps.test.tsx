import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, render} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {MessageRow} from '../src/features/conversation/MessageRow';

// 지운 글의 `props`를 서버가 닫힌 목록만 남기고 비운다 (ADR-0241 D7 ①, #8175. 서버의 목록은 `kept_props.rs`). 지운 줄이 그
// 칸을 읽어 그리는 것이 있으면, 비운 뒤에 다시 읽은 화면과 지운 순간의 화면이 달라진다.

const SELF = '11111111-1111-4111-8111-111111111111';
const AGENT = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE_MS = 1_700_000_000_000;
const WORDS = '누군가 적은 말';

const member = (id: string, displayName: string, kind: 'human' | 'agent') =>
  ({
    id,
    workspaceId: 'ws',
    kind,
    status: 'active',
    displayName,
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  }) as RosterMember;
const DIRECTORY = makeDirectory([
  member(SELF, '한지후', 'human'),
  member(AGENT, '김인턴', 'agent'),
]);

const CARDS: [string, Message['type'], Record<string, unknown>, Record<string, unknown>][] = [
  [
    '완료 리포트',
    'text',
    {kind: 'completion_report', title: WORDS, summary: WORDS, bullets: [WORDS]},
    {},
  ],
  [
    '승인 카드',
    'approval_request',
    {
      approval_id: SELF,
      action: {id: 'channel.create', rows: [{label: '이름', value: WORDS}]},
      summary: WORDS,
    },
    {},
  ],
  ['도구 카드', 'tool_call', {tool_name: WORDS, arguments: {text: WORDS}, output: WORDS}, {}],
  ['쓰던 답', 'text', {'momo.stream': {streaming: true, rev: 3}}, {}],
  [
    '부른 말이 붙은 답',
    'text',
    {
      source: 'agent_worker.final_text.v0',
      source_attribution: {member_id: SELF, excerpt: WORDS},
    },
    {source: 'agent_worker.final_text.v0'},
  ],
  ['허들 기록', 'system', {kind: 'huddle', state: 'ended', participant_ids: [SELF]}, {kind: 'huddle'}],
  ['부른 글', 'text', {mention_member_ids: [AGENT], apps: [WORDS]}, {mention_member_ids: [AGENT]}],
];

function row(
  type: Message['type'],
  props: Record<string, unknown>,
  state: Message['state'],
): React.JSX.Element {
  const message = {
    id: 'msg-1',
    channelId: 'ch',
    seq: 7,
    hlcTs: 7,
    hlcCount: 0,
    authorMemberId: AGENT,
    type,
    state,
    props,
    createdAtMs: BASE_MS,
    ...(state === 'deleted' ? {deletedAtMs: BASE_MS + 1} : {body: '본문'}),
  } as Message;
  return (
    <MessageRow
      message={message}
      startsGroup
      directory={DIRECTORY}
      chips={[]}
      nowMs={BASE_MS}
      key={JSON.stringify(props)}
    />
  );
}

/** 같은 글을 앞의 `props`로, 다음에는 남은 `props`로 처음부터 그린 두 화면. */
function drawnTwice(
  type: Message['type'],
  before: Record<string, unknown>,
  kept: Record<string, unknown>,
  state: Message['state'],
): [string, string] {
  const {toJSON, rerender} = render(row(type, before, state));
  const first = JSON.stringify(toJSON());
  rerender(row(type, kept, state));
  return [first, JSON.stringify(toJSON())];
}

afterEach(cleanup);

describe('지운 글은 props가 비어도 그대로 그려진다 (#8175)', () => {
  it.each(CARDS)('%s', (_name, type, before, kept) => {
    const [first, second] = drawnTwice(type, before, kept, 'deleted');
    expect(first).toContain('삭제된 메시지');
    expect(first).not.toContain(WORDS);
    expect(second).toBe(first);
  });

  it('지우기 전에는 그 칸을 읽는다 (대조)', () => {
    const [, type, before, kept] = CARDS[0];
    const [first, second] = drawnTwice(type, before, kept, 'sent');
    expect(second).not.toBe(first);
  });
});
