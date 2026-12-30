import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {Dimensions, StyleSheet} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../src/design/atoms';
import {HEADER_PARTS, headerParts} from '../src/design/headerParts';
import {HeaderActionGroup} from '../src/design/HeaderActionGroup';
import {estimateTextWidth} from '../src/design/textEstimate';
import {DM_AGENTS, font, space, TOUCH_TARGET} from '../src/design/tokens';
import {CONV, headRow} from '../src/features/conversation/convDesign';
import {ConversationHeader, type HuddleSlot} from '../src/features/conversation/ConversationHeader';
import {HEAD_ADD_ROOM, agentButtonRoom, headerEndWidth, headerLayout, headerRowGeometry, huddleChipWidth, pillContainerWidth} from '../src/features/conversation/headerPill';
import {cleanup, fireEvent, render, screen} from './fixtures/darkWorld';

// =============================================================================
// 대화 머리의 크기 (#8126) — 숫자 하나가 원 · 그림 · 얼굴 · 이름 글자 · 칩 · 초록 면을 함께 움직이고, 좁은 폭과 큰 글자에서도 이름 다섯 글자가
// 읽히며 단추와 겹치지 않는다.
// =============================================================================

const WINDOW_BEFORE = Dimensions.get('window');
afterEach(() => {
  cleanup();
  Dimensions.set({window: WINDOW_BEFORE, screen: WINDOW_BEFORE});
});

const flatten = (testID: string) => StyleSheet.flatten(screen.getByTestId(testID, {includeHiddenElements: true}).props.style) as Record<string, number>;

describe('크기는 숫자 하나다', () => {
  it('그려 본 세 벌이 그대로 나온다', () => {
    const drawn = ({circle, glyph, face, title}: ReturnType<typeof headerParts>) => [circle, glyph, face, title];
    expect([36, 42, 44].map(circle => drawn(headerParts(circle)))).toEqual([
      [36, 19, 28, 16],
      [42, 21, 32, 17],
      [44, 22, 34, 17],
    ]);
  });

  it('쓰는 벌은 44 이고, 대화 머리의 그림 · 얼굴 · 이름 · 초록 면이 모두 그 벌을 읽는다', () => {
    expect(HEADER_PARTS).toEqual(headerParts(44));
    expect([CONV.circle, CONV.glyph, CONV.titleFace, CONV.titleSize, CONV.cellFillH]).toEqual([44, 22, 34, 17, 38]);
  });

  it('다른 숫자를 골라도 얼굴과 초록 면은 원 안에 들고 누르는 자리는 44 이상이다', () => {
    for (let circle = 36; circle <= 48; circle += 1) {
      const parts = headerParts(circle);
      expect([circle, parts.face % 2, parts.face <= circle - 8, parts.cellFillH < circle]).toEqual([circle, 0, true, true]);
      expect(parts.cellHeight - 2 * parts.faceInset).toBe(circle);
      expect(Math.min(parts.cellHeight, parts.groupCell)).toBeGreaterThanOrEqual(TOUCH_TARGET);
    }
  });
});

