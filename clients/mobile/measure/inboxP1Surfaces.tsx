import type {Approval, Channel, Member, ReadState, RosterMember} from '@momo/core/lib/api';
import type {ServerInboxPage, TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import {apiBase} from '@momo/core/runtime/host';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import React, {useMemo} from 'react';

import type {InboxSignalItem} from '../src/features/inbox/inboxSignalModel';
import {workspaceKeys} from '../src/features/workspace/queries';
import InboxScreen from '../src/screens/InboxScreen';
import {SessionProvider} from '../src/session/useSession';

// =============================================================================
// 인박스 P1-A 화면 검수 캡처 하네스 (#7512 IFS-2, 12-15 확정 시안 P1-A1 ~ A4).
//
// 실제 배송되는 `InboxScreen` 에 시드 쿼리 캐시만 채워 다섯 장면을 찍는다.
//
//   -momoMeasure INBOX-P1-FULL     (라이트: LIGHT-INBOX-P1-FULL)     P1-A1 가득 찬 목록
//   -momoMeasure INBOX-P1-NOTICES  (라이트: LIGHT-INBOX-P1-NOTICES)  P1-A2 알림 2개
//   -momoMeasure INBOX-P1-EMPTY    (라이트: LIGHT-INBOX-P1-EMPTY)    P1-A3 빈 목록
//   -momoMeasure INBOX-P1-TODO     (라이트: LIGHT-INBOX-P1-TODO)     P1-A4 처리할 일 선택
//   -momoMeasure INBOX-P1-CONFIRM  (라이트: LIGHT-INBOX-P1-CONFIRM)  승인 확인 1회 장면
// =============================================================================

export type InboxP1SurfaceWhich = 'full' | 'notices' | 'empty' | 'todo' | 'confirm';

const WS = '00000000-0000-7000-8000-0000000f7512';
const APPROVAL_PENDING_ID = '00000000-0000-7000-8000-0000007512a1';
const APPROVAL_SETTLED_ID = '00000000-0000-7000-8000-0000007512a2';
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function makeMember(
  index: number,
  displayName: string,
  handle: string,
  kind: 'human' | 'agent' = 'human',
  extra: Partial<RosterMember> = {},
): RosterMember {
  return {
    id: `00000000-0000-7000-8000-0000007512${index.toString(16).padStart(2, '0')}`,
    workspaceId: WS,
    kind,
    status: 'active',
    displayName,
    handle,
    channelCount: 3,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...extra,
  };
}

const SELF_ROSTER = makeMember(1, '한지후', 'jihu', 'human', {role: 'owner'});
const DAON = makeMember(2, '다온', 'daon');
const SEOYEON = makeMember(3, '한서연', 'seoyeon');
const JIHU2 = makeMember(4, '이지후', 'lee-jihu');
const HARU = makeMember(5, '하루', 'haru');
const SAEBOM = makeMember(6, '새봄', 'saebom');
const BOT = makeMember(7, '김인턴', 'kim-intern', 'agent', {ownerHumanId: SELF_ROSTER.id});
const CODE_REVIEW = makeMember(8, '코드 리뷰', 'code-review', 'agent', {
  ownerHumanId: SELF_ROSTER.id,
});

const ROSTER: RosterMember[] = [
  SELF_ROSTER,
  DAON,
  SEOYEON,
  JIHU2,
  HARU,
  SAEBOM,
  BOT,
  CODE_REVIEW,
];

const SELF_MEMBER: Member = {
  id: SELF_ROSTER.id,
  workspaceId: WS,
  kind: 'human',
  displayName: SELF_ROSTER.displayName,
  handle: SELF_ROSTER.handle,
};

const CH_AGENT_LAB = '00000000-0000-7000-8000-0000007512c1';
const CH_RELEASE = '00000000-0000-7000-8000-0000007512c2';
const CH_DESIGN = '00000000-0000-7000-8000-0000007512c3';
const DM_DAON = '00000000-0000-7000-8000-0000007512d1';
const DM_GROUP = '00000000-0000-7000-8000-0000007512d2';
const DM_BOT = '00000000-0000-7000-8000-0000007512d3';

const CHANNELS: Channel[] = [
  {id: CH_AGENT_LAB, workspaceId: WS, kind: 'public', name: 'agent-lab', muted: false},
  {id: CH_RELEASE, workspaceId: WS, kind: 'public', name: '출시-준비', muted: false},
  {id: CH_DESIGN, workspaceId: WS, kind: 'public', name: '디자인-리뷰', muted: false},
  {
    id: DM_DAON,
    workspaceId: WS,
    kind: 'dm',
    memberIds: [SELF_ROSTER.id, DAON.id],
    muted: false,
  },
  {
    id: DM_GROUP,
    workspaceId: WS,
    kind: 'dm',
    memberIds: [SELF_ROSTER.id, SEOYEON.id, JIHU2.id, HARU.id],
    muted: false,
  },
  {
    id: DM_BOT,
    workspaceId: WS,
    kind: 'dm',
    memberIds: [SELF_ROSTER.id, BOT.id],
    muted: false,
  },
];

function buildSeededClient(which: InboxP1SurfaceWhich, nowMs: number): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {retry: false, enabled: false, gcTime: 0, staleTime: Infinity},
      mutations: {retry: false},
    },
  });

  const pendingApproval: Approval = {
    id: APPROVAL_PENDING_ID,
    workspaceId: WS,
    runId: 'run-p1-1',
    channelId: CH_AGENT_LAB,
    requestedBy: BOT.id,
    actionType: 'tool_call',
    toolName: 'work.session.end',
    status: 'pending',
    expiresAtMs: nowMs + HOUR,
    createdAtMs: nowMs - 8 * MIN,
  };

  const settledApproval: Approval = {
    id: APPROVAL_SETTLED_ID,
    workspaceId: WS,
    runId: 'run-p1-2',
    channelId: CH_AGENT_LAB,
    requestedBy: BOT.id,
    actionType: 'tool_call',
    toolName: 'work.session.end',
    status: 'approved',
    decidedBy: SELF_ROSTER.id,
    decidedAtMs: nowMs - DAY,
    expiresAtMs: nowMs - DAY + HOUR,
    createdAtMs: nowMs - DAY - 10 * MIN,
  };

  const noticeRollout: TeamMemoryAdminNotice = {
    id: 'tm-notice-1',
    kind: 'rollout_required',
    summaryLine: 'rollout',
    createdAtMs: nowMs - HOUR,
    readAtMs: null,
  };

  const noticeTeammate: TeamMemoryAdminNotice = {
    id: 'tm-notice-2',
    kind: 'teammate_call_enabled',
    agentMemberId: CODE_REVIEW.id,
    summaryLine: 'teammate',
    createdAtMs: nowMs - 2 * HOUR,
    readAtMs: nowMs - 90 * MIN,
  };

  const fullItems: ServerInboxPage['items'] = [
    {
      id: 'item-mention-1',
      kind: 'mention',
      reasons: ['mention'],
      channel: {id: CH_AGENT_LAB, name: 'agent-lab', kind: 'public'},
      message: {
        id: 'm-1',
        seq: 11,
        authorMemberId: BOT.id,
        preview: '@운영 담당 배포 전 체크리스트 초안을 올렸어요. 세 번째 항목만 확인해 주세요.',
        deleted: false,
      },
      actorMemberId: BOT.id,
      createdAtMs: nowMs - 4 * MIN,
      readAtMs: null,
    },
    {
      id: 'item-dm-1',
      kind: 'dm',
      reasons: ['dm'],
      channel: {id: DM_DAON, name: null, kind: 'dm'},
      message: {
        id: 'm-2',
        seq: 5,
        authorMemberId: DAON.id,
        preview: '내일 회의 10시로 옮겨도 괜찮을까요?',
        deleted: false,
      },
      actorMemberId: DAON.id,
      createdAtMs: nowMs - 12 * MIN,
      readAtMs: null,
    },
    {
      id: 'item-thread-1',
      kind: 'thread_reply',
      reasons: ['thread_reply'],
      channel: {id: CH_RELEASE, name: '출시-준비', kind: 'public'},
      message: {
        id: 'm-3',
        seq: 8,
        authorMemberId: HARU.id,
        preview: '좋아요, 그 일정이면 QA를 목요일에 끝낼 수 있어요.',
        deleted: false,
      },
      actorMemberId: HARU.id,
      createdAtMs: nowMs - 40 * MIN,
      readAtMs: null,
    },
    {
      id: 'item-dm-group',
      kind: 'dm',
      reasons: ['dm'],
      channel: {id: DM_GROUP, name: null, kind: 'dm'},
      message: {
        id: 'm-4',
        seq: 9,
        authorMemberId: SEOYEON.id,
        preview: '시안 파일 올려 둘게요',
        deleted: false,
      },
      actorMemberId: SEOYEON.id,
      createdAtMs: nowMs - 3 * HOUR,
      readAtMs: null,
    },
    {
      id: 'item-reply-1',
      kind: 'reply_to_me',
      reasons: ['reply_to_me'],
      channel: {id: CH_DESIGN, name: '디자인-리뷰', kind: 'public'},
      message: {
        id: 'm-5',
        seq: 4,
        authorMemberId: SAEBOM.id,
        preview: '좋아요, 카드 안 단추도 높이 44로 같이 맞출게요.',
        deleted: false,
      },
      actorMemberId: SAEBOM.id,
      createdAtMs: nowMs - 2 * HOUR,
      readAtMs: nowMs - HOUR,
    },
    {
      id: 'item-dm-bot-old',
      kind: 'dm',
      reasons: ['dm'],
      channel: {id: DM_BOT, name: null, kind: 'dm'},
      message: {
        id: 'm-6',
        seq: 2,
        authorMemberId: BOT.id,
        preview: '요청하신 주간 요약을 정리했어요. 확인해 보시겠어요?',
        deleted: false,
      },
      actorMemberId: BOT.id,
      createdAtMs: nowMs - DAY,
      readAtMs: nowMs - DAY + MIN,
    },
  ];

  const page: ServerInboxPage =
    which === 'empty'
      ? {items: [], nextCursor: null, unreadCount: 0, teamMemoryNotices: []}
      : which === 'notices'
        ? {
            items: [],
            nextCursor: null,
            unreadCount: 0,
            teamMemoryNotices: [noticeRollout, noticeTeammate],
          }
        : {
            items: which === 'full' ? fullItems : [],
            nextCursor: null,
            unreadCount: which === 'full' ? 4 : 0,
            teamMemoryNotices: which === 'confirm' ? [] : [noticeRollout],
          };

  const pendingApprovals =
    which === 'empty' || which === 'notices' ? [] : [pendingApproval];
  const approvedList = which === 'todo' ? [settledApproval] : [];
  const readStates: ReadState[] =
    which === 'full' || which === 'todo'
      ? [
          {
            channelId: CH_AGENT_LAB,
            lastReadSeq: 10,
            latestSeq: 11,
            unreadCount: 1,
            mentionCount: 1,
            markedUnreadBeforeSeq: null,
          },
        ]
      : [];

  client.setQueryData(workspaceKeys.roster(WS), ROSTER);
  client.setQueryData(workspaceKeys.channels(WS), CHANNELS);
  client.setQueryData(workspaceKeys.readState(WS), readStates);
  client.setQueryData(['inbox-surface', apiBase(), WS], 'present');
  client.setQueryData(['inbox', WS, 'all'], {pages: [page], pageParams: [undefined]});
  client.setQueryData(projectQueryKeys.confirmations(WS), {confirmations: [], arrivals: []});
  client.setQueryData(['approvals', WS, 'pending'], pendingApprovals);
  client.setQueryData(['approvals', WS, 'approved'], approvedList);
  client.setQueryData(['approvals', WS, 'rejected'], []);
  client.setQueryData(['approvals', WS, 'expired'], []);

  return client;
}

