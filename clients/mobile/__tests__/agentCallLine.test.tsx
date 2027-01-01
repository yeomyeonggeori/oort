import '../src/boot/polyfills';
import type {Approval, Message, RosterMember} from '@momo/core/lib/api';
import {askDmAgentAgain} from '@momo/core/lib/api';
import {decideApproval} from '@momo/core/features/timeline/approvalDecision';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {approvalWaits, workspaceApprovalWaits, type ApprovalReceipt} from '../src/features/conversation/approvalGate';
import {startGroupAfterSystemLine} from '../src/features/conversation/systemLineRows';
import {Timeline} from '../src/features/conversation/Timeline';
import {SessionProvider} from '../src/session/useSession';

// =============================================================================
// 폰 대화의 에이전트 부르기 줄 (#8126, ADR-0217, 웹 `Timeline.agentCall.test.tsx`의 짝). 진짜 `Timeline`을 그려 상자가 없고, 부른 사람에게는
// 누를 것이 없고, 허락할 사람만 두 단추를 받고, 「다시 요청」이 서는 때를 잰다. 문장의 표는 코어 시험이 잰다.
// =============================================================================

jest.mock('@momo/core/lib/api', () => ({...jest.requireActual('@momo/core/lib/api'), askDmAgentAgain: jest.fn()}));
jest.mock('@momo/core/features/timeline/approvalDecision', () => ({
  ...jest.requireActual('@momo/core/features/timeline/approvalDecision'),
  decideApproval: jest.fn(),
}));

const again = jest.mocked(askDmAgentAgain);
const decide = jest.mocked(decideApproval);
const [CALLER, ASKED, THIRD, COM] = ['caller', 'asked', 'third', 'com'] as const;
const ADMISSION = '0199dddd-0000-7000-8000-000000000001';
const HOUR = 3_600_000;

const member = (id: string, displayName: string, kind: 'human' | 'agent' = 'human') =>
  ({id, workspaceId: 'ws', kind, status: 'active', displayName, handle: id, channelCount: 1, channelIds: ['ch'], capabilities: [], createdAtMs: 0, updatedAtMs: 0}) as RosterMember;
const DIRECTORY = makeDirectory([member(CALLER, '정하윤'), member(ASKED, '윤서'), member(THIRD, '문태경'), member(COM, '코메토', 'agent')]);

let seq = 0;
const row = (over: Partial<Message> = {}): Message => {
  seq += 1;
  return {id: `m${seq}`, channelId: 'ch', seq, hlcTs: seq, hlcCount: 0, authorMemberId: CALLER, type: 'text', body: `글 ${seq}`, state: 'sent', createdAtMs: 1_700_000_000_000 + seq * 1000, ...over};
};
const card = ({target = ASKED as string, status = 'pending', admission = ADMISSION as string | null} = {}): Message =>
  row({
    type: 'approval_request',
    body: '코메토 들이기 허락을 기다려요',
    props: {
      approval_id: `ap-${target}`, run_id: 'run-held', action_type: 'workspace_action', status, title: '에이전트를 이 대화에 들이기', summary: '모두 허락하면 들어와요.',
      expires_at_ms: Date.now() + (status === 'expired' ? -HOUR : HOUR), origin: 'dm_agent_admission', target_member_id: target, decision_mode: 'open',
      ...(admission === null ? {} : {dm_admission_id: admission, agent_member_id: COM, requested_by: CALLER, waiting_member_ids: [target]}),
      action: {id: 'dm.agent.admit', required_role: 'dm_participant', target_member_id: target, rows: [{label: '에이전트', value: '코메토 (@com)'}]},
    },
  });

