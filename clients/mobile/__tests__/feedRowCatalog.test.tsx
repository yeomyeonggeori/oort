import fs from 'node:fs';
import path from 'node:path';
import {
  dmEntry,
  mentionEntry,
  serverEntry,
  taskEntry,
} from '@momo/core/features/inbox/mailbox';
import {
  actorToken,
  approvalItem,
  mentionItem,
  resolveActorNames,
} from '@momo/core/features/inbox/model';
import {dmNamesTitle} from '@momo/core/features/inbox/agentTalks';
import {mailboxPlace} from '@momo/core/features/inbox/source';
import {
  createLocaleService,
  resolveLocaleContext,
} from '@momo/core/i18n';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import {
  channelLabel,
  memberFor,
  missingMemberLabelKey,
} from '@momo/core/features/workspace/directory';
import type {Channel} from '@momo/core/lib/api';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import React from 'react';
import {Dimensions, Pressable, StyleSheet, Text, View} from 'react-native';

import {
  feedChannelSource,
  FeedChip,
  FeedChipRow,
  FeedLead,
  FeedListRow,
  FeedWell,
} from '../src/design/feedRowParts';
import {FixedScheme} from '../src/design/theme';
import {darkPalette, FEED_ROW, lightPalette, TOUCH_TARGET} from '../src/design/tokens';
import {
  feedItemRowView,
  mailboxRowView,
} from '../src/features/inbox/inboxRowModel';
import {ChannelRow, PersonRow, ResultRow} from '../src/features/search/SearchRows';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {
  FeedRowSurface,
  SPECIMEN_BOT,
  SPECIMEN_DAON,
  SPECIMEN_DIRECTORY,
  SPECIMEN_HARU,
  SPECIMEN_JIHU2,
  SPECIMEN_LUNA,
  SPECIMEN_LUNA_BOT,
  SPECIMEN_SELF,
  SPECIMEN_SEOYEON,
} from '../measure/feedRowSurfaces';

// =============================================================================
// 인박스 · 검색 공용 줄 · 칩 · 바탕 카드 계약 시험 (#7511 IFS-1: AC1 ~ AC7).
//
// R1~R17 · S1~S3 표본과 실제 부품(`FeedWell` · `FeedChip` · `FeedListRow` ·
// `inboxRowModel` · `SearchRows`)을 함께 재며, 어느 규격을 깨면 즉시 빨강이 되도록 단정한다.
// =============================================================================

const koFormat = createMessageService({
  messageLocale: 'ko-KR',
  catalog: koCatalog,
}).formatMessage;

const NOW = 1_730_800_000_000;
const CH_DM_DAON: Channel = {
  id: '00000000-0000-7000-8000-00000075d001',
  workspaceId: '00000000-0000-7000-8000-0000000f7511',
  kind: 'dm',
  memberIds: [SPECIMEN_SELF.id, SPECIMEN_DAON.id],
  muted: false,
};
const CH_DM_GROUP: Channel = {
  id: '00000000-0000-7000-8000-00000075d002',
  workspaceId: '00000000-0000-7000-8000-0000000f7511',
  kind: 'dm',
  memberIds: [SPECIMEN_SELF.id, SPECIMEN_SEOYEON.id, SPECIMEN_JIHU2.id, SPECIMEN_HARU.id],
  muted: false,
};

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

function renderWithScheme(
  ui: React.ReactElement,
  scheme: 'light' | 'dark' = 'light',
) {
  return render(<FixedScheme scheme={scheme}>{ui}</FixedScheme>);
}

async function renderWithLocale(
  ui: React.ReactElement,
  locale: 'ko-KR' | 'en-US',
) {
  const controller = await createMobileLocaleController({
    port: {
      readPreference: () => locale,
      writePreference: () => {},
      readDevice: () => ({languages: [locale], timeZone: 'Asia/Seoul'}),
    },
  });
  const result = render(
    <FixedScheme scheme="light">
      <MobileLocaleProvider createController={async () => controller}>
        {ui}
      </MobileLocaleProvider>
    </FixedScheme>,
  );
  await waitFor(() => expect(screen.queryByTestId('locale-boot')).toBeNull());
  return result;
}