const NOOP = () => {};

export function InboxP1Surface({which}: {which: InboxP1SurfaceWhich}): React.JSX.Element {
  const nowMs = useMemo(() => Date.now(), []);
  const client = useMemo(() => buildSeededClient(which, nowMs), [which, nowMs]);
  const signals = useMemo<InboxSignalItem[]>(() => {
    if (which !== 'full' && which !== 'todo') return [];
    return [
      {
        id: 'sig-p1-1',
        kind: 'unclaimed',
        title: 'QA 피드백',
        channelName: 'qa-피드백',
        preview: '15분째 아무도 집지 않았어요: 로그인 뒤 빈 화면이 떠요',
        atMs: nowMs - 15 * MIN,
        unread: true,
        onClaim: NOOP,
        onOpen: NOOP,
      },
    ];
  }, [which, nowMs]);

  return (
    <QueryClientProvider client={client}>
      <SessionProvider member={SELF_MEMBER}>
        <InboxScreen
          active
          initialTab={which === 'todo' ? 'needs-action' : 'all'}
          initialConfirmApprovalId={which === 'confirm' ? APPROVAL_PENDING_ID : undefined}
          signals={signals}
          onOpenConversation={NOOP}
          onOpenTeamMemoryGrants={NOOP}
        />
      </SessionProvider>
    </QueryClientProvider>
  );
}