describe('이름 다섯 글자는 읽힌다', () => {
  const NAME = '달무리 스튜디오 디자인팀 도우미';
  /** 「달무리 스튜…」 — 다섯 글자 · 띄어쓰기 하나 · 말줄임이 17pt 에서 차지하는 폭(시뮬레이터에서 잰 값). */
  const FIVE = (89.3 / 17) * CONV.titleSize;
  const cases = [320, 375, 393, 402].flatMap(width => [1, 2, 3].flatMap(cells => [1, 1.5, 3.1].flatMap(scale => [CONV.titleFace, CONV.titleGlyph].map(leading => ({width, cells, scale, leading})))));

  it.each(cases)('폭 $width · 오른쪽 칸 $cells · 글자 $scale 배 · 앞 표지 $leading', ({width, cells, scale, leading}) => {
    const endWidth = headerEndWidth({cells});
    const {startWidth, fit} = headerLayout({name: NAME, secondary: null, leading, windowWidth: width, fontScale: scale, endWidth});
    const shown = Math.min(scale, fit.nameScale);
    const room = pillContainerWidth(width, startWidth, endWidth, fit.gap) - 2 * fit.padX - (fit.leading > 0 ? fit.leading + CONV.headPillGap : 0);
    expect(room / shown).toBeGreaterThanOrEqual(FIVE - 0.01);
    expect(shown).toBeGreaterThanOrEqual(1);

    const row = headerRowGeometry({name: NAME, secondary: null, leading, windowWidth: width, fontScale: scale, groupCells: cells, chipWidth: null});
    expect(row.pill.x - row.back.right).toBeGreaterThanOrEqual(space.xs);
    expect(row.group.x - row.pill.right).toBeGreaterThanOrEqual(space.xs);
    expect(row.pill.x + row.pill.right).toBeCloseTo(row.pillContainer.x + row.pillContainer.right, 4);
  });

  it('이름이 덜 커지는 것은 폭 320 뿐이다 — 그 밖에서는 글자가 끝까지 자란다', () => {
    const capped = cases.filter(({width, cells, scale, leading}) =>
      headerLayout({name: NAME, secondary: null, leading, windowWidth: width, fontScale: scale, endWidth: headerEndWidth({cells})}).fit.nameScale < Math.min(scale, BAR_CONTROL_MAX_SCALE));
    expect(new Set(capped.map(({width}) => width))).toEqual(new Set([320]));
  });

  it('자리가 넉넉하면 아무것도 비키지 않고, 짧은 이름은 폭 320 에서도 얼굴을 지킨다', () => {
    const at = (name: string, windowWidth: number, cells: number) =>
      headerLayout({name, secondary: null, leading: CONV.titleFace, windowWidth, fontScale: 1, endWidth: headerEndWidth({cells})}).fit;
    expect(at(NAME, 402, 2)).toMatchObject({gap: CONV.headGap, padX: CONV.headPillPadX, leading: CONV.titleFace});
    expect(at('코메토', 320, 2)).toMatchObject({gap: CONV.headGap, leading: CONV.titleFace});
    expect(at(NAME, 320, 2)).toMatchObject({gap: space.xs, leading: CONV.titleFace});
    expect(at(NAME, 320, 3)).toMatchObject({gap: space.xs, leading: 0});
  });
});

