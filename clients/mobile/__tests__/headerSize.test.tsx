import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';
import React from 'react';
import {Dimensions, StyleSheet} from 'react-native';

import {BAR_CONTROL_MAX_SCALE} from '../src/design/atoms';
import {HEADER_PARTS, headerParts} from '../src/design/headerParts';
import {HeaderActionGroup} from '../src/design/HeaderActionGroup';
import {estimateTextWidth} from '../src/design/textEstimate';
import {DM_AGENTS, font, space, TOUCH_TARGET} from '../src/design/tokens';
import {dmAgentTagSize} from '../src/features/agents/DmAgentTag';
import {CONV, headRow} from '../src/features/conversation/convDesign';
import {ConversationHeader, type HuddleSlot} from '../src/features/conversation/ConversationHeader';
import {HEAD_ADD_ROOM, headAddFits, headerEndWidth, headerLayout, headerRowGeometry, huddleChipWidth, pillContainerWidth, pillNaturalWidth} from '../src/features/conversation/headerPill';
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

describe('함께 있는 에이전트의 이름표가 서는 머리 (#8126)', () => {
  const member = (id: string, displayName: string, kind: 'agent' | 'human' = 'agent') =>
    ({id, kind, displayName, handle: id, status: 'active', workspaceId: 'w', channelIds: [], capabilities: [], channelCount: 0, createdAtMs: 0, updatedAtMs: 0} as unknown as RosterMember);
  const LONG = [member('weekly', '주간 보고 정리 도우미'), member('cometto', '코메토')];
  const SHORT = [member('dots', '닷츠'), member('cometto', '코메토')];
  const rooms = (['한지후', '김하늘바람별구름이정답고운사람들모임'] as const).flatMap(name => [LONG, SHORT].flatMap(agents =>
    [375, 393, 402].flatMap(width => ([[2, 1], [2, 1.5], [2, 3.1], [3, 1]] as const).map(([cells, scale]) => ({name, agents, width, cells, scale})))));

  it.each(rooms)('$name · 폭 $width · 오른쪽 칸 $cells · 글자 $scale 배: 이름표가 다 줄면 사람 이름 다섯 글자(짧으면 전체)가 남는다', ({name, agents, width, cells, scale}) => {
    const tag = dmAgentTagSize(agents, scale);
    const endWidth = headerEndWidth({cells});
    const {startWidth, fit} = headerLayout({name, secondary: null, leading: CONV.titleFace, windowWidth: width, fontScale: scale, endWidth, tag});
    const shown = Math.min(scale, fit.nameScale);
    const room = pillContainerWidth(width, startWidth, endWidth, fit.gap) - 2 * fit.padX - (fit.leading > 0 ? fit.leading + CONV.headPillGap : 0) - DM_AGENTS.tagBefore - tag.least;
    expect(room / shown).toBeGreaterThanOrEqual(Math.min((89.3 / 17) * CONV.titleSize, estimateTextWidth(name, CONV.titleSize, 1)) - 0.01);
    expect(shown).toBeGreaterThanOrEqual(1);
  });

  it('자리가 넉넉하면 이름표까지 다 선 알약이 가운데이고, 이름표가 없을 때의 머리는 그대로다', () => {
    const at = (tag: ReturnType<typeof dmAgentTagSize> | null) =>
      headerLayout({name: '윤서', secondary: null, leading: CONV.titleFace, windowWidth: 402, fontScale: 1, endWidth: headerEndWidth({cells: 2}), tag});
    const tag = dmAgentTagSize([member('cometto', '코메토')], 1);
    expect(at(tag).startWidth).toBe(headerEndWidth({cells: 2}));
    expect(at(null)).toEqual(headerLayout({name: '윤서', secondary: null, leading: CONV.titleFace, windowWidth: 402, fontScale: 1, endWidth: headerEndWidth({cells: 2})}));
    const natural = (over: object) => pillNaturalWidth({name: '윤서', secondary: null, leading: CONV.titleFace, fontScale: 1, ...over});
    expect(natural({tag}) - natural({})).toBe(DM_AGENTS.tagBefore + tag.natural);
  });

  it('이름표는 높이 20 · 반경 10 이고 이름보다 먼저 준다. 얼굴과 「+1」은 줄지 않는다', () => {
    const window = {...WINDOW_BEFORE, width: 402, fontScale: 1};
    Dimensions.set({window, screen: window});
    const directory = makeDirectory([member('p', '한지후', 'human'), ...LONG]);
    render(
      <ConversationHeader title="한지후" kind="dm" peerId="p" peerStatusTone="ok" peerStatusLabel="온라인" directory={directory}
        agents={{channelId: 'dm-size', agents: LONG, spoken: '한지후, 주간 보고 정리 도우미, 코메토 함께'}} onOpenAgents={() => {}} agentsOpen={false}
        onBack={() => {}} onOpenInfo={() => {}} onOpenMenu={() => {}} onOpenSearch={() => {}} railStatus="connected" />,
    );
    const {least} = dmAgentTagSize(LONG, 1);
    expect(flatten('dm-agent-tag')).toMatchObject({height: 20, borderRadius: 10, minWidth: least, marginLeft: DM_AGENTS.tagBefore - CONV.headPillGap});
    expect(flatten('dm-agent-tag').flexShrink).toBeGreaterThan(100 * flatten('conversation-title').flexShrink);
    expect([flatten('dm-agent-tag-name').flexShrink, flatten('dm-agent-tag-more').flexShrink]).toEqual([1, undefined]);
    // 상태 낱말은 이름표에 자리를 내주고, 점과 낭독이 말한다.
    expect(screen.queryByTestId('conversation-title-status', {includeHiddenElements: true})).toBeNull();
    expect(screen.getByTestId('conversation-title-status-dot', {includeHiddenElements: true})).toBeTruthy();
    expect(screen.getByTestId('dm-agents-button').props.accessibilityLabel).toBe('한지후, 주간 보고 정리 도우미, 코메토 함께, 온라인');
  });
});

