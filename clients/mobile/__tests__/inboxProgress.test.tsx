import { act, cleanup, renderHook } from '@testing-library/react-native';
import type { AgentRunProgress } from '@momo/core/lib/api';
import { taskEntry } from '@momo/core/features/inbox/mailbox';
import { formatIsolatedKoreanMessage } from '../src/i18n/useFormatMessage';
import { mailboxRowView } from '../src/features/inbox/inboxRowModel';
import { useAgentFeed, useNeedsAction, useSettledApprovals } from '../src/features/inbox/useInbox';

const mockData = {
  approval: {
    id: 'approval',
    workspaceId: 'workspace',
    runId: 'run',
    channelId: 'channel',
    requestedBy: 'agent',
    actionType: 'tool_call',
    status: 'approved' as const,
  },
  groups: { channels: [{ id: 'channel', name: '실험실' }], dms: [] },
  directory: {
    members: [],
    byId: new Map([
      [
        'agent',
        {
          id: 'agent',
          kind: 'agent',
          displayName: '달무리봇',
          ownerHumanId: 'human',
        },
      ],
    ]),
  },
  progress: new Map<string, readonly AgentRunProgress[]>(),
  listeners: new Set<() => void>(),
};
jest.mock('../src/features/agents/agentRunProgressStore', () => ({
  runProgressSnapshot: () => mockData.progress,
  subscribeRunProgress: (listener: () => void) => {
    mockData.listeners.add(listener);
    return () => mockData.listeners.delete(listener);
  },
}));
jest.mock('../src/session/useSession', () => ({
  useSession: () => ({ workspaceId: 'workspace', member: { id: 'human' } }),
}));
jest.mock('../src/lib/useNow', () => ({ useNow: () => 0 }));
jest.mock('../src/features/workspace/queries', () => ({
  useChannels: () => ({ groups: mockData.groups }),
  useDirectory: () => ({ directory: mockData.directory }),
  channelLabel: () => '실험실',
}));
jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  // 결정 직후 대기 페이지에 남아 있는 기록도 같은 상태로 읽어야 해요.
  useQuery: () => ({ data: [mockData.approval] }),
  useQueries: ({
    queries,
    combine,
  }: {
    queries: { queryKey: string[] }[];
    combine: (rows: unknown[]) => unknown;
  }) =>
    combine(
      queries.map(({ queryKey }) => ({
        data:
          queryKey[0] === 'approvals' && queryKey[2] === 'approved'
            ? [mockData.approval]
            : [],
        dataUpdatedAt: 0,
      })),
    ),
}));
beforeEach(() => {
  mockData.progress = new Map();
});
afterEach(cleanup);

it.each(['needs-action', 'agent'] as const)(
  '%s는 타임라인 진행 입력의 변경을 인박스 상태에 반영한다',
  feed => {
    function useOwnedAgentFeed(enabled: boolean) {
      return useAgentFeed(enabled, 'human');
    }
    const useFeed = feed === 'agent' ? useOwnedAgentFeed : useNeedsAction;
    const { result } = renderHook(() => useFeed(true));
    const outcome = () =>
      result.current.items.find(item => item.key === 'approval:approval')
        ?.outcome;
    // 실행 소식이 아직 없다: 「실행 중」이라고 말하지 않는다(#8126).
    expect(outcome()).toBe('승인함');
    for (const [phase, endReason, word] of [
      ['running', undefined, '실행 중'],
      ['succeeded', undefined, '끝'],
      ['failed', 'agent_error', '실패'],
      ['timed_out', 'approval_expired', '만료'],
    ] as const) {
      const run: AgentRunProgress = {
        id: 'run',
        channelId: 'channel',
        agentMemberId: 'agent',
        status: phase,
        phase,
        endReason,
        leaseState: 'none',
        stepCount: 0,
        ahead: [],
        createdAtMs: 0,
        updatedAtMs: 0,
      };
      act(() => {
        mockData.progress = new Map([['channel', [run]]]);
        mockData.listeners.forEach(listener => listener());
      });
      expect(outcome()).toBe(word);
    }
  },
);

// 남이 답할 부르기 요청은 내 인박스의 줄도 배지도 되지 않는다(#8126). 원장은 방의 모든 대기 승인을 주기 때문이다.
it.each([['human', 1], ['someone-else', 0]] as const)(
  '에이전트를 부르는 요청은 답할 사람(%s)에게만 줄이 되고, 줄은 어느 대화에 누구를 들이는지 묻는다',
  (target, count) => {
    const before = mockData.approval;
    mockData.approval = {...before, actionType: 'workspace_action', status: 'pending', workspaceActionId: 'dm.agent.admit', pinnedTargetId: target} as never;
    try {
      const {result} = renderHook(() => useNeedsAction(true));
      expect(result.current.items).toHaveLength(count);
      if (count === 0) return;
      const row = mailboxRowView({
        entry: taskEntry(formatIsolatedKoreanMessage, result.current.items[0]!, 0)!,
        formatMessage: formatIsolatedKoreanMessage,
        directory: mockData.directory as never,
        selfMemberId: 'human',
      });
      expect([row.title, row.source, row.preview]).toEqual(['달무리봇', '승인 요청 · 실험실', '달무리봇을 이 대화에 들여도 될까요?']);
      expect(row.lead).toMatchObject({kind: 'member', memberId: 'agent'});
    } finally {
      mockData.approval = before;
    }
  },
);

it.each([['human', 1], ['someone-else', 0]] as const)(
  '끝난 일에도 남이 답한 부르기 요청은 서지 않는다(%s)',
  (target, count) => {
    const before = mockData.approval;
    mockData.approval = {...before, actionType: 'workspace_action', workspaceActionId: 'dm.agent.admit', pinnedTargetId: target} as never;
    try {
      const {result} = renderHook(() => useSettledApprovals(true));
      expect(result.current.items).toHaveLength(count);
    } finally {
      mockData.approval = before;
    }
  },
);
