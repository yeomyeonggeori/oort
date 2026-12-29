import type {Approval, Channel, Member, Message, RosterMember} from '@momo/core/lib/api';
import {
  approvalRowControl,
  awaitedApprovalId,
  canDecideApproval,
} from '@momo/core/features/approvals/canDecide';
import {agentCallItem} from '@momo/core/features/inbox/agentCallItem';
import {taskEntry} from '@momo/core/features/inbox/mailbox';
import {approvalItem} from '@momo/core/features/inbox/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act} from '@testing-library/react-native';
import React from 'react';

import {
  agentCallRunIds,
  approvalGates,
  approvalWaits,
} from '../src/features/conversation/approvalGate';
import {MessageRow} from '../src/features/conversation/MessageRow';
import {needsMeFrom} from '../src/features/inbox/useNeedsMe';
import {SessionProvider} from '../src/session/useSession';
import {cleanup, render} from './fixtures/darkWorld';

const NOW = 1_800_000_000_000;
const WS = '00000000-0000-7000-8000-000000000001';
const CH_DM = '00000000-0000-7000-8000-000000000010';
const CH_TEAM = '00000000-0000-7000-8000-000000000011';
const CALLER = '00000000-0000-7000-8000-000000000101';
const PEER = '00000000-0000-7000-8000-000000000102';
const ADMIN = '00000000-0000-7000-8000-000000000103';
const MEMBER = '00000000-0000-7000-8000-000000000104';
const GUEST = '00000000-0000-7000-8000-000000000105';
const AGENT = '00000000-0000-7000-8000-000000000201';

const VIEWERS = [
  {id: CALLER, role: 'member' as const},
  {id: PEER, role: 'member' as const},
  {id: ADMIN, role: 'admin' as const},
  {id: MEMBER, role: 'member' as const},
  {id: GUEST, role: 'guest' as const},
] as const;

const rosterMember = (
  id: string,
  displayName: string,
  kind: 'human' | 'agent' = 'human',
  role: RosterMember['role'] = 'member',
): RosterMember => ({
  id,
  workspaceId: WS,
  kind,
  role,
  status: 'active',
  displayName,
  handle: id,
  channelCount: 1,
  channelIds: [CH_DM, CH_TEAM],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
});

const directory = makeDirectory([
  rosterMember(CALLER, '회원A'),
  rosterMember(PEER, '회원B'),
  rosterMember(ADMIN, '관리자', 'human', 'admin'),
  rosterMember(MEMBER, '일반멤버', 'human', 'member'),
  rosterMember(GUEST, '손님', 'human', 'guest'),
  rosterMember(AGENT, '코메토', 'agent'),
]);

const channels = [
  {id: CH_DM, workspaceId: WS, kind: 'dm', muted: false, memberIds: [CALLER, PEER]},
  {id: CH_TEAM, workspaceId: WS, kind: 'public', name: '일반', muted: false, memberIds: [CALLER, PEER, ADMIN, MEMBER, GUEST]},
] as unknown as Channel[];

const ko = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;

const makeApproval = (over: Partial<Approval>): Approval => ({
  id: 'ap-1',
  workspaceId: WS,
  runId: 'run-1',
  channelId: CH_TEAM,
  requestedBy: AGENT,
  actionType: 'workspace_action',
  status: 'pending',
  createdAtMs: NOW - 60_000,
  expiresAtMs: NOW + 600_000,
  decisionMode: 'open',
  ...over,
});

const waitQuiet = () =>
  act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 220));
  });

afterEach(() => {
  cleanup();
});