describe('대표 얼굴과 수 또는 ＋ (#8126)', () => {
  const NAMES = ['윤서', '김하늘바람별구름이정답고운사람들모임'];
  const member = (id: string, displayName: string, kind: 'agent' | 'human' = 'agent') =>
    ({id, kind, displayName, handle: id, status: 'active', workspaceId: 'w', channelIds: [], capabilities: [], channelCount: 0, createdAtMs: 0, updatedAtMs: 0} as unknown as RosterMember);
  const LONG = [member('weekly', '주간 보고 정리 도우미'), member('cometto', '코메토')];
  const cases = [320, 375, 402].flatMap(windowWidth => [1, 1.6].flatMap(fontScale =>
    [0, 1, 12].flatMap(count => ['none', 'idle', 'joined'].map(huddle => ({windowWidth, fontScale, count, huddle})))));

  it.each(cases)('폭 $windowWidth · 글자 $fontScale · 수 $count · 허들 $huddle 에서 이름 세 글자와 모든 단추가 남는다', ({windowWidth, fontScale, count, huddle}) => {
    const after = count ? agentButtonRoom(count) : HEAD_ADD_ROOM;
    const chipWidth = huddle === 'joined' ? huddleChipWidth({text: '12', micOff: true, fontScale, windowWidth, after}) : null;
    const groupCells = huddle === 'idle' ? 3 : 2;
    const props = {name: NAMES[1], secondary: '12명', leading: CONV.titleGlyph, windowWidth, fontScale, after};
    const row = headerRowGeometry({...props, groupCells, chipWidth});
    const {fit, showSecondary} = headerLayout({...props, endWidth: headerEndWidth({cells: groupCells, chipWidth})});
    expect(showSecondary).toBe(windowWidth === 402 && !count && huddle === 'none' && fontScale === 1);
    const available = row.pill.width - (showSecondary ? CONV.headPillGap + estimateTextWidth('12명', font.meta, fontScale) : 0) - 2 * fit.padX - (fit.leading ? fit.leading + CONV.headPillGap : 0);
    expect(available).toBeGreaterThanOrEqual(3.4 * (fit.compact ? 14 : CONV.titleSize) * Math.min(fontScale, fit.nameScale) - 0.01);
    expect(row.add!.width).toBe(count === 0 ? 34 : count === 1 ? 53 : 61);
    expect(row.add!.x - row.pill.right).toBeCloseTo(DM_AGENTS.addGap);
    expect(row.pill.x).toBeGreaterThan(row.back.right);
    expect(row.add!.right).toBeLessThan((row.chip ?? row.group).x);
    expect(row.pill.x + row.add!.right).toBeCloseTo(row.pillContainer.x + row.pillContainer.right);
  });

  it('이름을 14로 줄인 모양에서도 남는 자리만큼만 커진다: 폭 320에서는 402보다 덜 커지고 이름이 잘리지 않는다', () => {
    const after = agentButtonRoom(12);
    const at = (windowWidth: number) => {
      const chipWidth = huddleChipWidth({text: '12', micOff: true, fontScale: 1.6, windowWidth, after});
      const props = {name: '디자인', secondary: null, leading: CONV.titleGlyph, windowWidth, fontScale: 1.6, after};
      const {fit} = headerLayout({...props, endWidth: headerEndWidth({cells: 2, chipWidth})});
      const {pill} = headerRowGeometry({...props, groupCells: 2, chipWidth});
      return {...fit, room: pill.width - 2 * fit.padX};
    };
    expect(at(402)).toMatchObject({compact: true});
    expect(at(402).nameScale).toBeGreaterThan(1.6);
    const narrow = at(320);
    expect(narrow.compact).toBe(true);
    expect(narrow.nameScale).toBeGreaterThanOrEqual(1);
    expect(narrow.nameScale).toBeLessThan(at(402).nameScale);
    expect(3 * 14 * narrow.nameScale).toBeLessThanOrEqual(narrow.room + 0.01);
  });

  it('채널의 인원은 여유가 있을 때만 서고 큰 글자에서 먼저 숨는다', () => {
    const at = (fontScale: number) => headerLayout({name: '배송', secondary: '12명', leading: CONV.titleGlyph, windowWidth: 402,
      fontScale, endWidth: headerEndWidth({cells: 2}), after: agentButtonRoom(1)});
    expect(at(1).showSecondary).toBe(true);
    expect(at(1.6).showSecondary).toBe(false);
  });

  it('대표 단추는 높이 34, 누르는 높이 44이고 보이는 글은 수뿐이다', () => {
    const window = {...WINDOW_BEFORE, width: 402, fontScale: 1};
    Dimensions.set({window, screen: window});
    const directory = makeDirectory([member('p', '한지후', 'human'), ...LONG]);
    render(
      <ConversationHeader title="한지후" kind="dm" peerId="p" peerStatusTone="ok" peerStatusLabel="온라인" directory={directory}
        agents={{agents: LONG, spoken: '한지후, 주간 보고 정리 도우미, 코메토 함께'}} onOpenAgents={() => {}} agentsOpen={false}
        onBack={() => {}} onOpenInfo={() => {}} onOpenMenu={() => {}} onOpenSearch={() => {}} railStatus="connected" />,
    );
    expect(flatten('dm-agents-button')).toMatchObject({height: 44, flexShrink: 0, marginLeft: 6});
    expect(flatten('conversation-add-agent-face')).toMatchObject({height: 34, width: 53});
    expect(flatten('dm-agent-tag')).toMatchObject({gap: 5, paddingLeft: 6, paddingRight: 11});
    expect(flatten('dm-agent-count')).toMatchObject({fontSize: 14, fontWeight: '600'});
    expect(screen.getByTestId('dm-agents-button').props.accessibilityLabel).toBe('에이전트 2');
    expect(screen.getByTestId('conversation-info-button').props.accessibilityLabel).toContain('한지후, 주간 보고 정리 도우미, 코메토 함께, 온라인');
    expect(screen.queryByTestId('conversation-title-status')).toBeNull();
    expect(screen.queryByText('주간 보고 정리 도우미')).toBeNull();
  });

  it('＋는 지름 34 · 그림 16 이고 누르는 자리는 44 다. 펼침을 말하고, 자리를 주는 것은 알약이다', () => {
    const window = {...WINDOW_BEFORE, width: 375, fontScale: 1};
    Dimensions.set({window, screen: window});
    const onAddAgent = jest.fn();
    const mount = (addingAgent: boolean) => (
      <ConversationHeader title={NAMES[1]} kind="dm" peerId="p" directory={makeDirectory([])} onAddAgent={onAddAgent} addingAgent={addingAgent}
        onBack={() => {}} onOpenInfo={() => {}} onOpenMenu={() => {}} onOpenSearch={() => {}} railStatus="connected" />
    );
    const {rerender} = render(mount(false));
    const plus = () => screen.getByTestId('conversation-add-agent');
    expect([plus().props.accessibilityLabel, plus().props.accessibilityState]).toEqual(['에이전트 추가', {expanded: false}]);
    expect([flatten('conversation-add-agent-face').width, flatten('conversation-add-agent-face').height]).toEqual([34, 34]);
    expect([flatten('conversation-add-agent').width, flatten('conversation-add-agent').height]).toEqual([TOUCH_TARGET, TOUCH_TARGET]);
    // 44 의 상자가 이웃과 겹쳐, 그림끼리의 틈은 6 이고 오른쪽으로 더 차지하는 것이 없다.
    expect(flatten('conversation-add-agent').marginLeft + (TOUCH_TARGET - 34) / 2).toBe(6);
    expect(flatten('conversation-add-agent').marginRight + (TOUCH_TARGET - 34) / 2).toBe(0);
    expect(flatten('conversation-add-agent').flexShrink ?? 0).toBe(0);
    // 머리는 ＋의 자리를 빼고 이름의 모양을 정한다: 좁은 폭에서 여백이 먼저 준다.
    const shape = (after: number) => headerLayout({name: NAMES[1], secondary: null, leading: CONV.titleFace, windowWidth: 375, fontScale: 1, endWidth: headerEndWidth({cells: 2}), after}).fit;
    expect(shape(HEAD_ADD_ROOM)).not.toEqual(shape(0));
    expect([flatten('conversation-header-row').gap, flatten('conversation-info-button').paddingHorizontal]).toEqual([shape(HEAD_ADD_ROOM).gap, shape(HEAD_ADD_ROOM).padX]);
    const button = {x: 156, y: 44, width: 44, height: 44};
    fireEvent.press(plus(), {currentTarget: {
      measureInWindow: (done: (...args: number[]) => void) => done(button.x, button.y, button.width, button.height),
    }});
    expect(onAddAgent).toHaveBeenCalledTimes(1);
    expect(onAddAgent).toHaveBeenCalledWith(button);
    rerender(mount(true));
    expect(plus().props.accessibilityState).toEqual({expanded: true});
  });
});

