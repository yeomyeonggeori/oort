import {listAddableHostedTeamAgents, listHostedConnections} from '@momo/core/features/hostedAgents/api';
import {HOSTED_AGENT_SCOPES} from '@momo/core/features/hostedAgents/model';
import {ApiError, authedRequest, fetchRoster, type Member, type RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';

import {SessionProvider} from '../src/session/useSession';
import {ChannelMemberAddSheet} from '../src/shell/ChannelMemberAddSheet';

// 바깥 에이전트를 채널에 앉히기(ADR-0162 증보 20, #8092). 누르는 것이 그 채널의 허락이라, 누르기 전에는 무엇을 읽게 되는지, 누른 뒤에는
// 서버의 답(`hostedApproval`)이 선다. 웹 `AddChannelMemberDialog.seats.test.tsx` 와 같은 갈래를 시트 전체로 잰다.

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchRoster: jest.fn(),
  authedRequest: jest.fn(),
}));
jest.mock('@momo/core/features/hostedAgents/api', () => ({
  ...jest.requireActual('@momo/core/features/hostedAgents/api'),
  listHostedConnections: jest.fn(),
  listAddableHostedTeamAgents: jest.fn(),
}));
const roster = fetchRoster as jest.Mock;
const post = authedRequest as jest.Mock;
const connections = listHostedConnections as jest.Mock;
const addable = listAddableHostedTeamAgents as jest.Mock;

const WS = '00000000-0000-7000-8000-000000000001';
const CH = '00000000-0000-7000-8000-000000000201';
const ME = '00000000-0000-7000-8000-000000000101';
const MUSE = '00000000-0000-7000-8000-000000000401';
const FIVE = ['agent:port:connect', 'agent:inbox:read', 'messages:write', 'agent:jobs:read', 'agent:runs:callback'];

const member = (id: string, over: Partial<RosterMember>): RosterMember => ({
  id, workspaceId: WS, kind: 'human', status: 'active', displayName: '정하윤', handle: 'hayun', role: 'owner',
  channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
});
const muse = (over: Partial<RosterMember> = {}) =>
  member(MUSE, {
    kind: 'agent', displayName: '뮤즈', handle: 'muse', role: undefined, channelIds: [], channelCount: 0,
    executionPlace: 'external_connection', classification: 'team', classificationStatus: 'classified', ownerHumanId: ME, ...over,
  });
const connected = (approvedScopes: readonly string[], status = 'active') => ({
  connections: [{
    id: '00000000-0000-7000-8000-000000000301', agentMemberId: MUSE, status, authMode: 'static_bearer', audience: '/v1/mcp/agent-port',
    approvedChannelIds: [], approvedScopes, createdAtMs: 1, updatedAtMs: 1,
  }],
});
const addableOk = (channel: Record<string, unknown> = {}) => ({
  kind: 'ok',
  data: {
    channel: {
      channelId: CH, channelName: '배송', kind: 'public', browseListed: true, memberCount: 2, hasGuests: false, isConfidential: false,
      archived: false, eligibleForQuickAdd: true, ineligibleReason: null, ...channel,
    },
    maxApprovedChannels: 50, candidates: [],
  },
});
/** 서버가 앉힌 뒤의 답. 그 뒤의 명부에는 그 에이전트가 채널에 있다. */
const seats = (hostedApproval?: unknown) => async () => {
  roster.mockResolvedValue([member(ME, {}), muse({channelIds: [CH], channelCount: 1})]);
  const membership = {id: 'm1', workspaceId: WS, channelId: CH, memberId: MUSE, role: 'member', joinedAtMs: 1};
  return {json: () => ({membership, hostedApproval})};
};

let client: QueryClient;
beforeEach(() => {
  roster.mockReset().mockResolvedValue([member(ME, {}), muse()]);
  post.mockReset();
  connections.mockReset().mockResolvedValue(connected(HOSTED_AGENT_SCOPES));
  addable.mockReset().mockResolvedValue(addableOk());
});
afterEach(() => {
  cleanup();
  client.clear();
});

const self = {id: ME, workspaceId: WS, kind: 'human', displayName: '정하윤', handle: 'hayun'} as Member;
const app = (sheet: React.ReactNode) => (
  <QueryClientProvider client={client}>
    <SessionProvider member={self}>{sheet}</SessionProvider>
  </QueryClientProvider>
);
const sheet = (initialTab: 'people' | 'agents', onClose = jest.fn()) => (
  <ChannelMemberAddSheet target={{id: CH, name: '배송', kind: 'public', afterCreate: false, initialTab}} onClose={onClose} />
);
function open(initialTab: 'people' | 'agents', onClose = jest.fn()) {
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
  render(app(sheet(initialTab, onClose)));
  return onClose;
}
const line = () => screen.getByTestId('outside-seat-line-muse').props.children;
const settle = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
const NO_GUESS = /지난 대화까지|이어진 답만/;

