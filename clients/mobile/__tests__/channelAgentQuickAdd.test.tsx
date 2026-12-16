import {
  approveHostedTeamAgentQuickAdd,
  getHostedConnection,
  hostedSeatRequestsQueryKey,
  hostedTeamQuickAddQueryKey,
  listAddableHostedTeamAgents,
  listHostedConnections,
  listOwnHostedAgentSeatRequests,
  requestHostedAgentSeat,
} from '@momo/core/features/hostedAgents/api';
import type {QuickAddCandidate, QuickAddListResult} from '@momo/core/features/hostedAgents/quickAdd';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {fetchRoster, type RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import {ChannelAgentInviteTab} from '../src/shell/ChannelAgentInviteTab';
import {ConversationInfoPage} from '../src/features/conversation/ConversationInfoPage';

// #7506 AI-U1 폰 에이전트 초대 I1~I5, 보안 경계(팀원 0 노출 · 자기 승인 단추 없음 ·
// 오프라인 잠금 · 응답 유실 재조회 · 빈 목록 데스크탑 안내 · 게스트 입구 없음).

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchRoster: jest.fn(),
}));

jest.mock('@momo/core/features/hostedAgents/api', () => ({
  ...jest.requireActual('@momo/core/features/hostedAgents/api'),
  listAddableHostedTeamAgents: jest.fn(),
  approveHostedTeamAgentQuickAdd: jest.fn(),
  getHostedConnection: jest.fn(),
  listHostedConnections: jest.fn(),
  listOwnHostedAgentSeatRequests: jest.fn(),
  requestHostedAgentSeat: jest.fn(),
}));

const listAddable = listAddableHostedTeamAgents as jest.MockedFunction<
  typeof listAddableHostedTeamAgents
>;
const approveQuickAdd = approveHostedTeamAgentQuickAdd as jest.MockedFunction<
  typeof approveHostedTeamAgentQuickAdd
>;
const getConnection = getHostedConnection as jest.MockedFunction<typeof getHostedConnection>;
const listConnections = listHostedConnections as jest.MockedFunction<typeof listHostedConnections>;
const listOwnSeats = listOwnHostedAgentSeatRequests as jest.MockedFunction<
  typeof listOwnHostedAgentSeatRequests
>;
const requestSeat = requestHostedAgentSeat as jest.MockedFunction<typeof requestHostedAgentSeat>;
const fetchRosterMock = fetchRoster as jest.MockedFunction<typeof fetchRoster>;

const WS = '00000000-0000-7000-8000-000000000001';
const CH = '00000000-0000-7000-8000-000000000201';
const ME = '00000000-0000-7000-8000-000000000101';
const OTHER = '00000000-0000-7000-8000-000000000102';
const TEAM_CONN = '00000000-0000-7000-8000-000000000301';
const TEAM_AGENT = '00000000-0000-7000-8000-000000000401';
const MY_CONN = '00000000-0000-7000-8000-000000000302';
const MY_AGENT = '00000000-0000-7000-8000-000000000402';
const OTHER_AGENT = '00000000-0000-7000-8000-000000000403';

function makeMember(id: string, patch: Partial<RosterMember>): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: 'Member',
    handle: 'member',
    role: 'member',
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...patch,
  };
}

function makeCandidate(patch: Partial<QuickAddCandidate> = {}): QuickAddCandidate {
  return {
    connectionId: TEAM_CONN,
    agentMemberId: TEAM_AGENT,
    agentDisplayName: '팀 에이전트 1',
    handle: 'team-agent-1',
    classification: 'team',
    executionPlace: 'external_connection',
    verifiedBrandBadge: null,
    authMode: 'static_bearer',
    approvedChannelCountBefore: 1,
    approvedChannelCountAfter: 2,
    maxApprovedChannels: 50,
    effectiveScopes: ['agent:inbox:read', 'agent:port:connect', 'messages:write'],
    effectiveReadTier: 'none',
    effectiveReadGrantId: null,
    effectiveReadApprovedAtMs: null,
    canWriteMessages: true,
    canReportRuns: false,
    canReceiveInbox: true,
    canClaimJobs: false,
    canProposeWorkspaceActions: false,
    existingTeamMemoryGrant: false,
    newlyGrantedScopesCount: 0,
    newlyGrantedTeamMemoryCount: 0,
    newlyGrantedReadTierUpgradesCount: 0,
    newlyGrantedTeammateCallCount: 0,
    jobsEnqueuedOnApprove: 0,
    alreadyChannelMember: false,
    reSeat: false,
    previewToken: 'qapv1.phone-preview.mac',
    expiresAtMs: 1797345300000,
    ...patch,
  };
}