describe('AC1: 공용 줄 · 타일 · 카드 · 칩 규격과 기존 팔레트', () => {
  it('토큰과 렌더된 스타일이 확정 규격(줄 64 · 얼굴 44 · 배지 20/12 · 타일 반경 13 · 카드 12 · 칩 36)을 정확히 지킨다', () => {
    expect(FEED_ROW.minHeight).toBe(64);
    expect(FEED_ROW.face).toBe(44);
    expect(FEED_ROW.badgeSize).toBe(20);
    expect(FEED_ROW.badgeIcon).toBe(12);
    expect(FEED_ROW.tileRadius).toBe(13);
    expect(FEED_ROW.cardMarginX).toBe(12);
    expect(FEED_ROW.chipHeight).toBe(36);

    renderWithScheme(
      <>
        <FeedChipRow accessibilityLabel="거르기" testID="chip-row">
          <FeedChip label="처리할 일" count={3} selected onPress={() => {}} testID="chip-one" />
        </FeedChipRow>
        <FeedWell testID="well-one">
          <FeedListRow
            lead={{kind: 'tile', icon: 'approval', tone: 'warn'}}
            badge="mention"
            title="김인턴"
            source="#agent-lab"
            preview="확인 부탁해요"
            onPress={() => {}}
            accessibilityLabel="행"
            testID="row-one"
          />
        </FeedWell>
      </>,
    );

    const wellStyle = StyleSheet.flatten(screen.getByTestId('well-one').props.style);
    expect(wellStyle.marginHorizontal).toBe(12);
    expect(wellStyle.backgroundColor).toBe(lightPalette.surface);

    const chipNode = screen.getByTestId('chip-one');
    const chipStyle = StyleSheet.flatten(chipNode.props.style);
    expect(chipStyle.minHeight).toBe(36);
    expect(chipStyle.backgroundColor).toBe(lightPalette.primary);
    expect(chipNode.props.hitSlop).toBe(4);

    const rowStyle = StyleSheet.flatten(screen.getByTestId('row-one').props.style);
    expect(rowStyle.minHeight).toBe(64);

    const leadStyle = StyleSheet.flatten(
      screen.getByTestId('feed-lead', {includeHiddenElements: true}).props.style,
    );
    expect(leadStyle.width).toBe(44);
    expect(leadStyle.height).toBe(44);

    const tileStyle = StyleSheet.flatten(
      screen.getByTestId('feed-lead-tile-approval', {includeHiddenElements: true}).props.style,
    );
    expect(tileStyle.borderRadius).toBe(13);
    expect(tileStyle.backgroundColor).toBe(lightPalette.warnSurface);

    const badgeNode = screen.getByTestId('feed-badge-mention', {includeHiddenElements: true});
    const badgeStyle = StyleSheet.flatten(badgeNode.props.style);
    expect(badgeStyle.width).toBe(20);
    expect(badgeStyle.height).toBe(20);
    const badgeIconStyle = StyleSheet.flatten(badgeNode.props.children.props.style);
    expect(badgeIconStyle.width).toBe(12);
    expect(badgeIconStyle.height).toBe(12);
  });

  it('에이전트 · 채널 타일 반경이 모두 13pt 이다', () => {
    renderWithScheme(
      <>
        <FeedLead lead={{kind: 'channel', isPrivate: false}} testID="lead-ch" />
        <FeedLead lead={{kind: 'fallback', isAgent: true, initial: '김'}} testID="lead-ag" />
      </>,
    );
    expect(
      StyleSheet.flatten(
        screen.getByTestId('feed-lead-channel', {includeHiddenElements: true}).props.style,
      ).borderRadius,
    ).toBe(13);
    expect(
      StyleSheet.flatten(
        screen.getByTestId('feed-lead-fallback', {includeHiddenElements: true}).props.style,
      ).borderRadius,
    ).toBe(13);
  });
});

describe('AC2: 같은 바탕 카드 안 3종 줄 · 칩 선택/개수 · 누른 줄 1개만 눌림 바탕', () => {
  it('일반 줄 · 출처와 발췌 줄 · 단추 줄 3종을 같은 FeedWell 에 함께 놓고 칩 선택과 개수를 그린다', () => {
    renderWithScheme(
      <>
        <FeedChipRow accessibilityLabel="거르기">
          <FeedChip label="전체" selected onPress={() => {}} testID="chip-all" />
          <FeedChip
            label="처리할 일"
            count={3}
            onPress={() => {}}
            testID="chip-task"
            countTestID="chip-task-count"
          />
          <FeedChip
            label="멘션"
            count={120}
            onPress={() => {}}
            testID="chip-mention"
            countTestID="chip-mention-count"
          />
        </FeedChipRow>
        <FeedWell testID="mixed-well">
          <FeedListRow
            lead={{kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_DAON.id}}
            title="다온"
            source="DM"
            time="12분 전"
            preview="내일 회의 10시로 옮겨도 괜찮을까요?"
            unread
            onPress={() => {}}
            accessibilityLabel="일반 줄"
            testID="variant-plain"
          />
          <ResultRow
            hit={{
              channelId: 'c1',
              messageId: 'm-s1',
              seq: 1,
              authorMemberId: SPECIMEN_HARU.id,
              createdAtMs: NOW,
              snippet: '루나 쪽 배포는 내일 오전으로 잡았어요.',
              matchOffset: 0,
            }}
            query="루나"
            channelTitle="#출시-준비"
            authorName="하루"
            directory={SPECIMEN_DIRECTORY}
            onPress={() => {}}
          />
          <FeedListRow
            lead={{kind: 'tile', icon: 'approval', tone: 'warn'}}
            title="김인턴"
            source="승인 요청 · #agent-lab"
            time="8분 전"
            preview="작업 세션을 끝낼게요."
            unread
            onPress={() => {}}
            actions={
              <View>
                <Pressable accessibilityRole="button" accessibilityLabel="승인" onPress={() => {}} testID="action-approve">
                  <Text>승인</Text>
                </Pressable>
              </View>
            }
            accessibilityLabel="단추 줄"
            testID="variant-actions"
            pressTestID="variant-actions-press"
          />
        </FeedWell>
      </>,
    );

    expect(screen.getByTestId('chip-all').props.accessibilityState).toEqual({selected: true});
    expect(screen.getByTestId('chip-task').props.accessibilityState).toEqual({selected: false});
    expect(screen.getByTestId('chip-task-count', {includeHiddenElements: true})).toHaveTextContent('3');
    expect(screen.getByTestId('chip-mention-count', {includeHiddenElements: true})).toHaveTextContent('99+');

    const well = screen.getByTestId('mixed-well');
    expect(within(well).getByTestId('variant-plain')).toBeTruthy();
    expect(within(well).getByTestId('search-result')).toBeTruthy();
    expect(within(well).getByTestId('variant-actions')).toBeTruthy();
    expect(within(well).getByTestId('action-approve')).toBeTruthy();
  });

  it('같은 바탕 카드에서 누른 줄 1개만 surfacePressed 로 바뀌고 이웃 줄은 그대로다', () => {
    renderWithScheme(
      <FeedWell testID="press-well">
        <FeedListRow
          lead={{kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_DAON.id}}
          title="다온"
          source="DM"
          preview="첫째 줄"
          onPress={() => {}}
          actions={<Text>단추</Text>}
          accessibilityLabel="첫째 줄"
          testID="press-row-a"
          pressTestID="press-row-a-hit"
        />
        <FeedListRow
          lead={{kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_HARU.id}}
          title="하루"
          source="DM"
          preview="둘째 줄"
          onPress={() => {}}
          actions={<Text>단추</Text>}
          accessibilityLabel="둘째 줄"
          testID="press-row-b"
          pressTestID="press-row-b-hit"
        />
      </FeedWell>,
      'dark',
    );

    const beforeA = StyleSheet.flatten(screen.getByTestId('press-row-a').props.style);
    const beforeB = StyleSheet.flatten(screen.getByTestId('press-row-b').props.style);
    expect(beforeA.backgroundColor).not.toBe(darkPalette.surfacePressed);
    expect(beforeB.backgroundColor).not.toBe(darkPalette.surfacePressed);

    fireEvent(screen.getByTestId('press-row-a-hit'), 'pressIn');
    const duringA = StyleSheet.flatten(screen.getByTestId('press-row-a').props.style);
    const duringB = StyleSheet.flatten(screen.getByTestId('press-row-b').props.style);
    expect(duringA.backgroundColor).toBe(darkPalette.surfacePressed);
    expect(duringB.backgroundColor).not.toBe(darkPalette.surfacePressed);

    fireEvent(screen.getByTestId('press-row-a-hit'), 'pressOut');
    const afterA = StyleSheet.flatten(screen.getByTestId('press-row-a').props.style);
    expect(afterA.backgroundColor).not.toBe(darkPalette.surfacePressed);
  });
});