it('두 사람의 뮤즈는 사람 · 에이전트 두 칸 모두에서 주인으로 갈린다. 사람의 줄은 지금 그대로다 (#8092)', async () => {
  const PARK = '00000000-0000-7000-8000-000000000102';
  roster.mockResolvedValue([
    member(ME, {}), member(PARK, {displayName: '박도윤', handle: 'doyun', channelIds: []}),
    muse({handle: 'hayun-muse'}), muse({id: '00000000-0000-7000-8000-000000000402', handle: 'doyun-muse', ownerHumanId: PARK}),
  ]);
  const [hers] = connected(HOSTED_AGENT_SCOPES).connections;
  connections.mockResolvedValue({connections: [hers, {...hers, id: '00000000-0000-7000-8000-000000000302', agentMemberId: '00000000-0000-7000-8000-000000000402'}]});
  open('people');
  const row = await screen.findByTestId('channel-member-add-person-doyun-muse');
  expect(row).toHaveTextContent(/@doyun-muse · 에이전트 · 박도윤/);
  expect(row.props.accessibilityLabel).toContain('뮤즈, @doyun-muse, 에이전트, 박도윤');
  expect(screen.getByTestId('channel-member-add-person-hayun-muse')).toHaveTextContent(/@hayun-muse · 에이전트 · 정하윤/);
  expect(screen.getByTestId('channel-member-add-person-doyun')).toHaveTextContent(/@doyun · 사람/);
  screen.unmount();
  open('agents');
  expect(await screen.findByTestId('outside-seat-owner-doyun-muse')).toHaveTextContent('@doyun-muse · 박도윤');
});

describe('에이전트 칸 (#8092)', () => {
  it('누르기 전에 무엇을 읽게 되는지 말하고, 앉힌 뒤에는 들어왔다고 말하며, 명부를 다시 읽어도 제자리에 남는다', async () => {
    post.mockImplementation(seats({approved: true, effectiveReadTier: 'history'}));
    open('agents');
    const add = await screen.findByTestId('outside-seat-add-muse');
    expect(within(screen.getByTestId('quick-add-team-section')).getByRole('header')).toHaveTextContent('팀 에이전트 1');
    expect(line()).toBe('#배송의 지난 대화까지 읽어요');

    fireEvent.press(add);
    expect(await screen.findByTestId('outside-seat-go-muse')).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(`/v1/workspaces/${WS}/channels/${CH}/members`, {
      method: 'POST',
      body: JSON.stringify({memberId: MUSE, role: 'member'}),
    });
    await waitFor(() => expect(roster.mock.calls.length).toBeGreaterThan(1));
    await settle();
    expect(line()).toBe('#배송에 들어왔어요');
    expect(screen.queryByTestId('outside-seat-add-muse')).toBeNull();
  });

  it.each([
    ['서버가 허락하지 않았다', {approved: false, reason: 'channel_not_eligible'}],
    ['답에 칸이 없는 옛 서버', undefined],
  ])('%s: 앉기는 했고, 처음 부를 때 묻는다고 말한다', async (_what, hostedApproval) => {
    post.mockImplementation(seats(hostedApproval));
    open('agents');
    fireEvent.press(await screen.findByTestId('outside-seat-add-muse'));
    await screen.findByTestId('outside-seat-go-muse');
    expect(line()).toBe('처음 부를 때 한 번 물어요');
    expect(screen.queryByText('#배송에 들어왔어요')).toBeNull();
  });

  it('지난 대화 읽기가 없는 연결은 부른 글과 이어진 답만이다', async () => {
    connections.mockResolvedValue(connected(FIVE));
    open('agents');
    await screen.findByTestId('outside-seat-add-muse');
    expect(line()).toBe('부른 글과 이어진 답만 읽어요');
  });

  it('아직 들어오지 않은 연결은 서지 않는다', async () => {
    connections.mockResolvedValue(connected(HOSTED_AGENT_SCOPES, 'pairing_pending'));
    open('agents');
    expect(await screen.findByTestId('quick-add-empty')).toBeTruthy();
    expect(screen.queryByTestId('outside-seat-card-muse')).toBeNull();
  });

  it('시트를 닫은 사이에 들어온 에이전트는 다시 열면 바로 선다: 조금 전에 읽은 연결 목록을 믿지 않는다', async () => {
    connections.mockResolvedValue(connected(HOSTED_AGENT_SCOPES, 'pairing_pending'));
    client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: 30_000}}});
    render(app(sheet('agents')));
    await screen.findByTestId('quick-add-empty');
    screen.rerender(app(null));
    connections.mockResolvedValue(connected(HOSTED_AGENT_SCOPES));
    screen.rerender(app(sheet('agents')));
    await screen.findByTestId('outside-seat-add-muse');
    expect(line()).toBe('#배송의 지난 대화까지 읽어요');
  });

  it('연결을 읽지 못했으면 읽는 범위를 짐작해 적지 않고, 넣기는 막지 않는다', async () => {
    connections.mockRejectedValue(new ApiError(503, 'down'));
    post.mockImplementation(seats({approved: true}));
    open('agents');
    const add = await screen.findByTestId('outside-seat-add-muse');
    expect(line()).toBe('읽을 수 있는 범위를 확인하지 못했어요');
    expect(screen.queryByText(NO_GUESS)).toBeNull();
    fireEvent.press(add);
    await screen.findByTestId('outside-seat-go-muse');
    expect(line()).toBe('#배송에 들어왔어요');
  });

  it('거절되면 까닭이 그 줄에 서고, 읽는 범위도 단추도 그대로다', async () => {
    post.mockRejectedValue(new ApiError(403, 'workspace owner or admin role required'));
    open('agents');
    fireEvent.press(await screen.findByTestId('outside-seat-add-muse'));
    const refused = await screen.findByTestId('outside-seat-error-muse');
    expect(refused.props.accessibilityRole).toBe('alert');
    expect(refused.props.children).not.toBe('');
    expect(line()).toBe('#배송의 지난 대화까지 읽어요');
    expect(screen.getByTestId('outside-seat-add-muse').props.accessibilityState?.disabled).toBeFalsy();
  });

  it('「대화로」는 시트를 닫는다', async () => {
    post.mockImplementation(seats({approved: true}));
    const closed = open('agents');
    fireEvent.press(await screen.findByTestId('outside-seat-add-muse'));
    fireEvent.press(await screen.findByTestId('outside-seat-go-muse'));
    await waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['게스트가 있는 채널', addableOk({hasGuests: true, eligibleForQuickAdd: false, ineligibleReason: 'has_guests'}), 'quick-add-restricted-banner'],
    ['바로 추가를 모르는 서버', {kind: 'unsupported'}, 'quick-add-server-unsupported'],
    ['목록을 못 읽음', {kind: 'failed', status: 503}, 'quick-add-team-failed'],
  ])('%s: 바로 넣을 수 없다는 안내 곁에 넣는 단추를 세우지 않는다', async (_what, answer, notice) => {
    addable.mockResolvedValue(answer);
    open('agents');
    expect(await screen.findByTestId(notice)).toBeTruthy();
    await settle();
    expect(screen.queryByTestId('outside-seat-card-muse')).toBeNull();
  });
});