const settled = jest.fn();
const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
function tree(viewer: string, messages: Message[], over: {offline?: boolean; receipts?: ReadonlyMap<string, ApprovalReceipt>} = {}) {
  return (
    <QueryClientProvider client={client}>
      <SessionProvider member={{id: viewer, workspaceId: 'ws', kind: 'human', displayName: '나', handle: 'me'} as never}>
        <Timeline messages={messages} directory={DIRECTORY} status="ready" myMemberId={viewer} channelKind="dm" nowMs={Date.now()} approvalOffline={over.offline} approvalReceipts={over.receipts} approvalsProvided onApprovalSettled={settled} />
      </SessionProvider>
    </QueryClientProvider>
  );
}
const draw = (...args: Parameters<typeof tree>) => render(tree(...args));
const said = () => screen.queryAllByTestId('agent-call-text').map(node => [node.props.children].flat(3).map(part => (typeof part === 'string' ? part : (part as React.ReactElement<{children: string}>).props.children)).join(''));
const buttons = () => within(screen.getByTestId('agent-call-line')).queryAllByRole('button');
const flat = (node: {props: {style?: unknown}}) => (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, number | string>;
/** 상자의 어떤 조각도 없다. */
const noBox = () => {
  for (const testID of ['agent-card', 'request-bundle-card', 'request-bundle-details-toggle']) expect(screen.queryByTestId(testID)).toBeNull();
  expect(screen.queryByText(/자세히|외 \d+건|남음|열어서 결정|승인 필요/)).toBeNull();
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it('부른 사람에게는 한 줄뿐이고 누를 것이 없다', () => {
  draw(CALLER, [row(), card()]);
  expect(said()).toEqual(['코메토를 불렀어요 · 윤서 님의 승인을 기다려요']);
  expect(buttons()).toHaveLength(0);
  noBox();
});

it('허락할 사람만 거부 · 승인을 받고, 두 단추는 44다. 누르면 그 승인의 결정이 나가고 영수증이 오면 줄이 바뀐다', async () => {
  const messages = [row(), card()];
  decide.mockResolvedValue({kind: 'committed', status: 'approved'} as never);
  const {rerender} = draw(ASKED, messages);
  expect(said()).toEqual(['정하윤 님이 코메토를 부르고 싶어 해요']);
  expect(screen.getByTestId('agent-call-scope').props.children).toBe('들어온 뒤의 글과 부른 글 하나만 봐요. 언제든 내보낼 수 있어요.');
  expect(buttons().map(node => node.props.accessibilityLabel)).toEqual(['코메토를 들여도 될까요? 거부', '코메토를 들여도 될까요? 승인']);
  for (const node of buttons()) expect(Number(flat(node).minHeight)).toBeGreaterThanOrEqual(44);
  noBox();
  await act(async () => {
    fireEvent.press(screen.getByTestId('agent-call-approve'));
  });
  expect(decide.mock.calls[0]?.slice(0, 3)).toEqual(['ws', 'ap-asked', true]);
  expect(settled).toHaveBeenCalledWith('ap-asked', expect.objectContaining({status: 'approved'}));
  rerender(tree(ASKED, messages, {receipts: new Map([['ap-asked', {note: '', status: 'approved'}]])}));
  expect(said()).toEqual(['코메토가 들어왔어요']);
  expect(buttons()).toHaveLength(0);
});

it.each([
  ['거부 · 부른 사람', CALLER, {status: 'rejected'}, '윤서 님이 코메토 부르기를 거부했어요'],
  ['거부 · 허락한 사람', ASKED, {status: 'rejected'}, '코메토 부르기를 거부했어요'],
  ['만료 · 허락할 사람', ASKED, {status: 'expired'}, '코메토 부르기가 시간이 지나 만료됐어요'],
  ['만료 · 부른 사람 · 다시 요청할 길이 없는 옛 서버', CALLER, {status: 'expired', admission: null}, '코메토 부르기에 답이 없어 만료됐어요'],
])('끝난 줄에는 누를 것이 없다: %s', (_when, viewer, over, words) => {
  draw(viewer, [row(), card(over)]);
  expect(said()).toEqual([words]);
  expect(buttons()).toHaveLength(0);
  noBox();
});

it('만료되면 부른 사람만 같은 줄에서 44의 「다시 요청」을 누르고, 보낸 뒤에는 단추가 물러난다', async () => {
  again.mockResolvedValue({} as never);
  draw(CALLER, [row(), card({status: 'expired'})]);
  expect(said()).toEqual(['코메토 부르기에 답이 없어 만료됐어요']);
  const button = screen.getByTestId('agent-call-again');
  expect(Number(flat(button).minHeight)).toBeGreaterThanOrEqual(44);
  await act(async () => {
    fireEvent.press(button);
    fireEvent.press(button);
  });
  expect(again.mock.calls).toEqual([['ws', 'ch', ADMISSION]]);
  expect(screen.queryByTestId('agent-call-again')).toBeNull();
});

it('그룹을 만들 때 보낸 초대 줄과 두 승인 카드는 기다리는 한 줄이다', () => {
  const invitation = row({type: 'system', body: '초대', props: {kind: 'agent_invited', actor_member_id: CALLER, agent_member_id: COM}});
  draw(CALLER, [invitation, card(), card({target: THIRD})]);
  expect(said()).toEqual(['코메토를 불렀어요 · 윤서 님 외 1명의 승인을 기다려요']);
  expect(screen.queryByTestId('system-line')).toBeNull();
  expect(buttons()).toHaveLength(0);
});

it('그룹을 만들 때 부른 에이전트의 승인자는 입장 뒤의 글만 보인다는 안내를 받는다', () => {
  const invitation = row({type: 'system', body: '초대', props: {kind: 'agent_invited', actor_member_id: CALLER, agent_member_id: COM}});
  draw(ASKED, [invitation, card()]);
  expect(screen.getByTestId('agent-call-scope')).toHaveTextContent('들어온 뒤의 글만 봐요. 언제든 내보낼 수 있어요.');
  expect(screen.getByTestId('agent-call-approve')).toBeEnabled();
  expect(screen.queryByTestId('system-line')).toBeNull();
});

it('셋이 하는 대화의 카드 둘은 한 줄이다', () => {
  draw(CALLER, [row(), card(), card({target: THIRD})]);
  expect(said()).toEqual(['코메토를 불렀어요 · 윤서 님 외 1명의 승인을 기다려요']);
});

it('들어온 뒤의 카드와 「들어왔어요」 줄은 한 줄이다', () => {
  const joined = row({type: 'system', body: '코메토가 들어왔어요 · 이후 대화를 봐요', props: {kind: 'dm_agent_membership', event: 'joined', agent_member_id: COM}});
  draw(CALLER, [row(), card({status: 'approved'}), joined, row({authorMemberId: COM})]);
  expect(said()).toEqual(['코메토가 들어왔어요']);
  expect(screen.queryByTestId('system-line')).toBeNull();
});

it('오프라인이면 단추 대신 까닭이 서고, 줄 다음 글은 새 묶음이다', () => {
  const messages = [row(), card()];
  draw(ASKED, messages, {offline: true});
  expect(screen.getByTestId('agent-call-offline')).toBeTruthy();
  expect(buttons()).toHaveLength(0);
  const items = [messages[1]!, row()].map(message => ({kind: 'message', key: message.id, message, startsGroup: false})) as never[];
  expect((startGroupAfterSystemLine(items)[1] as {startsGroup: boolean}).startsGroup).toBe(true);
});

it('아직 들어오지 않은 에이전트는 이 대화에서도 홈에서도 기다리는 일이 아니다', () => {
  const approval = (id: string, over: Partial<Approval> = {}) =>
    ({id, workspaceId: 'ws', runId: `run-${id}`, channelId: 'ch', requestedBy: COM, actionType: 'workspace_action', status: 'pending', ...over}) as Approval;
  const list = [approval('call', {workspaceActionId: 'dm.agent.admit', pinnedTargetId: ASKED}), approval('other')];
  expect(approvalWaits(list, 'ch').map(({runId}) => runId)).toEqual(['run-other']);
  expect(workspaceApprovalWaits(list).map(({runId}) => runId)).toEqual(['run-other']);
});
