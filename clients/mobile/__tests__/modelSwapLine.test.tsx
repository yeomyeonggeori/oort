import type {Member, Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {MessageRow} from '../src/features/conversation/MessageRow';
import {SessionProvider} from '../src/session/useSession';

// 다른 모델이나 다른 회사가 답한 글의 한 줄 — 폰 (#8099). 문장은 코어(`modelSwap.test.ts`)가 정하고, 여기서는 행에 이어졌는지를 본다.

const WS = '22222222-2222-4222-8222-222222222222';
const SELF = '11111111-1111-4111-8111-111111111111';
const AGENT = 'cccccccc-1111-4111-8111-cccccccccc03';
const ME: Member = {id: SELF, workspaceId: WS, kind: 'human', displayName: '한지후', handle: 'jihu'};
const person = (id: string, kind: 'human' | 'agent', displayName: string) =>
  ({id, workspaceId: WS, kind, status: 'active', displayName, handle: id, channelCount: 1, channelIds: ['c'], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as RosterMember;
const DIRECTORY = makeDirectory([person(SELF, 'human', '한지후'), person(AGENT, 'agent', '코메토')]);
const SWAP = {
  asked: 'claude-fable-5-2', asked_label: 'Claude Fable 5.2', asked_company: 'Anthropic (Claude)',
  answered: 'claude-opus-5-6', answered_label: 'Claude Opus 5.6', answered_company: 'Anthropic (Claude)', reason: 'model_busy',
};

function row(props: Record<string, unknown>, author = AGENT) {
  const message = {
    id: '0199aa11-2222-7000-8000-0000000004b1', channelId: 'c', seq: 10, hlcTs: 10, hlcCount: 0, authorMemberId: author,
    type: 'text', body: '다 봤어요.', state: 'sent', createdAtMs: 1_760_000_000_000, props,
  } as unknown as Message;
  render(
    <QueryClientProvider client={new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}})}>
      <SessionProvider member={ME}>
        <MessageRow message={message} startsGroup directory={DIRECTORY} chips={[]} nowMs={1_760_000_000_000} approvalsProvided />
      </SessionProvider>
    </QueryClientProvider>,
  );
}
afterEach(cleanup);

it('답 아래에 한 줄이 서고 행의 낭독에도 실린다', () => {
  row({model_swap: SWAP});
  const said = 'Fable 5.2가 지금 바빠서 Opus 5.6이 답했어요';
  expect(screen.getByTestId('model-swap-line')).toHaveTextContent(said);
  expect(screen.getByTestId('message-row').props.accessibilityLabel).toContain(said);
});

it('모르는 까닭이 와도 줄은 선다', () => {
  row({model_swap: {...SWAP, reason: 'something_new'}});
  expect(screen.getByTestId('model-swap-line')).toHaveTextContent('Fable 5.2 대신 Opus 5.6이 답했어요');
});

it('회사만 바뀐 답도 말한다', () => {
  row({model_swap: {...SWAP, asked: SWAP.answered, asked_label: SWAP.answered_label, answered_company: 'OpenAI', reason: 'key_changed'}});
  expect(screen.getByTestId('model-swap-line')).toHaveTextContent('이 답은 OpenAI로 보냈어요');
});

it('바뀐 것이 없는 답에는 없다', () => {
  row({});
  expect(screen.queryByTestId('model-swap-line')).toBeNull();
});

it('사람이 쓴 글에는 없다', () => {
  row({model_swap: SWAP}, SELF);
  expect(screen.queryByTestId('model-swap-line')).toBeNull();
});