describe('AC3: DM 2가지(1:1 상대/나 · 그룹 DM) 제목 · 나: 접두 · 글쓴이', () => {
  it('1:1 DM에서 마지막 글이 누구 것이든 제목은 상대 이름(channelLabel)이고 내 글에만 나:가 붙는다', () => {
    const peerActor = resolveActorNames(SPECIMEN_DAON, '나간 멤버');
    const selfActor = resolveActorNames(SPECIMEN_SELF, '나간 멤버');

    // R1: 상대 마지막 글 (서버 경로)
    const r1 = mailboxRowView({
      entry: serverEntry(
        {
          id: 'srv-r1',
          kind: 'dm',
          reasons: ['dm'],
          channel: {id: CH_DM_DAON.id, name: null, kind: 'dm'},
          message: {id: 'm1', seq: 1, authorMemberId: SPECIMEN_DAON.id, preview: '회의 10시 괜찮아요?', deleted: false},
          actorMemberId: SPECIMEN_DAON.id,
          createdAtMs: NOW - 60_000,
          readAtMs: null,
        },
        {
          actor: peerActor,
          channelLabel: '다온',
          place: {kind: 'dm', names: ['다온']},
          nowMs: NOW,
          formatMessage: koFormat,
        },
      ),
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel: CH_DM_DAON,
      selfMemberId: SPECIMEN_SELF.id,
    });
    expect(r1.title).toBe('다온');
    expect(r1.source).toBe('DM');
    expect(r1.preview).toBe('회의 10시 괜찮아요?');
    expect(r1.lead).toEqual({kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_DAON.id});

    // R1b: 내 마지막 글 (서버 경로)
    const r1bServer = mailboxRowView({
      entry: serverEntry(
        {
          id: 'srv-r1b',
          kind: 'dm',
          reasons: ['dm'],
          channel: {id: CH_DM_DAON.id, name: null, kind: 'dm'},
          message: {id: 'm2', seq: 2, authorMemberId: SPECIMEN_SELF.id, preview: '좋아요, 10시로 할게요', deleted: false},
          actorMemberId: SPECIMEN_SELF.id,
          createdAtMs: NOW - 30_000,
          readAtMs: NOW,
        },
        {
          actor: selfActor,
          channelLabel: '다온',
          place: {kind: 'dm', names: ['다온']},
          nowMs: NOW,
          formatMessage: koFormat,
        },
      ),
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel: CH_DM_DAON,
      selfMemberId: SPECIMEN_SELF.id,
    });
    expect(r1bServer.title).toBe('다온');
    expect(r1bServer.source).toBe('DM');
    expect(r1bServer.preview).toBe('나: 좋아요, 10시로 할게요');
    expect(r1bServer.lead).toEqual({kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_DAON.id});

    // R1b: 내 마지막 글 (대체 dmEntry 경로 — 중복 「나: 나:」 금지)
    const r1bFallback = mailboxRowView({
      entry: dmEntry({
        formatMessage: koFormat,
        channelId: CH_DM_DAON.id,
        channelLabel: '다온',
        place: {kind: 'dm', names: ['다온']},
        readState: {
          channelId: CH_DM_DAON.id,
          lastReadSeq: 3,
          latestSeq: 3,
          unreadCount: 0,
          mentionCount: 0,
          markedUnreadBeforeSeq: null,
        },
        messages: [
          {
            id: 'm3',
            channelId: CH_DM_DAON.id,
            seq: 3,
            hlcTs: 3,
            hlcCount: 0,
            authorMemberId: SPECIMEN_SELF.id,
            type: 'text',
            body: '좋아요, 10시로 할게요',
            state: 'sent',
            createdAtMs: NOW - 30_000,
          },
        ],
        selfMemberId: SPECIMEN_SELF.id,
        actorFor: memberId => resolveActorNames(memberFor(SPECIMEN_DIRECTORY, memberId), '나간 멤버'),
        nowMs: NOW,
      })!,
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel: CH_DM_DAON,
      selfMemberId: SPECIMEN_SELF.id,
    });
    expect(r1bFallback.title).toBe('다온');
    expect(r1bFallback.preview).toBe('나: 좋아요, 10시로 할게요');
    expect(r1bFallback.lead).toEqual({kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_DAON.id});
  });

  it('그룹 DM은 이름 최대 2개 + 남은 인원 수, 미리보기에는 글쓴이를 보인다', () => {
    expect(dmNamesTitle(['한서연', '이지후'], koFormat)).toBe('한서연, 이지후');
    expect(dmNamesTitle(['한서연', '이지후', '하루'], koFormat)).toBe('한서연, 이지후 외 1명');
    expect(dmNamesTitle(['한서연', '이지후', '하루', '다온'], koFormat)).toBe('한서연, 이지후 외 2명');

    const input = {
      entry: serverEntry(
        {
          id: 'srv-r2',
          kind: 'dm',
          reasons: ['dm'],
          channel: {id: CH_DM_GROUP.id, name: null, kind: 'dm'},
          message: {id: 'm-g1', seq: 9, authorMemberId: SPECIMEN_SEOYEON.id, preview: '시안 올려 둘게요', deleted: false},
          actorMemberId: SPECIMEN_SEOYEON.id,
          createdAtMs: NOW - 60_000,
          readAtMs: null,
        },
        {
          actor: resolveActorNames(SPECIMEN_SEOYEON, '나간 멤버'),
          channelLabel: '한서연, 이지후, 하루',
          place: {kind: 'dm', names: ['한서연', '이지후', '하루']},
          nowMs: NOW,
          formatMessage: koFormat,
        },
      ),
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel: CH_DM_GROUP,
      selfMemberId: SPECIMEN_SELF.id,
    };
    const groupView = mailboxRowView(input);
    expect(groupView.title).toBe('한서연, 이지후 외 1명');
    expect(groupView.source).toBe('DM');
    expect(groupView.preview).toBe('한서연: 시안 올려 둘게요');
    expect(groupView.lead.kind).toBe('group');

    // 오래된 받은함에 세 이름이 있어도 지금 두 명인 그룹과 1:1은 방 표식으로 구별한다.
    const pair = {...CH_DM_GROUP, memberIds: [SPECIMEN_SELF.id, SPECIMEN_SEOYEON.id]};
    const named = mailboxRowView({...input, channel: {...pair, isGroup: true, name: '봄 메뉴'}});
    expect(named.title).toContain('봄 메뉴');
    expect(named.lead).toMatchObject({kind: 'group', memberIds: [SPECIMEN_SEOYEON.id, SPECIMEN_SELF.id]});
    expect(mailboxRowView({...input, channel: {...pair, isGroup: false}}).lead.kind).toBe('member');
  });

  it('에이전트가 함께 있는 DM도 사람의 이름과 얼굴만 보인다. 마지막 글을 에이전트가 썼어도 사람을 에이전트라고 읽지 않는다 (#8126)', () => {
    const channel = {...CH_DM_GROUP, id: 'dm-together', memberIds: [SPECIMEN_SELF.id, SPECIMEN_SEOYEON.id, SPECIMEN_BOT.id]};
    const view = mailboxRowView({
      entry: serverEntry(
        {
          id: 'srv-r3',
          kind: 'dm',
          reasons: ['dm'],
          channel: {id: channel.id, name: null, kind: 'dm'},
          message: {id: 'm-t1', seq: 9, authorMemberId: SPECIMEN_BOT.id, preview: '아홉 장이에요', deleted: false},
          actorMemberId: SPECIMEN_BOT.id,
          createdAtMs: NOW - 60_000,
          readAtMs: null,
        },
        {
          actor: resolveActorNames(SPECIMEN_BOT, '나간 멤버'),
          channelLabel: channelLabel(koFormat, channel, SPECIMEN_DIRECTORY, SPECIMEN_SELF.id),
          place: mailboxPlace({channel, directory: SPECIMEN_DIRECTORY, selfMemberId: SPECIMEN_SELF.id, formatMessage: koFormat}),
          nowMs: NOW,
          formatMessage: koFormat,
        },
      ),
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel,
      selfMemberId: SPECIMEN_SELF.id,
    });
    expect([view.title, view.preview]).toEqual(['한서연', '김인턴: 아홉 장이에요']);
    expect(view.lead).toEqual({kind: 'member', directory: SPECIMEN_DIRECTORY, memberId: SPECIMEN_SEOYEON.id});
    expect(view.accessibilityLabel).toContain('한서연, 김인턴 함께');
    expect(view.accessibilityLabel).not.toContain('에이전트');
  });
});