function makeListOk(
  candidates: QuickAddCandidate[],
  channelPatch: Partial<{
    hasGuests: boolean;
    isConfidential: boolean;
    eligibleForQuickAdd: boolean;
    ineligibleReason: 'has_guests' | 'is_confidential' | 'archived' | 'dm' | null;
  }> = {},
): QuickAddListResult {
  return {
    kind: 'ok',
    data: {
      channel: {
        channelId: CH,
        channelName: 'ops-room',
        kind: 'public',
        browseListed: true,
        memberCount: 3,
        hasGuests: false,
        isConfidential: false,
        archived: false,
        eligibleForQuickAdd: true,
        ineligibleReason: null,
        ...channelPatch,
      },
      maxApprovedChannels: 50,
      candidates,
    },
  };
}

const BASE_MEMBERS: RosterMember[] = [
  makeMember(ME, {displayName: '관리자', handle: 'admin', role: 'owner', channelIds: [CH]}),
  makeMember(OTHER, {displayName: '팀원', handle: 'member', role: 'member', channelIds: [CH]}),
  makeMember(MY_AGENT, {
    kind: 'agent',
    displayName: '내 도우미',
    handle: 'my-helper',
    executionPlace: 'external_connection',
    ownerHumanId: ME,
    channelIds: [],
  }),
  makeMember(OTHER_AGENT, {
    kind: 'agent',
    displayName: '남의 도우미',
    handle: 'other-helper',
    executionPlace: 'external_connection',
    ownerHumanId: OTHER,
    channelIds: [],
  }),
];

function renderTab(over: {
  role?: 'owner' | 'admin' | 'member' | 'guest';
  offline?: boolean;
  members?: RosterMember[];
  onClose?: () => void;
} = {}) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
  const members = over.members ?? BASE_MEMBERS;
  const directory = makeDirectory(members);
  const rendered = render(
    <QueryClientProvider client={client}>
      <ChannelAgentInviteTab
        workspaceId={WS}
        channelId={CH}
        channelName="출시"
        viewerId={ME}
        viewerRole={over.role ?? 'owner'}
        directory={directory}
        offline={over.offline ?? false}
        query=""
        onClose={over.onClose ?? jest.fn()}
      />
    </QueryClientProvider>,
  );
  return {unmount: rendered.unmount, client};
}