describe('이름 옆의 ＋ (#8126, 확정 시안 phone-1228 5 B)', () => {
  const NAMES = ['윤서', '김하늘바람별구름이정답고운사람들모임'];
  const agent = (id: string, displayName: string) => ({id, kind: 'agent', displayName, handle: id, status: 'active', workspaceId: 'w', channelIds: [], capabilities: [], channelCount: 0, createdAtMs: 0, updatedAtMs: 0}) as unknown as RosterMember;
  const DUO = [agent('weekly', '주간 보고 정리 도우미'), agent('cometto', '코메토')];
  const cases = NAMES.flatMap(name => [null, DUO].flatMap(agents => [320, 375, 402].flatMap(width => [2, 3].flatMap(cells => [1, 1.5, 3.1].map(scale => ({name, agents, width, cells, scale}))))));

  it.each(cases)('$name · 폭 $width · 오른쪽 칸 $cells · 글자 $scale 배: 뒤로 · 이름 · ＋ · 찾기 · ⋮가 겹치지 않고 한 줄이다', ({name, agents, width, cells, scale}) => {
    const row = headerRowGeometry({name, secondary: null, leading: CONV.titleFace, windowWidth: width, fontScale: scale, groupCells: cells, chipWidth: null, tag: agents === null ? null : dmAgentTagSize(agents, scale), after: HEAD_ADD_ROOM});
    // 줄지 않는 것은 ＋이고 알약과의 틈도 그대로다. 둘이 한 덩어리로 가운데에 선다.
    expect(row.add).toMatchObject({width: 34});
    expect(row.add!.x - row.pill.right).toBeCloseTo(6, 4);
    expect(row.pill.x - row.back.right).toBeGreaterThanOrEqual(space.xs);
    expect(row.group.x - row.add!.right).toBeGreaterThanOrEqual(space.xs);
    expect(row.pill.x + row.add!.right).toBeCloseTo(row.pillContainer.x + row.pillContainer.right, 4);
  });

  it('폭 375 에서 가장 큰 글자로도 긴 이름은 다섯 글자가 남는다', () => {
    const endWidth = headerEndWidth({cells: 2});
    for (const scale of [1, 1.5, 3.1]) {
      const {startWidth, fit} = headerLayout({name: NAMES[1], secondary: null, leading: CONV.titleFace, windowWidth: 375, fontScale: scale, endWidth, after: HEAD_ADD_ROOM});
      const room = pillContainerWidth(375, startWidth, endWidth, fit.gap) - HEAD_ADD_ROOM - 2 * fit.padX - (fit.leading > 0 ? fit.leading + CONV.headPillGap : 0);
      expect(room / Math.min(scale, fit.nameScale)).toBeGreaterThanOrEqual((89.3 / 17) * CONV.titleSize - 0.01);
    }
  });

  it('좁아지면 이름표의 이름 → 사람의 이름 차례로 준다. 이름표의 이름이 설 자리가 없으면 얼굴과 「+1」만 빈자리 없이 선다', () => {
    const tag = dmAgentTagSize(DUO, 1);
    const at = (width: number, name: string) => headerLayout({name, secondary: null, leading: CONV.titleFace, windowWidth: width, fontScale: 1, endWidth: headerEndWidth({cells: 2}), tag, after: HEAD_ADD_ROOM});
    expect(at(700, '윤서').tag).toEqual(tag);
    expect(at(375, NAMES[1]).tag).toEqual({least: tag.least, natural: tag.least});
  });

  it('이름이 세 글자도 못 서는 자리에서만 ＋가 비킨다: 폭 375 · 에이전트 둘 · 허들에 든 긴 이름', () => {
    const chip = headerEndWidth({cells: 2, chipWidth: huddleChipWidth({text: '2', micOff: true, fontScale: 1})});
    const fits = (name: string, windowWidth: number, agents: typeof DUO | null, endWidth: number) =>
      headAddFits({name, leading: CONV.titleFace, windowWidth, fontScale: 1, endWidth, tag: agents === null ? null : dmAgentTagSize(agents, 1)});
    expect(fits(NAMES[1], 375, DUO, chip)).toBe(false);
    // 짧은 이름은 제 이름만 서면 되고, 이름표나 허들이 하나만 서면 긴 이름도 자리가 있다.
    expect([fits(NAMES[1], 375, null, chip), fits(NAMES[1], 375, DUO, headerEndWidth({cells: 2})), fits(NAMES[1], 402, DUO, headerEndWidth({cells: 2}))]).toEqual([true, true, true]);
  });

  it('＋가 비키면 이름 알약만 남고, 펼쳐 둔 동안에는 그대로 선다', () => {
    const window = {...WINDOW_BEFORE, width: 320, fontScale: 1};
    Dimensions.set({window, screen: window});
    const mount = (addingAgent: boolean) => (
      <ConversationHeader title={NAMES[1]} kind="dm" peerId="p" directory={makeDirectory([])} onAddAgent={() => {}} addingAgent={addingAgent}
        agents={{channelId: 'c', agents: DUO, spoken: NAMES[1]}} onOpenAgents={() => {}}
        onBack={() => {}} onOpenInfo={() => {}} onOpenMenu={() => {}} onOpenSearch={() => {}} railStatus="connected" />
    );
    const {rerender} = render(mount(false));
    expect(headAddFits({name: NAMES[1], leading: CONV.titleFace, windowWidth: 320, fontScale: 1, endWidth: headerEndWidth({cells: 2}), tag: dmAgentTagSize(DUO, 1)})).toBe(false);
    expect(screen.queryByTestId('conversation-add-agent')).toBeNull();
    rerender(mount(true));
    expect(screen.getByTestId('conversation-add-agent')).toBeTruthy();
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
    fireEvent.press(plus());
    expect(onAddAgent).toHaveBeenCalledTimes(1);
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