describe('AC4: 공유 actorToken 표시 이름 일치 · 에이전트 표식 · 명부 누락 대체 문구', () => {
  it('핸들이 있는 에이전트도 표시 이름을 쓰고 핸들이 표시 이름을 가리는 경우는 0건이다', () => {
    const botActor = resolveActorNames(SPECIMEN_BOT, '나간 멤버');
    expect(actorToken(botActor)).toBe('김인턴');
    expect(actorToken(botActor)).not.toContain('@kim-intern');

    const mEntry = mentionEntry(
      koFormat,
      {
        id: 'm-ac4',
        channelId: 'c1',
        seq: 1,
        hlcTs: 1,
        hlcCount: 0,
        authorMemberId: SPECIMEN_BOT.id,
        type: 'text',
        body: '체크리스트 확인해 주세요',
        state: 'sent',
        createdAtMs: NOW,
      },
      botActor,
      '#agent-lab',
      NOW,
      {kind: 'channel', name: 'agent-lab'},
    );
    const mView = mailboxRowView({
      entry: mEntry,
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      selfMemberId: SPECIMEN_SELF.id,
    });
    expect(mView.title).toBe('김인턴');
    expect(mView.accessibilityLabel).toContain('김인턴');
    expect(mView.accessibilityLabel).not.toContain('@kim-intern');

    const fView = feedItemRowView({
      item: mentionItem(
        koFormat,
        {
          id: 'm-ac4-feed',
          channelId: 'c1',
          seq: 2,
          hlcTs: 2,
          hlcCount: 0,
          authorMemberId: SPECIMEN_BOT.id,
          type: 'text',
          body: '체크리스트 확인해 주세요',
          state: 'sent',
          createdAtMs: NOW,
        },
        botActor,
        'agent-lab',
        NOW,
      ),
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
    });
    expect(fView.title).toBe('김인턴');
    expect(fView.accessibilityLabel).toContain('김인턴');
    expect(fView.accessibilityLabel).not.toContain('@kim-intern');

    const missing = resolveActorNames(
      null,
      koFormat(missingMemberLabelKey(SPECIMEN_DIRECTORY)),
    );
    expect(actorToken(missing)).toBe('나간 멤버');
  });
});