beforeEach(() => {
  listAddable.mockReset();
  approveQuickAdd.mockReset();
  getConnection.mockReset();
  listConnections.mockReset();
  listOwnSeats.mockReset();
  requestSeat.mockReset();
  fetchRosterMock.mockReset();

  listAddable.mockResolvedValue(makeListOk([makeCandidate()]));
  getConnection.mockResolvedValue({
    connection: {
      id: TEAM_CONN,
      agentMemberId: TEAM_AGENT,
      status: 'active',
      authMode: 'static_bearer',
      audience: '/v1/mcp/agent-port',
      approvedChannelIds: [],
      approvedScopes: ['agent:port:connect', 'agent:inbox:read', 'messages:write'],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  });
  fetchRosterMock.mockResolvedValue(BASE_MEMBERS);
  listConnections.mockResolvedValue({
    connections: [
      {
        id: MY_CONN,
        agentMemberId: MY_AGENT,
        status: 'active',
        authMode: 'static_bearer',
        audience: '/v1/mcp/agent-port',
        approvedChannelIds: [],
        approvedScopes: ['agent:port:connect', 'agent:inbox:read', 'messages:write'],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    ],
  });
  listOwnSeats.mockResolvedValue({kind: 'ok', requests: []});
});

afterEach(() => {
  cleanup();
});

describe('폰 채널 에이전트 초대 (#7506 I1~I5)', () => {
  it('I2-a · I4-1: 팀 관리자가 1탭으로 팀 에이전트를 추가하고 비밀값은 표시하지 않는다', async () => {
    approveQuickAdd.mockResolvedValue({
      kind: 'ok',
      data: {
        connectionId: TEAM_CONN,
        channelId: CH,
        agentMemberId: TEAM_AGENT,
        approvedChannelCount: 2,
        effectiveReadTier: 'none',
        effectiveReadGrantId: null,
        effectiveReadApprovedAtMs: null,
        reSeated: false,
        jobsEnqueued: 0,
      },
    });
    renderTab({role: 'owner'});

    await waitFor(() => expect(screen.getByTestId('quick-add-team-btn-team-agent-1')).toBeTruthy());
    expect(screen.queryByText('qapv1.phone-preview.mac')).toBeNull();
    expect(screen.queryByText('남의 도우미')).toBeNull();

    fireEvent.press(screen.getByTestId('quick-add-team-btn-team-agent-1'));
    await waitFor(() => expect(screen.getByTestId('quick-add-done-team-agent-1')).toBeTruthy());
    expect(approveQuickAdd).toHaveBeenCalledTimes(1);
    expect(approveQuickAdd).toHaveBeenCalledWith(WS, CH, TEAM_CONN, 'qapv1.phone-preview.mac');
    expect(screen.getByTestId('quick-add-go-team-agent-1')).toBeTruthy();
  });

  it('I2-b 보안 음성 대조: 일반 팀원은 팀 목록 API를 호출하지 않고 승인 단추도 없다', async () => {
    renderTab({role: 'member'});

    await waitFor(() =>
      expect(screen.getByTestId('quick-add-personal-card-my-helper')).toBeTruthy(),
    );
    expect(screen.getByTestId('quick-add-member-team-notice')).toBeTruthy();
    expect(listAddable).not.toHaveBeenCalled();
    expect(screen.queryByTestId('quick-add-team-btn-team-agent-1')).toBeNull();
    expect(screen.queryByTestId('quick-add-personal-card-other-helper')).toBeNull();
  });

  it('I3-a/b · I4-5: 개인용 1탭 요청 뒤 대기 · 다른 관리자 없음 경고 · 자기 승인 단추 없음', async () => {
    requestSeat.mockResolvedValue({
      kind: 'sent',
      seatRequestId: '00000000-0000-7000-8000-000000000901',
      channelId: CH,
      hasGuests: false,
    });
    renderTab({role: 'owner'});

    await waitFor(() => expect(screen.getByTestId('quick-add-personal-btn-my-helper')).toBeTruthy());
    fireEvent.press(screen.getByTestId('quick-add-personal-btn-my-helper'));

    await waitFor(() => expect(screen.getByTestId('quick-add-no-approver-my-helper')).toBeTruthy());
    expect(requestSeat).toHaveBeenCalledWith(WS, MY_CONN, CH);
    expect(screen.queryByTestId('quick-add-personal-btn-my-helper')).toBeNull();
  });

  it('I4-4 오프라인 배너 · 단추 잠금', async () => {
    renderTab({role: 'owner', offline: true});
    await waitFor(() => expect(screen.getByTestId('quick-add-team-btn-team-agent-1')).toBeTruthy());
    expect(screen.getByTestId('quick-add-offline')).toBeTruthy();
    expect(
      screen.getByTestId('quick-add-team-btn-team-agent-1').props.accessibilityState?.disabled,
    ).toBe(true);
  });

  it('보안 회귀(High #1): 허용 B + 지난 대화 읽기를 사실대로 표시하고 설명 불가 조합은 잠근다', async () => {
    const allowedB = makeCandidate({
      handle: 'worker-b',
      agentDisplayName: '팀 작업자 B',
      effectiveScopes: [
        'agent:port:connect',
        'agent:jobs:read',
        'agent:runs:callback',
        'messages:read',
        'workspace:propose',
      ],
      effectiveReadTier: 'history',
      effectiveReadGrantId: '00000000-0000-7000-8000-000000000701',
      effectiveReadApprovedAtMs: Date.UTC(2026, 2, 10, 9, 15, 0),
      canWriteMessages: false,
      canReportRuns: true,
      canReceiveInbox: false,
      canClaimJobs: true,
      canProposeWorkspaceActions: true,
    });
    const invalidCombo = makeCandidate({
      connectionId: '00000000-0000-7000-8000-000000000399',
      agentMemberId: '00000000-0000-7000-8000-000000000499',
      handle: 'bad-agent',
      agentDisplayName: '비정상 조합',
      effectiveScopes: ['agent:port:connect', 'agent:inbox:read', 'messages:read'],
      effectiveReadTier: 'history',
      effectiveReadGrantId: '00000000-0000-7000-8000-000000000702',
      effectiveReadApprovedAtMs: Date.UTC(2026, 2, 10, 9, 15, 0),
      canWriteMessages: false,
      canReportRuns: false,
      canReceiveInbox: true,
      canClaimJobs: false,
      canProposeWorkspaceActions: false,
    });
    listAddable.mockResolvedValueOnce(makeListOk([allowedB, invalidCombo]));
    renderTab({role: 'owner'});

    await waitFor(() => expect(screen.getByTestId('quick-add-perm-worker-b')).toBeTruthy());
    expect(screen.getByTestId('quick-add-perm-worker-b').props.children).toContain('지난 대화');
    const capText = String(screen.getByTestId('quick-add-perm-cap-worker-b').props.children);
    expect(capText).toContain('일감 결과 글 게시 가능');
    expect(capText).toContain('작업 제안 가능');
    expect(screen.queryByText(/읽기 전용/)).toBeNull();
    expect(screen.getByTestId('quick-add-team-btn-worker-b')).toBeTruthy();

    expect(screen.queryByTestId('quick-add-team-btn-bad-agent')).toBeNull();
    expect(
      screen.getByTestId('quick-add-locked-btn-bad-agent').props.accessibilityState?.disabled,
    ).toBe(true);
  });

  it('보안 회귀(High #2): 이미 채널 멤버인 후보에 승인을 허용하고 응답 유실 때 approvedChannelIds와 활성 명부 둘 다 확인하며 카드를 유지한다', async () => {
    const memberUnapproved = makeCandidate({alreadyChannelMember: true});
    listAddable.mockResolvedValueOnce(makeListOk([memberUnapproved])).mockResolvedValue(makeListOk([]));
    const membersWithAgent = [
      ...BASE_MEMBERS,
      makeMember(TEAM_AGENT, {
        kind: 'agent',
        displayName: '팀 에이전트 1',
        handle: 'team-agent-1',
        channelIds: [CH],
      }),
    ];
    fetchRosterMock.mockResolvedValue(membersWithAgent);
    approveQuickAdd.mockResolvedValueOnce({kind: 'failed'});

    const {client} = renderTab({role: 'owner', members: membersWithAgent});

    await waitFor(() => expect(screen.getByTestId('quick-add-team-btn-team-agent-1')).toBeTruthy());
    expect(screen.queryByTestId('quick-add-go-team-agent-1')).toBeNull();
    expect(screen.getByTestId('quick-add-member-needs-approval-team-agent-1')).toBeTruthy();

    // 응답 유실 -> approvedChannelIds에 CH 없음 -> 미확인 + 카드·재확인 유지
    fireEvent.press(screen.getByTestId('quick-add-team-btn-team-agent-1'));
    await waitFor(() =>
      expect(screen.getByTestId('quick-add-recheck-team-agent-1')).toBeTruthy(),
    );
    expect(screen.queryByTestId('quick-add-done-team-agent-1')).toBeNull();

    // Low #1 회귀: 미확인 중에 실제 목록 갱신으로 빈 목록이 내려와도 재확인 단추가 남고 승인 재전송은 불가하다.
    await act(async () => {
      await client.invalidateQueries({queryKey: hostedTeamQuickAddQueryKey(WS, CH)});
    });
    await waitFor(() => expect(listAddable).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('quick-add-recheck-team-agent-1')).toBeTruthy();
    expect(screen.queryByTestId('quick-add-team-btn-team-agent-1')).toBeNull();
    expect(approveQuickAdd).toHaveBeenCalledTimes(1);

    // 재확인 시 명부 조회 실패 -> 이전 캐시로 완료 처리 금지
    getConnection.mockResolvedValueOnce({
      connection: {
        id: TEAM_CONN,
        agentMemberId: TEAM_AGENT,
        status: 'active',
        authMode: 'static_bearer',
        audience: '/v1/mcp/agent-port',
        approvedChannelIds: [CH],
        approvedScopes: ['agent:port:connect', 'agent:inbox:read', 'messages:write'],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    });
    fetchRosterMock.mockRejectedValueOnce(new Error('roster failed'));
    fireEvent.press(screen.getByTestId('quick-add-recheck-team-agent-1'));
    await waitFor(() =>
      expect(screen.getByTestId('quick-add-unconfirmed-team-agent-1')).toBeTruthy(),
    );
    expect(screen.queryByTestId('quick-add-done-team-agent-1')).toBeNull();

    // 재확인 시 둘 다 확인 -> 완료
    getConnection.mockResolvedValueOnce({
      connection: {
        id: TEAM_CONN,
        agentMemberId: TEAM_AGENT,
        status: 'active',
        authMode: 'static_bearer',
        audience: '/v1/mcp/agent-port',
        approvedChannelIds: [CH],
        approvedScopes: ['agent:port:connect', 'agent:inbox:read', 'messages:write'],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    });
    fetchRosterMock.mockResolvedValueOnce(membersWithAgent);
    fireEvent.press(screen.getByTestId('quick-add-recheck-team-agent-1'));
    await waitFor(() => expect(screen.getByTestId('quick-add-done-team-agent-1')).toBeTruthy());
  });

  it('보안 회귀(Medium #1-a): 제한 응답에 후보가 섞여도 팀 승인 단추를 0개로 잠근다', async () => {
    listAddable.mockResolvedValueOnce(
      makeListOk([makeCandidate()], {
        hasGuests: true,
        eligibleForQuickAdd: false,
        ineligibleReason: 'has_guests',
      }),
    );
    renderTab({role: 'owner'});
    await waitFor(() => expect(screen.getByTestId('quick-add-restricted-banner')).toBeTruthy());
    expect(screen.queryByTestId('quick-add-team-btn-team-agent-1')).toBeNull();
    expect(screen.queryByTestId('quick-add-team-card-team-agent-1')).toBeNull();
  });

  it('보안 회귀(Medium #1-b): 추가 권한 또는 일감 수가 0이 아닌 후보는 잠금 단추로 막는다', async () => {
    listAddable.mockResolvedValueOnce(makeListOk([makeCandidate({jobsEnqueuedOnApprove: 1})]));
    renderTab({role: 'owner'});
    await waitFor(() =>
      expect(screen.getByTestId('quick-add-locked-btn-team-agent-1')).toBeTruthy(),
    );
    expect(screen.queryByTestId('quick-add-team-btn-team-agent-1')).toBeNull();
    expect(
      screen.getByTestId('quick-add-locked-btn-team-agent-1').props.accessibilityState?.disabled,
    ).toBe(true);
  });

  it('보안 회귀(Medium #2): 해당 채널 비참여 사용자는 개인 연결 조회와 요청 단추를 잠근다', async () => {
    const nonMemberMembers = BASE_MEMBERS.map(m =>
      m.id === ME ? {...m, role: 'member' as const, channelIds: []} : m,
    );
    renderTab({role: 'member', members: nonMemberMembers});
    await waitFor(() =>
      expect(screen.getByTestId('quick-add-personal-card-my-helper')).toBeTruthy(),
    );
    expect(listConnections).not.toHaveBeenCalled();
    expect(listAddable).not.toHaveBeenCalled();
    expect(screen.queryByTestId('quick-add-personal-btn-my-helper')).toBeNull();
    expect(requestSeat).not.toHaveBeenCalled();
  });

  it('I5-4 빈 목록 -> 데스크탑 안내 시트 열림', async () => {
    listAddable.mockResolvedValue(makeListOk([]));
    renderTab({
      role: 'owner',
      members: [makeMember(ME, {displayName: '관리자', handle: 'admin', role: 'owner'})],
    });
    await waitFor(() => expect(screen.getByTestId('quick-add-empty')).toBeTruthy());
    fireEvent.press(screen.getByTestId('quick-add-desktop-guide-row'));
    await waitFor(() => expect(screen.getByTestId('desktop-guide')).toBeTruthy());
  });

  it('I1-a: 채널 대화 정보 페이지에 멤버 추가 줄이 선다', () => {
    const onAddMember = jest.fn();
    const dir = makeDirectory(BASE_MEMBERS);
    render(
      <ConversationInfoPage
        kind="public"
        title="출시"
        directory={dir}
        items={[]}
        confirmingLeave={false}
        isPending={() => false}
        error={null}
        leave={{pending: false, error: null}}
        onRun={jest.fn()}
        onConfirmLeave={jest.fn()}
        onCancelLeave={jest.fn()}
        onClose={jest.fn()}
        nowMs={1}
        onAddMember={onAddMember}
      />,
    );
    fireEvent.press(screen.getByTestId('conversation-info-add-member'));
    expect(onAddMember).toHaveBeenCalledTimes(1);
  });

  it('I5-3: DM 대화 정보 페이지에는 멤버 추가 줄이 서지 않는다', () => {
    const onAddMember = jest.fn();
    const dir = makeDirectory(BASE_MEMBERS);
    render(
      <ConversationInfoPage
        kind="dm"
        title="팀원"
        directory={dir}
        items={[]}
        confirmingLeave={false}
        isPending={() => false}
        error={null}
        leave={{pending: false, error: null}}
        onRun={jest.fn()}
        onConfirmLeave={jest.fn()}
        onCancelLeave={jest.fn()}
        onClose={jest.fn()}
        nowMs={1}
        onAddMember={onAddMember}
      />,
    );
    expect(screen.queryByTestId('conversation-info-add-member')).toBeNull();
  });

  it('보안 회귀(r2 High): 기존 읽기 승인 두 시각을 다르게 표시하고 승인 전 글 읽기를 알리며, ID·시각 누락 후보는 잠그고 승인 요청 0회를 유지한다', async () => {
    const readScopes = ['agent:port:connect', 'agent:inbox:read', 'messages:read', 'messages:write'];
    const GRANT_1 = '00000000-0000-7000-8000-000000000721';
    const GRANT_2 = '00000000-0000-7000-8000-000000000722';

    const sinceEarly = makeCandidate({
      connectionId: '00000000-0000-7000-8000-000000000321',
      agentMemberId: '00000000-0000-7000-8000-000000000421',
      agentDisplayName: '기존 승인 이른 에이전트',
      handle: 'since-early',
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: 'since_approved',
      effectiveReadGrantId: GRANT_1,
      effectiveReadApprovedAtMs: Date.UTC(2026, 2, 10, 9, 15, 0),
    });
    const sinceLater = makeCandidate({
      connectionId: '00000000-0000-7000-8000-000000000322',
      agentMemberId: '00000000-0000-7000-8000-000000000422',
      agentDisplayName: '기존 승인 늦은 에이전트',
      handle: 'since-later',
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: 'since_approved',
      effectiveReadGrantId: GRANT_2,
      effectiveReadApprovedAtMs: Date.UTC(2026, 8, 24, 18, 40, 0),
    });
    const missingSince = makeCandidate({
      connectionId: '00000000-0000-7000-8000-000000000323',
      agentMemberId: '00000000-0000-7000-8000-000000000423',
      agentDisplayName: '누락 에이전트 1',
      handle: 'missing-since',
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: 'since_approved',
      effectiveReadGrantId: null,
      effectiveReadApprovedAtMs: null,
    });
    const missingHistory = makeCandidate({
      connectionId: '00000000-0000-7000-8000-000000000324',
      agentMemberId: '00000000-0000-7000-8000-000000000424',
      agentDisplayName: '누락 에이전트 2',
      handle: 'missing-history',
      alreadyChannelMember: true,
      effectiveScopes: readScopes,
      effectiveReadTier: 'history',
      effectiveReadGrantId: '00000000-0000-7000-8000-000000000724',
      effectiveReadApprovedAtMs: null,
    });

    listAddable.mockResolvedValueOnce(
      makeListOk([sinceEarly, sinceLater, missingSince, missingHistory]),
    );
    renderTab({role: 'owner'});

    await waitFor(() => expect(screen.getByTestId('quick-add-perm-since-early')).toBeTruthy());
    const earlyText = String(screen.getByTestId('quick-add-perm-since-early').props.children);
    const laterText = String(screen.getByTestId('quick-add-perm-since-later').props.children);
    expect(earlyText).not.toBe(laterText);
    expect(earlyText).toContain('읽을 수 있는 범위');
    expect(earlyText).toContain('이번 연결 승인 전의 글도 읽어요');
    expect(earlyText).toContain(GRANT_1);
    expect(laterText).toContain('이번 연결 승인 전의 글도 읽어요');
    expect(laterText).toContain(GRANT_2);
    expect(screen.getByTestId('quick-add-team-btn-since-early')).toBeTruthy();
    expect(screen.getByTestId('quick-add-team-btn-since-later')).toBeTruthy();

    for (const handle of ['missing-since', 'missing-history']) {
      expect(screen.queryByTestId(`quick-add-team-btn-${handle}`)).toBeNull();
      const lockedBtn = screen.getByTestId(`quick-add-locked-btn-${handle}`);
      expect(lockedBtn.props.accessibilityState?.disabled).toBe(true);
      expect(String(screen.getByTestId(`quick-add-locked-${handle}`).props.children)).toContain(
        '기존 승인 길',
      );
      fireEvent.press(lockedBtn);
    }
    expect(approveQuickAdd).toHaveBeenCalledTimes(0);
  });

  it('보안 회귀(r2 Medium #1): 승인 전 카드에 인증 방식 · 승인 채널 수 · 방 공개 상태 · 부름/일감 수신 · 새 권한 0건 · 표시용 ID를 노출한다', async () => {
    listAddable.mockResolvedValueOnce(
      makeListOk([
        makeCandidate({
          authMode: 'oauth',
          approvedChannelCountBefore: 2,
          approvedChannelCountAfter: 3,
          maxApprovedChannels: 50,
          effectiveScopes: [
            'agent:port:connect',
            'agent:inbox:read',
            'agent:jobs:read',
            'messages:write',
          ],
          canReceiveInbox: true,
          canClaimJobs: true,
        }),
      ]),
    );
    renderTab({role: 'owner'});

    await waitFor(() =>
      expect(screen.getByTestId('quick-add-account-meta-team-agent-1')).toBeTruthy(),
    );
    const accountMeta = String(
      screen.getByTestId('quick-add-account-meta-team-agent-1').props.children,
    );
    expect(accountMeta).toContain('OAuth');
    expect(accountMeta).toContain('2 → 3 / 50');

    const visibleIds = String(
      screen.getByTestId('quick-add-visible-ids-team-agent-1').props.children,
    );
    expect(visibleIds).toContain(TEAM_AGENT);
    expect(visibleIds).toContain(TEAM_CONN);

    const channelMeta = String(
      screen.getByTestId('quick-add-channel-meta-team-agent-1').props.children,
    );
    expect(channelMeta).toContain('공개 채널 · 둘러보기 표시');
    expect(channelMeta).toContain(CH);

    const capMeta = String(screen.getByTestId('quick-add-perm-cap-team-agent-1').props.children);
    expect(capMeta).toContain('부름 수신 가능 · 일감 수신 가능');

    const zeroGrants = String(
      screen.getByTestId('quick-add-zero-grants-team-agent-1').props.children,
    );
    expect(zeroGrants).toContain('0개');
    expect(zeroGrants).toContain('0건');
    expect(screen.queryByText(/qapv1\.phone-preview\.mac/)).toBeNull();
  });

  it('보안 회귀(r2 Medium #2): 개인 요청은 서버 거절이 저장된 대기를 이기고, 명부만 있거나 승인만 있으면 대화로가 재확인을 가리지 않는다', async () => {
    const REQ_ID = '00000000-0000-7000-8000-000000000921';
    requestSeat.mockResolvedValueOnce({
      kind: 'sent',
      seatRequestId: REQ_ID,
      channelId: CH,
      hasGuests: false,
    });
    listOwnSeats
      .mockResolvedValueOnce({kind: 'ok', requests: []})
      .mockResolvedValueOnce({
        kind: 'ok',
        requests: [
          {
            seatRequestId: REQ_ID,
            channelId: CH,
            status: 'declined',
            requestedAt: '2026-12-16T00:00:00Z',
            decidedAt: '2026-12-16T00:02:00Z',
          },
        ],
      });

    const {unmount} = renderTab({role: 'owner'});
    await waitFor(() => expect(screen.getByTestId('quick-add-personal-btn-my-helper')).toBeTruthy());
    fireEvent.press(screen.getByTestId('quick-add-personal-btn-my-helper'));
    await waitFor(() =>
      expect(screen.getByTestId('quick-add-declined-my-helper')).toBeTruthy(),
    );
    expect(screen.queryByTestId('quick-add-waiting-my-helper')).toBeNull();
    expect(screen.queryByTestId('quick-add-no-approver-my-helper')).toBeNull();
    expect(screen.getByTestId('quick-add-personal-btn-my-helper')).toBeTruthy();

    // 명부에만 있고 approvedChannelIds 가 없는 개인 에이전트: 응답 유실 뒤 대화로가 재확인을 가리지 않는다.
    unmount();
    const rosterOnlyMembers = BASE_MEMBERS.map(m =>
      m.id === MY_AGENT ? {...m, channelIds: [CH]} : m,
    );
    fetchRosterMock.mockResolvedValue(rosterOnlyMembers);
    listOwnSeats.mockResolvedValue({kind: 'ok', requests: []});
    requestSeat.mockResolvedValueOnce({kind: 'failed'});
    renderTab({role: 'owner', members: rosterOnlyMembers});
    await waitFor(() => expect(screen.getByTestId('quick-add-personal-btn-my-helper')).toBeTruthy());
    expect(screen.queryByTestId('quick-add-personal-go-my-helper')).toBeNull();

    fireEvent.press(screen.getByTestId('quick-add-personal-btn-my-helper'));
    await waitFor(() =>
      expect(screen.getByTestId('quick-add-personal-recheck-my-helper')).toBeTruthy(),
    );
    expect(screen.queryByTestId('quick-add-personal-go-my-helper')).toBeNull();
  });

  it('보안 회귀(r2 Medium #3): 승인 요청에서 미지원이 돌아오면 새 목록으로 지원을 확인할 때까지 승인을 잠근다', async () => {
    const secondCandidate = makeCandidate({
      connectionId: '00000000-0000-7000-8000-000000000398',
      agentMemberId: '00000000-0000-7000-8000-000000000498',
      agentDisplayName: '팀 에이전트 2',
      handle: 'team-agent-2',
    });
    listAddable
      .mockResolvedValueOnce(makeListOk([makeCandidate(), secondCandidate]))
      .mockResolvedValueOnce(makeListOk([makeCandidate(), secondCandidate]));
    approveQuickAdd.mockResolvedValueOnce({kind: 'unsupported'});

    const {client} = renderTab({role: 'owner'});
    await waitFor(() => expect(screen.getByTestId('quick-add-team-btn-team-agent-1')).toBeTruthy());
    fireEvent.press(screen.getByTestId('quick-add-team-btn-team-agent-1'));

    await waitFor(() => expect(screen.getByTestId('quick-add-server-unsupported')).toBeTruthy());
    expect(screen.queryByTestId('quick-add-team-btn-team-agent-1')).toBeNull();
    expect(screen.queryByTestId('quick-add-team-btn-team-agent-2')).toBeNull();
    expect(approveQuickAdd).toHaveBeenCalledTimes(1);

    await act(async () => {
      await client.invalidateQueries({queryKey: hostedTeamQuickAddQueryKey(WS, CH)});
    });
    await waitFor(() => expect(screen.getByTestId('quick-add-team-btn-team-agent-1')).toBeTruthy());
    expect(screen.getByTestId('quick-add-team-btn-team-agent-2')).toBeTruthy();
    expect(screen.queryByTestId('quick-add-server-unsupported')).toBeNull();
  });
});