describe('폰 승인 결정 자격 일치 표', () => {
  const cases = [
    {
      label: 'dm.agent.admit',
      build: (viewerId: string) =>
        makeApproval({channelId: CH_DM, workspaceActionId: 'dm.agent.admit', pinnedTargetId: PEER, canDecide: viewerId === PEER, isReversible: true}),
      expected: 1,
    },
    {
      label: 'channel.create',
      build: (viewerId: string) =>
        makeApproval({workspaceActionId: 'channel.create', canDecide: viewerId === ADMIN, isReversible: true}),
      expected: 1,
    },
    {
      label: 'member.avatar.set',
      build: (viewerId: string) =>
        makeApproval({workspaceActionId: 'member.avatar.set', pinnedTargetId: CALLER, canDecide: viewerId === CALLER, isReversible: true}),
      expected: 1,
    },
    {
      label: 'tool_call',
      build: (viewerId: string) =>
        makeApproval({actionType: 'tool_call', decisionMode: 'inline', canDecide: viewerId !== GUEST, isReversible: false}),
      expected: 4,
    },
  ] as const;

  it.each(cases)('$label: 결정 가능 수 = 단추 수 = 하단 배지 수 = 타임라인 게이트 수', ({build, expected}) => {
    let canCount = 0;
    let buttonCount = 0;
    let badgeCount = 0;
    let gateCount = 0;

    for (const viewer of VIEWERS) {
      const approval = build(viewer.id);
      if (canDecideApproval(approval, viewer.id)) canCount += 1;

      const base = approvalItem(ko, approval, {name: '코메토', isAgent: true}, '일반', NOW, {viewerId: viewer.id});
      const row = agentCallItem(base, approval, {formatMessage: ko, viewerId: viewer.id, channels, directory, nowMs: NOW});
      const items = row === null ? [] : [row];

      if (row !== null && awaitedApprovalId(approvalRowControl(row, {offline: false})) !== null) buttonCount += 1;
      badgeCount += needsMeFrom({approvalItems: items, unreadMentions: 0}).approvals;

      const gate = approvalGates([approval], approval.channelId, viewer.id).get(approval.id);
      if (gate?.canDecide === true) gateCount += 1;

      expect(row === null ? null : taskEntry(ko, row, NOW) !== null).toBe(
        row === null ? null : awaitedApprovalId(approvalRowControl(row, {offline: false})) !== null,
      );
    }

    expect([canCount, buttonCount, badgeCount, gateCount]).toEqual([expected, expected, expected, expected]);
  });

  it('에이전트 부르기 요청의 대기 run id는 입력창 레일에서 제외되고, 내가 정할 수 없는 승인도 기다린다는 사실은 남는다', () => {
    const admit = makeApproval({
      id: 'ap-admit',
      runId: 'run-admit',
      channelId: CH_DM,
      workspaceActionId: 'dm.agent.admit',
      pinnedTargetId: PEER,
      canDecide: false,
    });
    const adminOnly = makeApproval({
      id: 'ap-admin',
      runId: 'run-admin',
      channelId: CH_DM,
      workspaceActionId: 'channel.create',
      canDecide: false,
    });
    expect(agentCallRunIds([admit, adminOnly], CH_DM)).toEqual(new Set(['run-admit']));
    // 빼면 그 일이 「작업 중」으로 읽힌다. 「승인 필요」를 세우지 않는 것은 결정 자격(`canDecide`)이 한다.
    expect(approvalWaits([admit, adminOnly], CH_DM).map(wait => wait.runId)).toEqual(['run-admin']);
    expect(approvalGates([adminOnly], CH_DM, CALLER).get('ap-admin')?.canDecide).toBe(false);
  });
});

describe('폰 메시지 미전달 안내 (notDeliveredTo)', () => {
  const renderRow = (viewerId: string, message: Message) => {
    const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
    const viewer = {id: viewerId, workspaceId: WS, displayName: '회원'} as Member;
    return render(
      <QueryClientProvider client={client}>
        <SessionProvider member={viewer}>
          <MessageRow
            message={message}
            startsGroup
            directory={directory}
            chips={[]}
            pinned={false}
            unfurls={[]}
            nowMs={NOW}
            viewerMemberId={viewerId}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );
  };

  const NOTICE = '허락을 기다리는 중이라 이 글은 아직 전해지지 않아요';
  const held = [{agentMemberId: AGENT, reason: 'awaiting_consent'}];

  it.each([
    ['보낸 사람에게는 안내 줄이 선다', CALLER, held, NOTICE],
    ['다른 사람에게는 서지 않는다', PEER, held, null],
    ['이 칸을 모르는 서버에는 서지 않는다', CALLER, undefined, null],
  ] as const)('%s', async (_name, viewerId, notDeliveredTo, notice) => {
    const view = renderRow(viewerId, {
      id: 'm-1',
      channelId: CH_DM,
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: CALLER,
      type: 'text',
      body: '@코메토 확인해 줘',
      createdAtMs: NOW,
      notDeliveredTo,
    } as Message);
    await waitQuiet();
    if (notice === null) expect(view.queryByTestId('message-not-delivered')).toBeNull();
    else expect(view.getByTestId('message-not-delivered')).toHaveTextContent(notice);
  });
});
