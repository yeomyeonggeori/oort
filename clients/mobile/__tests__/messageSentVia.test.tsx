import type {Message, RosterMember} from '@momo/core/lib/api';
import {contrast} from '@momo/core/design/color';
import {emptyTimeline, reconcileMessages} from '@momo/core/features/timeline/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {payloadToMessage} from '@momo/core/lib/realtimeEvents';
import {cleanup, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet, View} from 'react-native';

import {CONV_ICONS} from '../src/design/icons';
import {FixedScheme, paletteFor} from '../src/design/theme';
import {MessageRow, type MessageRowActions} from '../src/features/conversation/MessageRow';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';

jest.mock('../src/session/useSession', () => ({
  useSession: () => ({workspaceId: 'ws', member: {id: 'self'}, signOut: jest.fn()}),
}));

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const BASE_MS = 1_700_000_000_000;

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: 'ws',
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '이도현', handle: 'dohyun'}),
  member({id: OTHER, displayName: '박서연', handle: 'seoyeon'}),
]);

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    channelId: 'ch',
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: 'text',
    body: '배포 로그를 정리했어요',
    state: 'sent',
    createdAtMs: BASE_MS,
    ...over,
  };
}

function actions(over: Partial<MessageRowActions> = {}): MessageRowActions {
  return {
    myMemberId: SELF,
    onToggleReaction: jest.fn().mockResolvedValue(undefined),
    onEdit: jest.fn().mockResolvedValue(undefined),
    onDelete: jest.fn().mockResolvedValue(undefined),
    onOpenThread: jest.fn(),
    ...over,
  };
}

afterEach(cleanup);

