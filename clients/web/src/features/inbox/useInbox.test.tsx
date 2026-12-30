// @vitest-environment jsdom
import type {ReactNode} from 'react';
import {act, cleanup, renderHook} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {AgentRunProgress} from '@momo/core/lib/api';
import {LocaleProvider} from '@/i18n/LocaleProvider';
import {koreanLocale} from '@/testing/koLocale';
import {useAgentFeed, useFeedContext, useNeedsAction} from './useInbox';
import {decidableApprovals} from './useNeedsMe';

const data = vi.hoisted(() => ({
  approval: {id: 'approval', workspaceId: 'workspace', runId: 'run', channelId: 'channel', requestedBy: 'agent', actionType: 'tool_call', status: 'approved' as const},
  groups: {channels: [{id: 'channel', name: '실험실'}], dms: []},
  directory: {members: [], byId: new Map()},
  progress: new Map<string, readonly AgentRunProgress[]>(),
  listeners: new Set<() => void>(),
}));
vi.mock('../agents/agentRunProgressStore', () => ({
  runProgressSnapshot: () => data.progress,
  subscribeRunProgress: (listener: () => void) => {
    data.listeners.add(listener);
    return () => data.listeners.delete(listener);
  },
}));
vi.mock('@/app/session', () => ({useSession: () => ({workspaceId: 'workspace', session: {member: {id: 'human'}}})}));
vi.mock('./actorNames', () => ({actorNamesIn: () => ({name: '달무리봇', isAgent: true})}));
vi.mock('@/features/workspace/useWorkspace', () => ({
  useChannels: () => ({groups: data.groups}),
  useDirectory: () => ({directory: data.directory}),
  channelLabel: () => '실험실',
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({invalidateQueries: vi.fn()}),
  // 결정 직후 대기 페이지에 남아 있는 기록도 같은 상태로 읽어야 해요.
  useQuery: () => ({data: [data.approval]}),
  useQueries: ({queries, combine}: {queries: {queryKey: string[]}[]; combine: (rows: unknown[]) => unknown}) => combine(queries.map(({queryKey}) => ({
    data: queryKey[0] === 'approvals' && queryKey[2] === 'approved' ? [data.approval] : [],
    dataUpdatedAt: 0,
  }))),
}));
beforeEach(() => { data.progress = new Map(); });
afterEach(cleanup);

it.each(['needs-action', 'agent'] as const)('%s는 타임라인 진행 입력의 변경을 인박스 상태에 반영한다', async (feed) => {
  const useFeed = feed === 'agent' ? useAgentFeed : useNeedsAction;
  const ko = await koreanLocale();
  const wrapper = ({children}: {children: ReactNode}) => <LocaleProvider locale={ko}>{children}</LocaleProvider>;
  const {result} = renderHook(() => useFeed(true), {wrapper});
  const outcome = () => result.current.items.find(item => item.key === 'approval:approval')?.outcome;
  // 실행 소식이 아직 없다: 「실행 중」이라고 말하지 않는다(#8126).
  expect(outcome()).toBe('승인함');
  for (const [phase, endReason, word] of [
    ['running', undefined, '실행 중'],
    ['succeeded', undefined, '끝'],
    ['failed', 'agent_error', '실패'],
    ['timed_out', 'approval_expired', '만료'],
  ] as const) {
    const run: AgentRunProgress = {
      id: 'run', channelId: 'channel', agentMemberId: 'agent', status: phase,
      phase, endReason, leaseState: 'none', stepCount: 0, ahead: [], createdAtMs: 0, updatedAtMs: 0,
    };
    act(() => {
      data.progress = new Map([['channel', [run]]]);
      data.listeners.forEach(listener => listener());
    });
    expect(outcome()).toBe(word);
  }
});

// 남이 답할 부르기 요청은 내 인박스의 줄도 배지도 되지 않는다(#8126). 원장은 방의 모든 대기 승인을 주기 때문이다.
it.each([['human', 1], ['someone-else', 0]])('에이전트를 부르는 요청은 답할 사람(%s)에게만 줄이 된다', async (target, count) => {
  const ko = await koreanLocale();
  const wrapper = ({children}: {children: ReactNode}) => <LocaleProvider locale={ko}>{children}</LocaleProvider>;
  const before = data.approval;
  data.approval = {...before, actionType: 'workspace_action', status: 'pending', workspaceActionId: 'dm.agent.admit', pinnedTargetId: target} as never;
  try {
    const {result} = renderHook(() => useNeedsAction(true), {wrapper});
    expect(result.current.items).toHaveLength(count);
    expect(decidableApprovals(result.current.items)).toHaveLength(count);
  } finally {
    data.approval = before;
  }
});

// 출처 줄의 장소(#5696): 내 채널 목록에 있는 채널만 그 목록으로 이름을 짓고, 없으면 서버가 준 채널 사실만 쓴다.
it('placeFor는 내 채널 목록에 있으면 그 채널로, 없으면 서버가 준 채널 사실로만 장소를 짓는다', () => {
  const {result} = renderHook(() => useFeedContext());
  const {placeFor} = result.current;
  expect(placeFor('channel')).toEqual({kind: 'channel', name: '실험실'});
  expect(placeFor('gone')).toEqual({kind: 'channel', name: null});
  expect(placeFor('gone', {name: '비공개방', kind: 'private'})).toEqual({kind: 'channel', name: '비공개방'});
  expect(placeFor('gone', {name: null, kind: 'dm'})).toEqual({kind: 'dm', names: []});
  // 목록에 있는 채널이면 서버가 준 이름보다 내 목록이 이긴다.
  expect(placeFor('channel', {name: '서버가 준 이름', kind: 'public'})).toEqual({kind: 'channel', name: '실험실'});
});