describe('사람 칸 (#8092)', () => {
  const row = () => screen.getByTestId('channel-member-add-person-muse');

  it('보조 줄 다음에 같은 한 줄이 서고 낭독에도 실리며, 앉힌 뒤에는 서버의 답을 말한다', async () => {
    post.mockImplementation(seats({approved: true}));
    open('people');
    expect(await screen.findByText('@muse · 에이전트 · 정하윤\n#배송의 지난 대화까지 읽어요')).toBeTruthy();
    expect(row().props.accessibilityLabel).toBe('뮤즈, @muse, 에이전트, 정하윤, #배송의 지난 대화까지 읽어요');
    fireEvent.press(row());
    expect(await screen.findByText('@muse · 에이전트 · 정하윤\n#배송에 들어왔어요')).toBeTruthy();
    expect(row().props.accessibilityLabel).toBe('뮤즈, @muse, 에이전트, 정하윤, #배송에 들어왔어요, 멤버');
  });

  it('연결을 읽는 동안에는 빈 줄이 자리를 지키고 넣지 않는다', async () => {
    let answer: (value: unknown) => void = () => undefined;
    connections.mockReturnValue(new Promise(resolve => (answer = resolve)));
    open('people');
    expect(await screen.findByText('@muse · 에이전트 · 정하윤\n\u00a0')).toBeTruthy();
    fireEvent.press(row());
    await settle();
    expect(post).not.toHaveBeenCalled();
    await act(async () => answer(connected(HOSTED_AGENT_SCOPES)));
    expect(await screen.findByText('@muse · 에이전트 · 정하윤\n#배송의 지난 대화까지 읽어요')).toBeTruthy();
  });

  it.each([
    ['이미 채널에 있는 에이전트', [member(ME, {}), muse({channelIds: [CH]})], 1, '@muse · 에이전트 · 정하윤'],
    ['서버가 돌리는 에이전트', [member(ME, {}), muse({executionPlace: 'same_server'})], 0, '@muse · 에이전트'],
    ['관리자가 아님', [member(ME, {role: 'member'}), muse()], 0, '@muse · 에이전트 · 정하윤'],
  ])('%s: 줄에 더하는 말이 없다', async (_what, members, reads, detail) => {
    roster.mockResolvedValue(members);
    open('people');
    expect(await screen.findByText(detail)).toBeTruthy();
    await settle();
    expect(screen.queryByText(NO_GUESS)).toBeNull();
    expect(connections).toHaveBeenCalledTimes(reads);
  });
});