describe('AC5: 서버 · 대체 경로 모두 안 읽은 점 1개 · 읽은 점 0개 · 줄별 안 읽은 수 알약 0개', () => {
  it('대체 경로에 unreadCount > 1 이 들어와도 줄별 안 읽은 수 알약은 0개이고 점 1개만 그린다', () => {
    const fallbackUnread = mailboxRowView({
      entry: dmEntry({
        formatMessage: koFormat,
        channelId: CH_DM_DAON.id,
        channelLabel: '다온',
        place: {kind: 'dm', names: ['다온']},
        readState: {
          channelId: CH_DM_DAON.id,
          lastReadSeq: 0,
          latestSeq: 5,
          unreadCount: 5,
          mentionCount: 0,
          markedUnreadBeforeSeq: null,
        },
        messages: [
          {
            id: 'm-u1',
            channelId: CH_DM_DAON.id,
            seq: 5,
            hlcTs: 5,
            hlcCount: 0,
            authorMemberId: SPECIMEN_DAON.id,
            type: 'text',
            body: '안 읽은 메시지',
            state: 'sent',
            createdAtMs: NOW,
          },
        ],
        selfMemberId: SPECIMEN_SELF.id,
        actorFor: memberId => resolveActorNames(memberFor(SPECIMEN_DIRECTORY, memberId), '나간 멤버'),
        nowMs: NOW,
      })!,
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel: CH_DM_DAON,
      selfMemberId: SPECIMEN_SELF.id,
    });
    const serverRead = mailboxRowView({
      entry: serverEntry(
        {
          id: 'srv-read',
          kind: 'dm',
          reasons: ['dm'],
          channel: {id: CH_DM_DAON.id, name: null, kind: 'dm'},
          message: {id: 'm-r', seq: 6, authorMemberId: SPECIMEN_DAON.id, preview: '읽은 메시지', deleted: false},
          actorMemberId: SPECIMEN_DAON.id,
          createdAtMs: NOW,
          readAtMs: NOW,
        },
        {
          actor: resolveActorNames(SPECIMEN_DAON, '나간 멤버'),
          channelLabel: '다온',
          place: {kind: 'dm', names: ['다온']},
          nowMs: NOW,
          formatMessage: koFormat,
        },
      ),
      formatMessage: koFormat,
      directory: SPECIMEN_DIRECTORY,
      channel: CH_DM_DAON,
      selfMemberId: SPECIMEN_SELF.id,
    });

    // 낭독도 개수(5)가 아니라 안 읽음 여부만 말한다.
    expect(fallbackUnread.accessibilityLabel).not.toContain('5');

    renderWithScheme(
      <FeedWell>
        <FeedListRow
          {...fallbackUnread}
          onPress={() => {}}
          testID="ac5-unread"
          titleTestID="ac5-unread-title"
          previewTestID="ac5-unread-preview"
          unreadTestID="ac5-unread-dot"
        />
        <FeedListRow
          {...serverRead}
          onPress={() => {}}
          testID="ac5-read"
          titleTestID="ac5-read-title"
          previewTestID="ac5-read-preview"
          unreadTestID="ac5-read-dot"
        />
      </FeedWell>,
    );

    // 안 읽은 줄: 점 1개 · 굵은 이름 · 진한 본문 · 숫자 알약 0개
    expect(screen.getByTestId('ac5-unread-dot')).toBeTruthy();
    expect(screen.queryByText('5')).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('ac5-unread-title').props.style).fontWeight).toBe('700');
    expect(StyleSheet.flatten(screen.getByTestId('ac5-unread-preview').props.style).color).toBe(lightPalette.text);

    // 읽은 줄: 점 0개 · 기본 굵기(600, 안 읽은 줄 700보다 가벼움) · 옅은 본문
    expect(screen.queryByTestId('ac5-read-dot')).toBeNull();
    expect(StyleSheet.flatten(screen.getByTestId('ac5-read-title').props.style).fontWeight).toBe('600');
    expect(StyleSheet.flatten(screen.getByTestId('ac5-read-preview').props.style).color).toBe(lightPalette.textMuted);
  });
});