describe('머리가 그 모양대로 그린다', () => {
  const PEER = '00000000-0000-7000-8000-0000000000d1';
  const DIRECTORY = makeDirectory([{id: PEER, kind: 'agent', displayName: '달무리 스튜디오 디자인팀 도우미', handle: 'helper', status: 'active', workspaceId: 'w', channelIds: [], capabilities: [], channelCount: 0, createdAtMs: 0, updatedAtMs: 0} as unknown as RosterMember]);
  const huddle: HuddleSlot = {state: 'idle', label: '허들 시작', onPress: () => {}};
  const mount = (width: number, fontScale: number, slot?: HuddleSlot) => {
    const window = {...WINDOW_BEFORE, width, fontScale};
    Dimensions.set({window, screen: window});
    render(
      <ConversationHeader title="달무리 스튜디오 디자인팀 도우미" kind="dm" peerId={PEER} peerStatusTone="ok" peerStatusLabel="응답함" directory={DIRECTORY}
        onBack={() => {}} onOpenInfo={() => {}} onOpenMenu={() => {}} onOpenSearch={() => {}} huddle={slot} railStatus="connected" />,
    );
  };

  it('폭 402: 얼굴 · 이름 · 상태 낱말이 원과 같은 높이의 알약에 선다', () => {
    mount(402, 1);
    expect(flatten('header-back')).toMatchObject({width: HEADER_PARTS.circle, height: HEADER_PARTS.circle});
    expect(flatten('conversation-info-button')).toMatchObject({minHeight: HEADER_PARTS.circle, paddingHorizontal: CONV.headPillPadX});
    expect(flatten('conversation-title-face')).toMatchObject({width: HEADER_PARTS.face, height: HEADER_PARTS.face});
    expect(flatten('conversation-title').fontSize).toBe(HEADER_PARTS.title);
    expect(flatten('conversation-header-row').gap).toBe(headRow.gap);
    expect(screen.getByTestId('conversation-title-status')).toBeTruthy();
  });

  it('폭 320 · 칸 셋 · 큰 글자: 얼굴이 비키고 이름은 정한 배율까지만 자라며, 단추 셋은 모두 44 로 남는다', () => {
    mount(320, 1.5, huddle);
    expect(screen.queryByTestId('conversation-title-face', {includeHiddenElements: true})).toBeNull();
    const {fit} = headerLayout({name: '달무리 스튜디오 디자인팀 도우미', secondary: null, leading: CONV.titleFace, windowWidth: 320, fontScale: 1.5, endWidth: headerEndWidth({cells: 3})});
    expect(screen.getByTestId('conversation-title').props.maxFontSizeMultiplier).toBe(fit.nameScale);
    expect(flatten('conversation-header-row').gap).toBe(space.xs);
    expect(flatten('conversation-info-button').paddingHorizontal).toBe(space.sm);
    for (const id of ['conversation-huddle', 'conversation-search', 'conversation-menu']) {
      expect([id, flatten(id).width, flatten(id).height]).toEqual([id, TOUCH_TARGET, TOUCH_TARGET]);
    }
  });
});

