import type {Channel, MessageSearchHit, RosterMember} from '@momo/core/lib/api';
import {
  dmEntry,
  mentionEntry,
  serverEntry,
  taskEntry,
  threadEntry,
  type MailboxEntry,
} from '@momo/core/features/inbox/mailbox';
import {
  approvalItem,
  resolveActorNames,
  runItem,
} from '@momo/core/features/inbox/model';
import {
  makeDirectory,
  memberFor,
  memberNameParts,
  missingMemberLabelKey,
} from '@momo/core/features/workspace/directory';
import React from 'react';
import {Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';

import {Screen} from '../src/design/atoms';
import {
  feedChannelSource,
  FeedChip,
  FeedChipRow,
  FeedListRow,
  FeedWell,
} from '../src/design/feedRowParts';
import {useStyles} from '../src/design/theme';
import {FEED_ROW, font, line, radius, space, TOUCH_TARGET, type Palette} from '../src/design/tokens';
import {
  feedItemRowView,
  mailboxRowView,
  teamMemoryNoticeRowView,
} from '../src/features/inbox/inboxRowModel';
import {ChannelRow, PersonRow, ResultRow} from '../src/features/search/SearchRows';
import {useFormatMessage} from '../src/i18n/useFormatMessage';

// =============================================================================
// 인박스 · 검색 공용 줄 표본 캡처 하네스 (#7511 IFS-1: R1~R17 · S1~S3).
//
// 실제 배송되는 `FeedWell` · `FeedChipRow` · `FeedChip` · `FeedListRow` · `ChannelRow` ·
// `PersonRow` · `ResultRow` · `inboxRowModel` 로 모든 표본을 세운다. R16(업무 배정)은
// 시험·캡처 전용 틀만 두고 실제 인박스 데이터 흐름에는 연결하지 않는다. 이름은 모두 가상 인물이다.
//
//   -momoMeasure FEEDROWS-COMPACT | FEEDROWS | FEEDROWS-SEARCH
//   (라이트 판: LIGHT-FEEDROWS-COMPACT · LIGHT-FEEDROWS · LIGHT-FEEDROWS-SEARCH)
// =============================================================================

const WS = '00000000-0000-7000-8000-0000000f7511';
const NOW = 1_730_800_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function makeMember(
  index: number,
  displayName: string,
  handle: string,
  kind: 'human' | 'agent' = 'human',
): RosterMember {
  return {
    id: `00000000-0000-7000-8000-0000007511${index.toString(16).padStart(2, '0')}`,
    workspaceId: WS,
    kind,
    status: 'active',
    displayName,
    handle,
    channelCount: 2,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

export const SPECIMEN_SELF = makeMember(1, '한지후', 'jihu');
export const SPECIMEN_DAON = makeMember(2, '다온', 'daon');
export const SPECIMEN_SEOYEON = makeMember(3, '한서연', 'seoyeon');
export const SPECIMEN_JIHU2 = makeMember(4, '이지후', 'lee-jihu');
export const SPECIMEN_HARU = makeMember(5, '하루', 'haru');
export const SPECIMEN_LUNA = makeMember(6, '루나', 'luna');
export const SPECIMEN_SAEBOM = makeMember(7, '새봄', 'saebom');
export const SPECIMEN_BOT = makeMember(8, '김인턴', 'kim-intern', 'agent');
export const SPECIMEN_COMETO = makeMember(9, '코메토', 'cometo', 'agent');
export const SPECIMEN_LUNA_BOT = makeMember(10, '루나 도우미', 'luna-helper', 'agent');

export const SPECIMEN_ROSTER: readonly RosterMember[] = [
  SPECIMEN_SELF,
  SPECIMEN_DAON,
  SPECIMEN_SEOYEON,
  SPECIMEN_JIHU2,
  SPECIMEN_HARU,
  SPECIMEN_LUNA,
  SPECIMEN_SAEBOM,
  SPECIMEN_BOT,
  SPECIMEN_COMETO,
  SPECIMEN_LUNA_BOT,
];
export const SPECIMEN_DIRECTORY = makeDirectory([...SPECIMEN_ROSTER]);

const CH_AGENT_LAB: Channel = {
  id: '00000000-0000-7000-8000-00000075c001',
  workspaceId: WS,
  kind: 'public',
  name: 'agent-lab',
  muted: false,
};
const CH_LAUNCH: Channel = {
  id: '00000000-0000-7000-8000-00000075c002',
  workspaceId: WS,
  kind: 'public',
  name: '출시-준비',
  muted: false,
};
const CH_DESIGN: Channel = {
  id: '00000000-0000-7000-8000-00000075c003',
  workspaceId: WS,
  kind: 'private',
  name: '디자인-리뷰',
  muted: false,
};
const CH_DM_DAON: Channel = {
  id: '00000000-0000-7000-8000-00000075d001',
  workspaceId: WS,
  kind: 'dm',
  memberIds: [SPECIMEN_SELF.id, SPECIMEN_DAON.id],
  muted: false,
};
const CH_DM_GROUP: Channel = {
  id: '00000000-0000-7000-8000-00000075d002',
  workspaceId: WS,
  kind: 'dm',
  memberIds: [SPECIMEN_SELF.id, SPECIMEN_SEOYEON.id, SPECIMEN_JIHU2.id, SPECIMEN_HARU.id],
  muted: false,
};
const CH_DM_BOT: Channel = {
  id: '00000000-0000-7000-8000-00000075d003',
  workspaceId: WS,
  kind: 'dm',
  memberIds: [SPECIMEN_SELF.id, SPECIMEN_BOT.id],
  muted: false,
};

const SEARCH_HIT_HUMAN: MessageSearchHit = {
  channelId: CH_LAUNCH.id,
  messageId: 'specimen-hit-1',
  seq: 101,
  authorMemberId: SPECIMEN_HARU.id,
  createdAtMs: NOW - 2 * DAY,
  snippet: '루나 쪽 배포는 내일 오전으로 잡았어요. 확인 부탁해요.',
  matchOffset: 0,
};

const SEARCH_HIT_AGENT: MessageSearchHit = {
  channelId: CH_AGENT_LAB.id,
  messageId: 'specimen-hit-2',
  seq: 102,
  authorMemberId: SPECIMEN_BOT.id,
  createdAtMs: NOW - DAY,
  snippet: '루나 배포 체크리스트 초안을 정리해 올려 두었어요.',
  matchOffset: 0,
};

const SEARCH_HIT_DM: MessageSearchHit = {
  channelId: CH_DM_BOT.id,
  messageId: 'specimen-hit-3',
  seq: 103,
  authorMemberId: SPECIMEN_BOT.id,
  createdAtMs: NOW - 3 * DAY,
  snippet: '말씀하신 루나 일정표를 정리해서 보내 드렸어요.',
  matchOffset: 5,
};

function PillButton({
  label,
  primary = false,
  testID,
}: {
  label: string;
  primary?: boolean;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => {}}
      style={[styles.pill, primary && styles.pillPrimary]}
      testID={testID}>
      <Text numberOfLines={1} style={[styles.pillText, primary && styles.pillTextPrimary]}>
        {label}
      </Text>
    </Pressable>
  );
}

export type FeedRowSurfaceWhich = 'compact' | 'all' | 'search';

export function FeedRowSurface({which}: {which: FeedRowSurfaceWhich}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const missingLabel = formatMessage(missingMemberLabelKey(SPECIMEN_DIRECTORY));
  const actorOf = (member: RosterMember) => resolveActorNames(member, missingLabel);
  const actorForId = (memberId: string) =>
    resolveActorNames(memberFor(SPECIMEN_DIRECTORY, memberId), missingLabel);

  // R1: 1:1 DM (상대가 마지막으로 말함, 안 읽음 · 서버 경로)
  const r1Entry: MailboxEntry = serverEntry(
    {
      id: 'specimen-r1',
      kind: 'dm',
      reasons: ['dm'],
      channel: {id: CH_DM_DAON.id, name: null, kind: 'dm'},
      message: {
        id: 'm-r1',
        seq: 12,
        authorMemberId: SPECIMEN_DAON.id,
        preview: '내일 회의 10시로 옮겨도 괜찮을까요?',
        deleted: false,
      },
      actorMemberId: SPECIMEN_DAON.id,
      createdAtMs: NOW - 12 * MIN,
      readAtMs: null,
    },
    {
      actor: actorOf(SPECIMEN_DAON),
      channelLabel: SPECIMEN_DAON.displayName,
      place: {kind: 'dm', names: [SPECIMEN_DAON.displayName]},
      nowMs: NOW,
      formatMessage,
    },
  );
  const r1 = mailboxRowView({
    entry: r1Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_DM_DAON,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R1b: 1:1 DM (내가 마지막으로 말함, 읽음 · 대체 경로 dmEntry)
  const r1bEntry = dmEntry({
    formatMessage,
    channelId: CH_DM_DAON.id,
    channelLabel: SPECIMEN_DAON.displayName,
    place: {kind: 'dm', names: [SPECIMEN_DAON.displayName]},
    readState: {
      channelId: CH_DM_DAON.id,
      lastReadSeq: 13,
      latestSeq: 13,
      unreadCount: 0,
      mentionCount: 0,
      markedUnreadBeforeSeq: null,
    },
    messages: [
      {
        id: 'm-r1b',
        channelId: CH_DM_DAON.id,
        seq: 13,
        hlcTs: 13,
        hlcCount: 0,
        authorMemberId: SPECIMEN_SELF.id,
        type: 'text',
        body: '좋아요, 10시로 할게요',
        state: 'sent',
        createdAtMs: NOW - 30 * MIN,
      },
    ],
    selfMemberId: SPECIMEN_SELF.id,
    actorFor: actorForId,
    nowMs: NOW,
  })!;
  const r1b = mailboxRowView({
    entry: r1bEntry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_DM_DAON,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R2: 그룹 DM (이름 최대 2개 + 남은 인원, 미리보기 글쓴이)
  const r2Entry = serverEntry(
    {
      id: 'specimen-r2',
      kind: 'dm',
      reasons: ['dm'],
      channel: {id: CH_DM_GROUP.id, name: null, kind: 'dm'},
      message: {
        id: 'm-r2',
        seq: 21,
        authorMemberId: SPECIMEN_SEOYEON.id,
        preview: '시안 파일 올려 둘게요',
        deleted: false,
      },
      actorMemberId: SPECIMEN_SEOYEON.id,
      createdAtMs: NOW - 3 * HOUR,
      readAtMs: null,
    },
    {
      actor: actorOf(SPECIMEN_SEOYEON),
      channelLabel: '한서연, 이지후, 하루',
      place: {kind: 'dm', names: ['한서연', '이지후', '하루']},
      nowMs: NOW,
      formatMessage,
    },
  );
  const r2 = mailboxRowView({
    entry: r2Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_DM_GROUP,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R3: 멘션 · 채널 (에이전트 표시 이름, 핸들 가림 0)
  const r3Entry = mentionEntry(
    formatMessage,
    {
      id: 'm-r3',
      channelId: CH_AGENT_LAB.id,
      seq: 30,
      hlcTs: 30,
      hlcCount: 0,
      authorMemberId: SPECIMEN_BOT.id,
      type: 'text',
      body: '@운영 담당 배포 전 체크리스트 초안을 올렸어요.',
      state: 'sent',
      createdAtMs: NOW - 4 * MIN,
    },
    actorOf(SPECIMEN_BOT),
    '#agent-lab',
    NOW,
    {kind: 'channel', name: 'agent-lab'},
  );
  const r3 = mailboxRowView({
    entry: r3Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_AGENT_LAB,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R4: 멘션 · 스레드 안
  const r4Entry = mentionEntry(
    formatMessage,
    {
      id: 'm-r4',
      channelId: CH_LAUNCH.id,
      seq: 31,
      hlcTs: 31,
      hlcCount: 0,
      rootId: 'm-root-r4',
      authorMemberId: SPECIMEN_LUNA.id,
      type: 'text',
      body: '@나 이 부분 문구만 봐 주실 수 있을까요?',
      state: 'sent',
      createdAtMs: NOW - 25 * MIN,
    },
    actorOf(SPECIMEN_LUNA),
    '#출시-준비',
    NOW,
    {kind: 'channel', name: '출시-준비'},
  );
  const r4 = mailboxRowView({
    entry: r4Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_LAUNCH,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R5: 답글 (읽음)
  const r5Entry = serverEntry(
    {
      id: 'specimen-r5',
      kind: 'reply_to_me',
      reasons: ['reply_to_me'],
      channel: {id: CH_DESIGN.id, name: '디자인-리뷰', kind: 'private'},
      message: {
        id: 'm-r5',
        seq: 40,
        authorMemberId: SPECIMEN_SAEBOM.id,
        preview: '좋아요, 카드 안 단추도 높이 44로 같이 맞출게요.',
        deleted: false,
      },
      actorMemberId: SPECIMEN_SAEBOM.id,
      createdAtMs: NOW - 2 * HOUR,
      readAtMs: NOW - HOUR,
    },
    {
      actor: actorOf(SPECIMEN_SAEBOM),
      channelLabel: '#디자인-리뷰',
      place: {kind: 'channel', name: '디자인-리뷰'},
      nowMs: NOW,
      formatMessage,
    },
  );
  const r5 = mailboxRowView({
    entry: r5Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_DESIGN,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R6: 스레드 (안 읽음, 줄별 안 읽은 수 알약 0)
  const r6Entry = threadEntry({
    formatMessage,
    channelLabel: '#출시-준비',
    place: {kind: 'channel', name: '출시-준비'},
    readState: {
      channelId: CH_LAUNCH.id,
      lastReadSeq: 20,
      latestSeq: 45,
      unreadCount: 3,
      mentionCount: 0,
      markedUnreadBeforeSeq: null,
    },
    root: {
      id: 'm-r6-root',
      channelId: CH_LAUNCH.id,
      seq: 10,
      hlcTs: 10,
      hlcCount: 0,
      authorMemberId: SPECIMEN_SELF.id,
      type: 'text',
      body: 'QA 일정',
      state: 'sent',
      createdAtMs: NOW - 4 * HOUR,
      thread: {reply_count: 3, last_reply_seq: 45, last_reply_at: NOW - 40 * MIN},
    },
    lastReply: {
      id: 'm-r6-reply',
      channelId: CH_LAUNCH.id,
      seq: 45,
      hlcTs: 45,
      hlcCount: 0,
      rootId: 'm-r6-root',
      authorMemberId: SPECIMEN_HARU.id,
      type: 'text',
      body: '좋아요, 그 일정이면 QA를 목요일에 끝낼 수 있어요.',
      state: 'sent',
      createdAtMs: NOW - 40 * MIN,
    },
    selfMemberId: SPECIMEN_SELF.id,
    actorFor: actorForId,
    nowMs: NOW,
  })!;
  const r6 = mailboxRowView({
    entry: r6Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_LAUNCH,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R7: 에이전트 DM · 읽음
  const r7Entry = dmEntry({
    formatMessage,
    channelId: CH_DM_BOT.id,
    channelLabel: SPECIMEN_BOT.displayName,
    place: {kind: 'dm', names: [SPECIMEN_BOT.displayName]},
    readState: {
      channelId: CH_DM_BOT.id,
      lastReadSeq: 5,
      latestSeq: 5,
      unreadCount: 0,
      mentionCount: 0,
      markedUnreadBeforeSeq: null,
    },
    messages: [
      {
        id: 'm-r7',
        channelId: CH_DM_BOT.id,
        seq: 5,
        hlcTs: 5,
        hlcCount: 0,
        authorMemberId: SPECIMEN_BOT.id,
        type: 'text',
        body: '요청하신 주간 요약을 정리했어요. 확인해 보시겠어요?',
        state: 'sent',
        createdAtMs: NOW - DAY,
      },
    ],
    selfMemberId: SPECIMEN_SELF.id,
    actorFor: actorForId,
    nowMs: NOW,
  })!;
  const r7 = mailboxRowView({
    entry: r7Entry,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_DM_BOT,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R8: 처리할 일 · 승인 요청 (단추 줄)
  const r8Task = approvalItem(
    formatMessage,
    {
      id: 'ap-r8',
      workspaceId: WS,
      runId: 'run-r8',
      channelId: CH_AGENT_LAB.id,
      requestedBy: SPECIMEN_BOT.id,
      actionType: 'tool_call',
      toolName: 'work.session.end',
      status: 'pending',
      expiresAtMs: NOW + 10 * MIN,
      decisionReason: '작업 세션을 끝낼게요. 끝내면 되돌릴 수 없어요.',
    },
    actorOf(SPECIMEN_BOT),
    'agent-lab',
    NOW,
  );
  const r8 = mailboxRowView({
    entry: taskEntry(formatMessage, r8Task, NOW)!,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_AGENT_LAB,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R9: 처리할 일 · 이모티콘 세트 카드
  const r9Task = approvalItem(
    formatMessage,
    {
      id: 'ap-r9',
      workspaceId: WS,
      runId: 'run-r9',
      channelId: CH_DESIGN.id,
      requestedBy: SPECIMEN_COMETO.id,
      actionType: 'expression_set',
      status: 'pending',
      expiresAtMs: NOW + 3 * HOUR,
      decisionReason: '세트 여덟 장을 만들었어요. 칸을 골라 주세요.',
    },
    actorOf(SPECIMEN_COMETO),
    '디자인-리뷰',
    NOW,
  );
  const r9 = mailboxRowView({
    entry: taskEntry(formatMessage, r9Task, NOW)!,
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
    channel: CH_DESIGN,
    selfMemberId: SPECIMEN_SELF.id,
  });

  // R10 · R11: 팀 기억 관리자 알림 2종
  const r10 = teamMemoryNoticeRowView({
    notice: {
      id: 'tm-r10',
      kind: 'rollout_required',
      summaryLine: '',
      createdAtMs: NOW - HOUR,
      readAtMs: null,
    },
    nowMs: NOW,
    formatMessage,
  });
  const r11 = teamMemoryNoticeRowView({
    notice: {
      id: 'tm-r11',
      kind: 'teammate_call_enabled',
      summaryLine: '',
      agentMemberId: SPECIMEN_BOT.id,
      createdAtMs: NOW - 2 * HOUR,
      readAtMs: NOW - HOUR,
    },
    agentName: SPECIMEN_BOT.displayName,
    nowMs: NOW,
    formatMessage,
  });

  // R15: 에이전트 결과 (run)
  const r15 = feedItemRowView({
    item: runItem(
      formatMessage,
      {
        id: 'run-r15',
        workspaceId: WS,
        channelId: CH_AGENT_LAB.id,
        agentMemberId: SPECIMEN_COMETO.id,
        status: 'succeeded',
        stepCount: 3,
        maxSteps: 10,
        createdAtMs: NOW - DAY,
        startedAtMs: NOW - DAY,
        finishedAtMs: NOW - DAY,
        updatedAtMs: NOW - DAY,
        input: {title: '로그 정리'},
      },
      actorOf(SPECIMEN_COMETO),
      'agent-lab',
      NOW,
    ),
    formatMessage,
    directory: SPECIMEN_DIRECTORY,
  });

  const searchBlock = (
    <FeedWell testID="specimen-well-search">
      <ResultRow
        hit={SEARCH_HIT_HUMAN}
        query="루나"
        channelTitle={feedChannelSource({channel: CH_LAUNCH, formatMessage})}
        authorName={memberNameParts(SPECIMEN_DIRECTORY, SEARCH_HIT_HUMAN.authorMemberId, '').name}
        directory={SPECIMEN_DIRECTORY}
        onPress={() => {}}
      />
      <ResultRow
        hit={SEARCH_HIT_AGENT}
        query="루나"
        channelTitle={feedChannelSource({channel: CH_AGENT_LAB, formatMessage})}
        authorName={memberNameParts(SPECIMEN_DIRECTORY, SEARCH_HIT_AGENT.authorMemberId, '').name}
        directory={SPECIMEN_DIRECTORY}
        onPress={() => {}}
      />
      <ResultRow
        hit={SEARCH_HIT_DM}
        query="루나"
        channelTitle={feedChannelSource({channel: CH_DM_BOT, formatMessage})}
        authorName={memberNameParts(SPECIMEN_DIRECTORY, SEARCH_HIT_DM.authorMemberId, '').name}
        directory={SPECIMEN_DIRECTORY}
        onPress={() => {}}
      />
      <ChannelRow
        directory={SPECIMEN_DIRECTORY}
        id="s2-pub"
        name="루나-프로젝트"
        isPrivate={false}
        ranges={[[0, 2]]}
        onPress={() => {}}
      />
      <ChannelRow
        directory={SPECIMEN_DIRECTORY}
        id="s2-priv"
        name="루나-디자인"
        isPrivate={true}
        ranges={[[0, 2]]}
        onPress={() => {}}
      />
      <PersonRow
        member={SPECIMEN_LUNA}
        directory={SPECIMEN_DIRECTORY}
        nameRanges={[[0, 2]]}
        handleRanges={[]}
        onPress={() => {}}
      />
      <PersonRow
        member={SPECIMEN_LUNA_BOT}
        directory={SPECIMEN_DIRECTORY}
        nameRanges={[[0, 2]]}
        handleRanges={[]}
        onPress={() => {}}
      />
    </FeedWell>
  );

  if (which === 'search') {
    return (
      <Screen>
        <ScrollView contentContainerStyle={styles.scroll} testID="specimen-search">
          <FeedChipRow scrollable accessibilityLabel="찾을 종류" testID="specimen-search-chips">
            <FeedChip label="전체" selected onPress={() => {}} />
            <FeedChip label="메시지" onPress={() => {}} />
            <FeedChip label="채널" onPress={() => {}} />
            <FeedChip label="사람" onPress={() => {}} />
          </FeedChipRow>
          {searchBlock}
        </ScrollView>
      </Screen>
    );
  }

  if (which === 'compact') {
    return (
      <Screen>
        <ScrollView contentContainerStyle={styles.scroll} testID="specimen-compact">
          <FeedChipRow scrollable accessibilityLabel="인박스 거르기" testID="specimen-chips">
            <FeedChip label="전체" selected onPress={() => {}} testID="specimen-chip-all" />
            <FeedChip label="처리할 일" count={3} onPress={() => {}} testID="specimen-chip-tasks" />
            <FeedChip label="멘션" count={1} onPress={() => {}} testID="specimen-chip-mentions" />
            <FeedChip label="DM" onPress={() => {}} testID="specimen-chip-dm" />
          </FeedChipRow>
          <FeedWell testID="specimen-well-compact">
            <FeedListRow {...r1} onPress={() => {}} testID="specimen-r1" />
            <FeedListRow {...r1b} onPress={() => {}} testID="specimen-r1b" />
            <FeedListRow {...r3} onPress={() => {}} testID="specimen-r3" />
            <FeedListRow
              {...r8}
              onPress={() => {}}
              actions={
                <View style={styles.actionsRow}>
                  <PillButton label={formatMessage('timeline.approval.reject')} testID="specimen-r8-reject" />
                  <PillButton label={formatMessage('timeline.approval.approve')} primary testID="specimen-r8-approve" />
                </View>
              }
              testID="specimen-r8"
            />
            <ResultRow
              hit={SEARCH_HIT_HUMAN}
              query="루나"
              channelTitle={feedChannelSource({channel: CH_LAUNCH, formatMessage})}
              authorName={memberNameParts(SPECIMEN_DIRECTORY, SEARCH_HIT_HUMAN.authorMemberId, '').name}
              directory={SPECIMEN_DIRECTORY}
              onPress={() => {}}
            />
            <FeedListRow {...r1} pressed onPress={() => {}} testID="specimen-r17-pressed" />
          </FeedWell>
        </ScrollView>
      </Screen>
    );
  }

  // which === 'all': R1~R17 + S1~S3 전체 표본
  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.scroll} testID="specimen-all">
        <FeedChipRow scrollable accessibilityLabel="인박스 거르기" testID="specimen-chips">
          <FeedChip label="전체" selected onPress={() => {}} testID="specimen-chip-all" />
          <FeedChip label="처리할 일" count={3} onPress={() => {}} testID="specimen-chip-tasks" />
          <FeedChip label="멘션" count={120} onPress={() => {}} testID="specimen-chip-mentions" />
          <FeedChip label="DM" onPress={() => {}} testID="specimen-chip-dm" />
        </FeedChipRow>

        <FeedWell testID="specimen-well-inbox">
          <FeedListRow {...r1} onPress={() => {}} testID="specimen-r1" />
          <FeedListRow {...r1b} onPress={() => {}} testID="specimen-r1b" />
          <FeedListRow {...r2} onPress={() => {}} testID="specimen-r2" />
          <FeedListRow {...r3} onPress={() => {}} testID="specimen-r3" />
          <FeedListRow {...r4} onPress={() => {}} testID="specimen-r4" />
          <FeedListRow {...r5} onPress={() => {}} testID="specimen-r5" />
          <FeedListRow {...r6} onPress={() => {}} testID="specimen-r6" />
          <FeedListRow {...r7} onPress={() => {}} testID="specimen-r7" />
          <FeedListRow
            {...r8}
            onPress={() => {}}
            actions={
              <View style={styles.actionsRow}>
                <PillButton label={formatMessage('timeline.approval.reject')} />
                <PillButton label={formatMessage('timeline.approval.approve')} primary />
              </View>
            }
            testID="specimen-r8"
          />
          <FeedListRow
            {...r9}
            onPress={() => {}}
            actions={
              <View style={styles.actionsRow}>
                <PillButton label={formatMessage('inbox.approval.open')} />
              </View>
            }
            testID="specimen-r9"
          />
          <FeedListRow {...r10} onPress={() => {}} testID="specimen-r10" />
          <FeedListRow {...r11} onPress={() => {}} testID="specimen-r11" />
          <FeedListRow
            lead={{kind: 'tile', icon: 'signal', tone: 'signal'}}
            title="QA 피드백"
            source="안 집힌 신호 · qa-피드백"
            time="15분 전"
            preview="15분째 아무도 집지 않았어요: 로그인 뒤 빈 화면이 떠요"
            unread
            onPress={() => {}}
            actions={
              <View style={styles.actionsRow}>
                <PillButton label="내가 맡을게요" primary />
                <PillButton label="신호 열기" />
              </View>
            }
            accessibilityLabel="안 읽음, 안 집힌 신호 · qa-피드백, QA 피드백, 15분 전, 15분째 아무도 집지 않았어요"
            testID="specimen-r12"
          />
          <FeedListRow
            lead={{kind: 'tile', icon: 'pullRequest', tone: 'ok'}}
            title={SPECIMEN_COMETO.displayName}
            source="확인 기다림 · qa-피드백"
            time="방금"
            preview="PR #345를 올렸어요. 머지 전에 확인해 주세요."
            unread
            onPress={() => {}}
            actions={
              <View style={styles.actionsRow}>
                <PillButton label="PR 열기" primary />
              </View>
            }
            accessibilityLabel="안 읽음, 확인 기다림 · qa-피드백, 코메토, 방금, PR #345를 올렸어요"
            testID="specimen-r13"
          />
          <FeedListRow
            lead={{kind: 'tile', icon: 'signal', tone: 'warn'}}
            title="QA 피드백"
            source="주소가 멈춤 · qa-피드백"
            time="어제"
            preview="자동 실행이 멈췄어요. 실행이 3번 이어서 실패했어요."
            unread
            onPress={() => {}}
            actions={
              <View style={styles.actionsRow}>
                <PillButton label="주소 보기" />
              </View>
            }
            accessibilityLabel="안 읽음, 주소가 멈춤 · qa-피드백, QA 피드백, 어제, 자동 실행이 멈췄어요"
            testID="specimen-r14"
          />
          <FeedListRow {...r15} onPress={() => {}} testID="specimen-r15" />
          {/* R16: 시험·캡처 전용 업무 틀 — 실제 인박스 유입은 0건 */}
          <FeedListRow
            lead={{kind: 'tile', icon: 'work', tone: 'neutral'}}
            title="로그인 화면 빈 화면 고치기"
            source={formatMessage('inbox.row.sourceWorkAssigned')}
            time="20분 전"
            preview="한서연 님이 맡겼어요 · 기한 금요일"
            unread
            onPress={() => {}}
            actions={
              <View style={styles.actionsRow}>
                <PillButton label={formatMessage('inbox.approval.open')} />
              </View>
            }
            accessibilityLabel={`안 읽음, ${formatMessage('inbox.row.sourceWorkAssigned')}, 로그인 화면 빈 화면 고치기`}
            testID="specimen-r16"
          />
          <FeedListRow {...r1} pressed onPress={() => {}} testID="specimen-r17" />
        </FeedWell>

        {searchBlock}
      </ScrollView>
    </Screen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    scroll: {
      gap: space.md,
      paddingBottom: space.xl,
    },
    actionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: FEED_ROW.actionsGap,
    },
    pill: {
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.md,
      borderRadius: radius.pill,
      backgroundColor: color.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pillPrimary: {
      backgroundColor: color.primary,
    },
    pillText: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.text,
    },
    pillTextPrimary: {
      color: color.onPrimary,
    },
  });