describe('AC6: R1~R17 · S1~S3 전체 표본 배치/낭독 대조 및 R16 실제 유입 0건', () => {
  it('R1~R17과 S1~S3 표본이 모두 렌더되고 낭독 문장을 가진다', async () => {
    await renderWithLocale(<FeedRowSurface which="all" />, 'ko-KR');

    const rIds = [
      'specimen-r1',
      'specimen-r1b',
      'specimen-r2',
      'specimen-r3',
      'specimen-r4',
      'specimen-r5',
      'specimen-r6',
      'specimen-r7',
      'specimen-r8',
      'specimen-r9',
      'specimen-r10',
      'specimen-r11',
      'specimen-r12',
      'specimen-r13',
      'specimen-r14',
      'specimen-r15',
      'specimen-r16',
      'specimen-r17',
    ];
    for (const id of rIds) {
      const node = screen.getByTestId(id);
      const buttons = within(node).queryAllByRole('button');
      const label =
        node.props.accessibilityLabel ?? buttons[0]?.props.accessibilityLabel ?? '';
      expect(String(label).trim()).not.toBe('');
    }

    // S1 (메시지: 채널 · DM 모두 인박스와 같은 feedChannelSource 규칙) · S2 (채널) · S3 (사람/에이전트)
    const searchHits = screen.getAllByTestId('search-result');
    expect(searchHits).toHaveLength(3);
    expect(searchHits[0].props.accessibilityLabel).toContain('하루');
    expect(within(searchHits[0]).getByTestId('feed-row-source')).toHaveTextContent('#출시-준비');
    expect(searchHits[1].props.accessibilityLabel).toContain('김인턴');
    expect(searchHits[1].props.accessibilityLabel).not.toContain('@kim-intern');
    expect(within(searchHits[1]).getByTestId('feed-row-source')).toHaveTextContent('#agent-lab');
    // DM 검색 결과는 글쓴이 이름을 두 번 쓰지 않고 인박스와 같은 「DM」 출처로 선다.
    expect(searchHits[2].props.accessibilityLabel).toContain('김인턴');
    expect(within(searchHits[2]).getByTestId('feed-row-source')).toHaveTextContent('DM');
    expect(screen.getByTestId('search-channel-s2-pub').props.accessibilityLabel).toContain('루나-프로젝트');
    expect(screen.getByTestId('search-channel-s2-priv').props.accessibilityLabel).toContain('루나-디자인');
    expect(screen.getByTestId('search-person-luna').props.accessibilityLabel).toContain('루나');
    expect(screen.getByTestId('search-person-luna-helper').props.accessibilityLabel).toContain('루나 도우미');
  });

  it('R16(업무 배정)은 시험용 틀만 두고 실제 인박스 코드 유입은 0건이다', () => {
    const inboxScreenSrc = fs.readFileSync(
      path.join(__dirname, '../src/screens/InboxScreen.tsx'),
      'utf8',
    );
    const useMailboxSrc = fs.readFileSync(
      path.join(__dirname, '../src/features/inbox/useMailbox.ts'),
      'utf8',
    );
    const inboxRowModelSrc = fs.readFileSync(
      path.join(__dirname, '../src/features/inbox/inboxRowModel.ts'),
      'utf8',
    );
    for (const src of [inboxScreenSrc, useMailboxSrc, inboxRowModelSrc]) {
      expect(src).not.toContain('sourceWorkAssigned');
      expect(src).not.toContain("icon: 'work'");
    }
  });
});