it('열린 허들의 초록 면은 원의 크기를 따라가고 묶음의 유리 면은 원과 같은 높이다', () => {
  render(<HeaderActionGroup actions={[
    {key: 'huddle', testID: 'huddle', iconTestID: 'huddle-icon', label: '허들 참가', icon: 'headphones', live: {count: 12}, onPress: () => {}},
    {key: 'menu', testID: 'menu', label: '메뉴', icon: 'kebab', onPress: () => {}},
  ]} />);
  const fill = flatten('huddle-fill');
  expect(fill.height).toBe(HEADER_PARTS.circle - 6);
  // 헤드폰과 두 자리 수가 둥근 면 안에 든다: 헤드폰의 위 모서리 높이에서 잰 면의 가로가 둘의 폭보다 넓다.
  const icon = flatten('huddle-icon').height;
  const wide = icon + space.xs / 2 + estimateTextWidth('12', font.meta, 1);
  expect(2 * Math.sqrt((fill.height / 2) ** 2 - (icon / 2) ** 2)).toBeGreaterThanOrEqual(wide);
  const face = flatten('conversation-header-group-face');
  expect(flatten('conversation-header-group').height).toBe(HEADER_PARTS.cellHeight);
  expect(HEADER_PARTS.cellHeight - face.top - face.bottom).toBe(HEADER_PARTS.circle);
});