describe('폰 꼬리 「명령줄에서」 표식 (#7454)', () => {
  it('sentVia가 dev인 글에만 터미널 아이콘 12와 「명령줄에서」가 1번 서고 누르는 동작이 0개다', () => {
    render(
      <MessageRow
        message={message({
          sentVia: 'dev',
          props: {tool: 'Claude Code', clientName: 'Codex'},
        })}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS}
        actions={actions()}
      />,
    );

    const marks = screen.getAllByTestId('sent-via-mark');
    expect(marks).toHaveLength(1);
    const mark = marks[0];
    // 누르는 동작 0개 (Pressable / button / onPress 없음)
    expect(mark.props.accessibilityRole).toBeUndefined();
    expect(mark.props.onPress).toBeUndefined();

    const icon = within(mark).getByTestId('sent-via-icon', {includeHiddenElements: true});
    expect(icon.props.source).toBe(CONV_ICONS.terminal);
    expect(icon.props.accessibilityElementsHidden).toBe(true);
    expect(icon.props.importantForAccessibility).toBe('no');
    const iconStyle = StyleSheet.flatten(icon.props.style);
    expect(iconStyle.width).toBe(12);
    expect(iconStyle.height).toBe(12);

    const label = within(mark).getByText('명령줄에서');
    expect(label.props.allowFontScaling).not.toBe(false);
    // 도구 이름과 요청자 머리 줄을 덧붙이지 않는다.
    expect(screen.queryByText(/Claude Code|Codex/)).toBeNull();
  });

  it('앱 글 · 누락 · 모르는 값 · 삭제된 글에는 표식이 0개다', () => {
    const cases: Array<Partial<Message>> = [
      {},
      {sentVia: 'server_template'},
      {sentVia: 'unknown' as unknown as Message['sentVia']},
      {state: 'deleted', body: undefined, sentVia: 'dev'},
    ];
    for (const over of cases) {
      const view = render(
        <MessageRow
          message={message(over)}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={actions()}
        />,
      );
      expect(view.queryAllByTestId('sent-via-mark')).toHaveLength(0);
      expect(view.queryByText('명령줄에서')).toBeNull();
      view.unmount();
    }
  });

  it('본문 아래 「수정됨」 앞에 놓이고 화면 낭독 순서도 본문 → 명령줄에서 → 수정됨 순이다', () => {
    render(
      <MessageRow
        message={message({
          sentVia: 'dev',
          state: 'edited',
          editedAtMs: BASE_MS + 60_000,
        })}
        startsGroup
        directory={DIRECTORY}
        chips={[]}
        nowMs={BASE_MS + 120_000}
        actions={actions()}
      />,
    );

    const sentVia = screen.getByTestId('sent-via-mark');
    const tailJson = JSON.stringify(screen.toJSON());
    const sentPos = tailJson.indexOf('"testID":"sent-via-mark"');
    const editedPosInTree = tailJson.indexOf('"testID":"edited-mark"');
    expect(sentPos).toBeGreaterThanOrEqual(0);
    expect(editedPosInTree).toBeGreaterThan(sentPos);

    // 큰 글자(Dynamic Type) 대응: 꼬리 줄은 flexWrap: wrap, 표식은 flexShrink: 1
    let cur = sentVia.parent;
    let hasWrap = false;
    while (cur) {
      const st = StyleSheet.flatten(cur.props?.style);
      if (st?.flexWrap === 'wrap') {
        hasWrap = true;
        break;
      }
      cur = cur.parent;
    }
    expect(hasWrap).toBe(true);
    const markStyle = StyleSheet.flatten(sentVia.props.style);
    expect(markStyle.flexShrink).toBe(1);

    // 화면 낭독 순서: 본문 → 명령줄에서 → 수정됨
    const row = screen.getByTestId('message-row');
    const a11yLabel = String(row.props.accessibilityLabel ?? '');
    const bodyPos = a11yLabel.indexOf('배포 로그를 정리했어요');
    const devPos = a11yLabel.indexOf('명령줄에서');
    const editedPos = a11yLabel.indexOf('수정됨');
    expect(bodyPos).toBeGreaterThanOrEqual(0);
    expect(devPos).toBeGreaterThan(bodyPos);
    expect(editedPos).toBeGreaterThan(devPos);
  });

  it('세 글을 묶어 둘째만 연결로 보냈을 때 둘째에만 서고 다시 읽어도 같다', () => {
    const m1 = message({id: 'msg-11', seq: 11, body: '첫째 글'});
    const m2 = message({id: 'msg-12', seq: 12, body: '둘째 글', sentVia: 'dev'});
    const m3 = message({id: 'msg-13', seq: 13, body: '셋째 글'});

    const renderGroup = (rows: Message[]) =>
      render(
        <View>
          {rows.map((row, idx) => (
            <MessageRow
              key={row.id}
              message={row}
              startsGroup={idx === 0}
              directory={DIRECTORY}
              chips={[]}
              nowMs={BASE_MS}
              actions={actions()}
            />
          ))}
        </View>,
      );

    const first = renderGroup([m1, m2, m3]);
    const rowsBefore = first.getAllByTestId('message-row');
    expect(rowsBefore).toHaveLength(3);
    expect(within(rowsBefore[0]).queryAllByTestId('sent-via-mark')).toHaveLength(0);
    expect(within(rowsBefore[1]).queryAllByTestId('sent-via-mark')).toHaveLength(1);
    expect(within(rowsBefore[2]).queryAllByTestId('sent-via-mark')).toHaveLength(0);
    first.unmount();

    const liveSecond = payloadToMessage({
      id: m2.id,
      channel_id: 'ch',
      seq: 12,
      type: 'text',
      body: '둘째 글',
      author_member_id: OTHER,
      hlc_ts: 12,
      hlc_count: 0,
      created_at_ms: BASE_MS,
      state: 'sent',
      sent_via: 'dev',
    });
    const baseState = reconcileMessages(emptyTimeline(), [m1, m2, m3]);
    const reloaded = reconcileMessages(baseState, [m1, liveSecond, m3]).messages;
    const second = renderGroup(reloaded);
    const rowsAfter = second.getAllByTestId('message-row');
    expect(within(rowsAfter[0]).queryAllByTestId('sent-via-mark')).toHaveLength(0);
    expect(within(rowsAfter[1]).queryAllByTestId('sent-via-mark')).toHaveLength(1);
    expect(within(rowsAfter[2]).queryAllByTestId('sent-via-mark')).toHaveLength(0);
  });

  it('밝게·어둡게 모두 textMuted 대비 4.5:1 이상이고 영어 화면에서 새 한글 문구는 0개다', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      const palette = paletteFor(scheme);
      const view = render(
        <FixedScheme scheme={scheme}>
          <MessageRow
            message={message({sentVia: 'dev'})}
            startsGroup
            directory={DIRECTORY}
            chips={[]}
            nowMs={BASE_MS}
            actions={actions()}
          />
        </FixedScheme>,
      );
      const label = within(view.getByTestId('sent-via-mark')).getByText('명령줄에서');
      const ink = StyleSheet.flatten(label.props.style).color as string;
      expect(ink).toBe(palette.textMuted);
      for (const ground of [palette.bg, palette.surface]) {
        expect(contrast(ink, ground)).toBeGreaterThanOrEqual(4.5);
      }
      view.unmount();
    }

    const enView = render(
      <MobileLocaleProvider
        createController={() =>
          createMobileLocaleController({
            port: {
              readPreference: () => 'en-US',
              writePreference: () => {},
              readDevice: () => ({languages: ['en-US']}),
            },
            initializeIntl: () => {},
          })
        }>
        <MessageRow
          message={message({body: 'Deployed release build', sentVia: 'dev'})}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={actions()}
        />
      </MobileLocaleProvider>,
    );

    const mark = await enView.findByTestId('sent-via-mark');
    const enLabel = within(mark).getByText('From command line');
    expect(enLabel.props.children).not.toMatch(/[가-힣]/);
    enView.unmount();
  });
});