describe('AC7: 7개 언어 사전 · 영어 화면 한글 0건 · 가장 큰 글자(AX5) 가려진 조작 0건', () => {
  const NEW_KEYS = [
    'inbox.row.dmGroupTitle',
    'inbox.row.previewAuthor',
    'inbox.row.sourceApproval',
    'inbox.row.sourceExpressionSet',
    'inbox.row.sourceAgent',
    'inbox.row.sourceWorkAssigned',
    'search.row.channelSubtitle',
    'search.row.privateChannelSubtitle',
  ] as const;

  it('새 문구 키 8종이 7개 언어 사전 모두에 비지 않고 들어 있다', () => {
    const locales = ['ko-KR', 'en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const;
    for (const locale of locales) {
      const inboxPath = path.join(
        __dirname,
        '../../../packages/momo-core/src/i18n/catalogs',
        locale,
        'inbox.json',
      );
      const searchPath = path.join(
        __dirname,
        '../../../packages/momo-core/src/i18n/catalogs',
        locale,
        'search.json',
      );
      const merged = {
        ...JSON.parse(fs.readFileSync(inboxPath, 'utf8')),
        ...JSON.parse(fs.readFileSync(searchPath, 'utf8')),
      } as Record<string, string>;
      for (const key of NEW_KEYS) {
        expect(typeof merged[key]).toBe('string');
        expect(merged[key].trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('영어 화면에서 새 문구와 공용 줄 낭독에 새로 남은 한글은 0글자이다', async () => {
    const enService = createLocaleService(resolveLocaleContext('en-US', {languages: ['en-US']}));
    const fm = enService.formatMessage;
    const hangul = /[\u3131-\u318e\uac00-\ud7a3]/;

    expect(dmNamesTitle(['Alice', 'Bob', 'Cara'], fm)).not.toMatch(hangul);
    expect(fm('inbox.row.previewAuthor', {author: 'Alice', text: 'Ready'})).not.toMatch(hangul);
    expect(fm('inbox.row.sourceApproval', {channel: '#deploy'})).not.toMatch(hangul);
    expect(fm('inbox.row.sourceExpressionSet', {channel: '#design'})).not.toMatch(hangul);
    expect(fm('inbox.row.sourceAgent', {channel: '#deploy'})).not.toMatch(hangul);
    expect(fm('inbox.row.sourceWorkAssigned')).not.toMatch(hangul);

    const ap = taskEntry(
      fm,
      approvalItem(
        fm,
        {
          id: 'ap-en',
          workspaceId: 'w',
          runId: 'r',
          channelId: 'c1',
          requestedBy: SPECIMEN_BOT.id,
          actionType: 'tool_call',
          toolName: 'work.session.end',
          status: 'pending',
          expiresAtMs: NOW + 60_000,
        },
        {name: 'Kim Intern', handle: 'kim-intern', isAgent: true},
        'deploy',
        NOW,
      ),
      NOW,
    )!;
    const view = mailboxRowView({
      entry: ap,
      formatMessage: fm,
      directory: SPECIMEN_DIRECTORY,
      selfMemberId: SPECIMEN_SELF.id,
    });
    expect(view.source).not.toMatch(hangul);
    expect(view.accessibilityLabel).not.toMatch(hangul);

    await renderWithLocale(
      <FeedWell>
        <ChannelRow directory={SPECIMEN_DIRECTORY} id="c-en" name="deploy" isPrivate={false} ranges={[]} onPress={() => {}} />
        <ChannelRow directory={SPECIMEN_DIRECTORY} id="c-en-priv" name="secret" isPrivate={true} ranges={[]} onPress={() => {}} />
        <PersonRow
          member={{...SPECIMEN_LUNA, displayName: 'Luna', handle: 'luna'}}
          directory={SPECIMEN_DIRECTORY}
          nameRanges={[]}
          handleRanges={[]}
          onPress={() => {}}
        />
        <PersonRow
          member={{...SPECIMEN_LUNA_BOT, displayName: 'Luna Helper', handle: 'luna-helper'}}
          directory={SPECIMEN_DIRECTORY}
          nameRanges={[]}
          handleRanges={[]}
          onPress={() => {}}
        />
      </FeedWell>,
      'en-US',
    );
    expect(screen.getByText('Channel')).toBeTruthy();
    expect(screen.getByText('Private channel')).toBeTruthy();
    for (const testId of ['search-channel-c-en', 'search-channel-c-en-priv', 'search-person-luna', 'search-person-luna-helper']) {
      expect(screen.getByTestId(testId).props.accessibilityLabel).not.toMatch(hangul);
    }
  });

  it('공용 feedChannelSource 는 인박스 · 검색 모두 채널은 #이름, DM 은 DM 으로 맞춘다', () => {
    expect(
      feedChannelSource({
        channel: {kind: 'public', name: '출시-준비'},
        formatMessage: koFormat,
      }),
    ).toBe('#출시-준비');
    expect(
      feedChannelSource({
        channel: {kind: 'private', name: '디자인-리뷰'},
        formatMessage: koFormat,
      }),
    ).toBe('#디자인-리뷰');
    expect(
      feedChannelSource({
        channel: {kind: 'dm'},
        formatMessage: koFormat,
      }),
    ).toBe('DM');
    expect(
      feedChannelSource({
        channel: undefined,
        formatMessage: koFormat,
      }),
    ).toBe('채널');
  });

  it('기본 글자(1.0)에서는 한 줄 규격(.r1 · sourceMinWidth 56 · 한 줄 줄임표)을 지키고, 큰 글자(402 · 375pt, AX1/AX5)에서는 출처가 이름 아래 온전한 폭으로 내려가며 단추가 가려지지 않는다', async () => {
    const baseWindow = Dimensions.get('window');
    const setWindow = (window: {width: number; height: number; scale: number; fontScale: number}) => {
      Dimensions.set({window, screen: window});
    };

    try {
      // 1) 기본 글자(1.0): 시안 P1 한 줄 규격 유지
      setWindow({width: 402, height: 874, scale: 3, fontScale: 1.0});
      await renderWithLocale(<FeedRowSurface which="compact" />, 'ko-KR');

      const baseRow = screen.getByTestId('specimen-r1');
      const baseHead = StyleSheet.flatten(within(baseRow).getByTestId('feed-row-head').props.style);
      const baseSourceNode = within(baseRow).getByTestId('feed-row-source');
      const baseSourceStyle = StyleSheet.flatten(baseSourceNode.props.style);
      const baseTimeStyle = StyleSheet.flatten(within(baseRow).getByTestId('feed-row-time').props.style);
      expect(baseHead.flexDirection).toBe('row');
      expect(baseSourceNode.props.numberOfLines).toBe(1);
      expect(baseSourceStyle.flex).toBe(1);
      expect(baseSourceStyle.minWidth).toBe(FEED_ROW.sourceMinWidth);
      expect(baseTimeStyle.marginLeft).toBe('auto');

      cleanup();

      // 2) 큰 글자(402pt AX5 3.571 · 375pt AX5 3.571 · 375pt AX1 1.5): 출처가 56pt 폭에 갇히거나 한 줄로 잘리지 않고, 단추가 가려지지 않는다
      const largeCases = [
        {width: 402, height: 874, scale: 3, fontScale: 3.571},
        {width: 375, height: 667, scale: 2, fontScale: 3.571},
        {width: 375, height: 667, scale: 2, fontScale: 1.5},
      ] as const;

      for (const metrics of largeCases) {
        setWindow(metrics);
        await renderWithLocale(<FeedRowSurface which="all" />, 'ko-KR');

        // 인박스(DM · 승인 · 팀 기억) + 검색(메시지 · 비공개 채널 · 에이전트 사람) 모두 출처가 세로 배치 + 무제한 줄 바꿈 + 전체 폭
        const rowsToCheck = [
          screen.getByTestId('specimen-r1'),
          screen.getByTestId('specimen-r1b'),
          screen.getByTestId('specimen-r3'),
          screen.getByTestId('specimen-r8'),
          screen.getByTestId('specimen-r10'),
          ...screen.getAllByTestId('search-result'),
          screen.getByTestId('search-channel-s2-priv'),
          screen.getByTestId('search-person-luna-helper'),
        ];

        for (const row of rowsToCheck) {
          const headStyle = StyleSheet.flatten(within(row).getByTestId('feed-row-head').props.style);
          expect(headStyle.flexDirection).toBe('column');
          expect(headStyle.alignItems).toBe('stretch');

          const sourceNode = within(row).getByTestId('feed-row-source');
          const sourceStyle = StyleSheet.flatten(sourceNode.props.style);
          // Yoga 에서 flex: 1 + minWidth: 56 이 남아 출처가 한두 글자(처··/D.../#...)로 무너지는 회귀를 직접 잡는다.
          expect(sourceStyle.flex).toBeUndefined();
          expect(sourceStyle.flexBasis).toBeUndefined();
          expect(sourceStyle.minWidth).not.toBe(FEED_ROW.sourceMinWidth);
          if (sourceNode.type === 'Text') {
            expect(sourceNode.props.numberOfLines).toBeUndefined();
          }

          const timeNode = within(row).queryByTestId('feed-row-time');
          if (timeNode !== null) {
            const timeStyle = StyleSheet.flatten(timeNode.props.style);
            expect(timeStyle.marginLeft).toBeUndefined();
            expect(timeNode.props.numberOfLines).toBeUndefined();
          }
        }

        // PersonRow(ReactNode 출처)의 강조 텍스트도 한 줄 제한을 걷어 `@luna-helper` 가 잘리지 않는다.
        const personSourceText = within(screen.getByTestId('search-person-luna-helper')).getByTestId(
          'person-source-text',
        );
        expect(personSourceText.props.numberOfLines).toBeUndefined();

        // 단추 줄(R8): 행과 단추 영역이 고정 높이·overflow 로 잘리지 않고, 거부·승인 단추가 감싸지며 터치 영역을 지킨다.
        const approvalRow = screen.getByTestId('specimen-r8');
        const approvalRowStyle = StyleSheet.flatten(approvalRow.props.style);
        expect(approvalRowStyle.height).toBeUndefined();
        expect(approvalRowStyle.maxHeight).toBeUndefined();
        expect(approvalRowStyle.overflow).not.toBe('hidden');

        const actionsBox = within(approvalRow).getByTestId('feed-row-actions');
        const actionsStyle = StyleSheet.flatten(actionsBox.props.style);
        expect(actionsStyle.flexDirection).toBe('row');
        expect(actionsStyle.flexWrap).toBe('wrap');
        expect(actionsStyle.height).toBeUndefined();
        expect(actionsStyle.overflow).not.toBe('hidden');

        for (const label of ['거부', '승인']) {
          const btn = within(actionsBox).getByRole('button', {name: label});
          const btnStyle = StyleSheet.flatten(btn.props.style);
          expect(btnStyle.display).not.toBe('none');
          expect(btnStyle.opacity).not.toBe(0);
          expect(btnStyle.minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
        }

        cleanup();
      }
    } finally {
      cleanup();
      Dimensions.set({window: baseWindow, screen: baseWindow});
    }
  });
});
