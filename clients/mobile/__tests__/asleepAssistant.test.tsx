import {agentRunProgressFromWire, type AgentRunProgress, type RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Linking} from 'react-native';
import '../src/boot/polyfills';
import '../src/boot/coreHost';
import {AsleepAssistants} from '../src/features/agents/AsleepAssistant';
import {CONFIRM_GUARD_MS} from '../src/features/inbox/ApprovalDecision';

// #8092: 내 글 아래의 「지금은 자고 있어요」. 판정은 서버의 것이고(코어 `runAsleep`), 폰은 그것을 그리고 거두는 길만 낸다.

const mockCancel = jest.fn();
jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({workspaceId: 'ws', member: {id: 'me'}}),
}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  cancelAgentRun: (...args: unknown[]) => mockCancel(...args),
}));

const ME = '00000000-0000-7000-8000-000000000101';
const BOT = '00000000-0000-7000-8000-0000000000a1';
const RUN = '00000000-0000-7000-8000-0000000000f1';
const run = (over: Record<string, unknown> = {}): AgentRunProgress =>
  agentRunProgressFromWire({
    id: RUN, channelId: BOT, agentMemberId: BOT, triggerMessageId: BOT, status: 'queued', phase: 'queued', leaseState: 'none',
    stepCount: 0, createdAtMs: 1, updatedAtMs: 1, ...over,
  });
const show = (runs: AgentRunProgress[], {alone = false, viewer = ME} = {}) => (
  <AsleepAssistants
    runs={runs}
    directory={makeDirectory([{id: BOT, kind: 'agent', displayName: '뮤즈', handle: 'muse', product: 'muse', ownerHumanId: ME, channelIds: []}] as unknown as RosterMember[])}
    viewerId={viewer}
    alone={alone}
  />
);
const line = () => screen.queryByTestId(`assistant-asleep-${RUN}`);

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  mockCancel.mockReset();
});

it('서버가 말한 부름에만 서고, 받으면 말없이 사라진다. 여럿이 있는 곳에서는 누구인지 부른다', () => {
  const view = render(show([run()]));
  expect(line()).toBeNull();
  view.rerender(show([run({asleepAtMs: 5})]));
  expect(line()).toBeNull();
  view.rerender(show([run({asleep: true})]));
  expect(screen.getByText('뮤즈는 지금 자고 있어요')).toBeTruthy();
  view.rerender(show([run({asleep: true})], {alone: true}));
  expect(screen.getByText('지금은 자고 있어요')).toBeTruthy();
  view.rerender(show([run({asleep: true, status: 'running', phase: 'claimed', leaseState: 'live'})]));
  expect(line()).toBeNull();
});

it('여는 단추는 주인에게만 서고, 누르면 그 비서를 연다', () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
  const view = render(show([run({asleep: true})], {viewer: BOT}));
  expect(screen.queryByTestId(`assistant-asleep-open-${RUN}`)).toBeNull();
  view.rerender(show([run({asleep: true})]));
  fireEvent.press(screen.getByTestId(`assistant-asleep-open-${RUN}`));
  expect(open).toHaveBeenCalledWith(expect.stringMatching(/^https:/));
});

it('「부르기 취소」는 한 번 묻고 지금 있는 취소 길로 가며, 거둔 뒤에는 자고 있다고 하지 않는다', async () => {
  mockCancel.mockResolvedValue({runId: RUN, status: 'cancelled', linkedWorkSessionIds: [], workSessionsTerminated: false});
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  render(show([run({asleep: true})]));
  fireEvent.press(screen.getByText('부르기 취소'));
  expect(mockCancel).not.toHaveBeenCalled();
  now.mockReturnValue(1_000_000 + CONFIRM_GUARD_MS + 1);
  await act(async () => void fireEvent.press(screen.getAllByText('부르기 취소').at(-1)!));
  await waitFor(() => expect(mockCancel).toHaveBeenCalledWith('ws', RUN));
  await waitFor(() => expect(screen.queryByText('뮤즈는 지금 자고 있어요')).toBeNull());
});
