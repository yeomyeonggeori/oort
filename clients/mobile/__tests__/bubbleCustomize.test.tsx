import type {Message} from '@momo/core/lib/api';
import {
  BUBBLE_CORNER_RADII,
  BUBBLE_LINK_MIN_CONTRAST,
  BUBBLE_MINE_TOKEN_IDS,
  BUBBLE_OTHER_MIN_DISTANCE,
  BUBBLE_OTHER_TOKEN_IDS,
  BUBBLE_TEXT_MIN_CONTRAST,
} from '@momo/core/design/bubble';
import {contrast, fromOklch, oklabDistance, parseHex, toOklch} from '@momo/core/design/color';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Pressable, Text} from 'react-native';

import {ThemeControl} from '../src/design/ThemeControl';
import {DS2_COMBOS} from '../src/design/ds2Tokens';
import {FixedScheme, ThemeProvider, useTheme} from '../src/design/theme';
import {paletteFrom, space, TOUCH_TARGET} from '../src/design/tokens';
import {resolveSignal} from '@momo/core/design/signal';
import {
  bubbleFor,
  conversationFloor,
  inlineCodeFor,
  otherBubbleFill,
  quoteHeadFor,
  resolveBubbleTokens,
} from '../src/features/conversation/bubble';
import {CONV} from '../src/features/conversation/convDesign';
import {MessageRow} from '../src/features/conversation/MessageRow';
import {NON_SECRET_KEYS, __setNonSecretStore} from '../src/storage/kv';
import {sweepHangulWord} from './fixtures/hangulWord';
import {flat, member} from './testkit';

/** 시험 보조: `#rrggbbaa` 반투명 코드 칩의 실제 합성 바탕색을 구한다. */
function inlineCodeEffectiveBg(chipBg: string, bubbleBg: string): string {
  if (/^#[0-9a-f]{8}$/i.test(chipBg)) {
    const fg = parseHex(chipBg.slice(0, 7));
    const bg = parseHex(bubbleBg);
    if (!fg || !bg) return bubbleBg;
    const alpha = parseInt(chipBg.slice(7, 9), 16) / 255;
    const blend = (f: number, b: number) => Math.round(f * alpha + b * (1 - alpha));
    return (
      '#' +
      [blend(fg[0], bg[0]), blend(fg[1], bg[1]), blend(fg[2], bg[2])]
        .map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0'))
        .join('')
    );
  }
  return chipBg;
}

// =============================================================================
// #6591 — 폰 말풍선 꾸미기 (내 색 · 남 색 · 모서리, 시안 8 C6).
//
// Acceptance 항목과 시안 8 C6 계약(테마 토큰 기반 내 6칸 · 남 5칸 · 도움말 · 직접 입력 ·
// 모서리 셋 · 「처음 값으로」)을 폰 렌더 · 저장소 · 대화 행 색 값으로 끝까지 단정한다.
// =============================================================================

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BASE_MS = 1_700_000_000_000;

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: '박서연', handle: 'seoyeon'}),
  member({id: OTHER, displayName: '이도현', handle: 'dohyeon'}),
]);

const ACTIONS = {
  myMemberId: SELF,
  onToggleReaction: async () => {},
  onEdit: async () => {},
  onDelete: async () => {},
};

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    channelId: 'ch',
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: SELF,
    type: 'text',
    body: '안녕하세요 @dohyeon 그리고 @seoyeon [링크](https://example.com)',
    state: 'sent',
    createdAtMs: BASE_MS,
    ...over,
  };
}

function memoryStore() {
  const map = new Map<string, string>();
  return {
    map,
    getString: (key: string) => map.get(key),
    set: (key: string, value: string) => void map.set(key, value),
    remove: (key: string) => map.delete(key),
  };
}

let store = memoryStore();
const saved = () => JSON.parse(store.map.get(NON_SECRET_KEYS.appearance) ?? 'null');

function seededRandom(seed: number): () => number {
  let state = Math.abs(Math.floor(seed)) % 4294967296;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

function randomHexColors(count: number, seed = 6591): string[] {
  const next = seededRandom(seed);
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const rgb = [0, 1, 2].map(() => Math.floor(next() * 256).toString(16).padStart(2, '0'));
    out.push(`#${rgb.join('')}`.toUpperCase());
  }
  return out;
}

function openCustomInput(): void {
  fireEvent.press(screen.getByTestId('appearance-bubble-mine-custom-row'));
}

beforeEach(() => {
  store = memoryStore();
  __setNonSecretStore(store);
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  __setNonSecretStore(null);
});

describe('A1 — 무작위 색 1,000개에서도 말풍선 글자 대비 4.5:1 미만 0건 (#6591)', () => {
  it('무작위 1,000색을 폰 bubbleFor에 넣어도 모든 테마×모드에서 4.5:1 미만은 0건이다', () => {
    const colors = randomHexColors(1000, 6591);
    for (const [theme, mode] of DS2_COMBOS) {
      const palette = paletteFrom(theme, mode);
      let adjustedCount = 0;
      const low: string[] = [];
      for (const hex of colors) {
        const res = resolveBubbleTokens(palette, {mine: {bg: hex}});
        if (res.mineState.kind === 'custom' && res.mineState.adjusted) adjustedCount += 1;
        if (contrast(res.tokens.mine.fg, res.tokens.mine.bg) < BUBBLE_TEXT_MIN_CONTRAST) {
          low.push(`${theme}/${mode}/${hex}`);
        }
      }
      expect(low).toEqual([]);
      expect(adjustedCount).toBeGreaterThan(20);
    }
  });

  it('대비가 모자란 색을 UI에 넣으면 명도를 옮겨 맞춘 뒤 알리고, 미리보기 대비가 4.5:1 이상이다', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    render(
      <ThemeProvider>
        <ThemeControl />
      </ThemeProvider>,
    );
    openCustomInput();
    fireEvent.changeText(screen.getByTestId('appearance-bubble-mine-input'), '#7A7A7A');
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-apply'));

    expect(saved().bubble).toEqual({mine: {bg: '#7A7A7A'}});
    expect(screen.getByTestId('appearance-bubble-mine-notice')).toHaveTextContent(/대비를 위해 조정됨/);
    expect(announce).toHaveBeenCalledWith(expect.stringMatching(/대비를 위해 조정됨/));
    // ⑥ 직접 고른 색 칸에 고름 링이 서고 「직접 입력」 줄에 저장 hex가 보인다.
    expect(screen.getByTestId('appearance-bubble-mine-custom-swatch').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('appearance-bubble-mine-custom-row-detail')).toHaveTextContent('#7A7A7A');

    const preview = flat(screen.getByTestId('appearance-bubble-preview-mine').props.style);
    const previewText = flat(within(screen.getByTestId('appearance-bubble-preview-mine')).getByText(/같이 볼까요/).props.style);
    expect(String(preview.backgroundColor).toLowerCase()).not.toBe('#7a7a7a');
    expect(contrast(String(previewText.color), String(preview.backgroundColor))).toBeGreaterThanOrEqual(
      BUBBLE_TEXT_MIN_CONTRAST,
    );
  });
});

describe('A2 — 남 말풍선과 구별되지 않는 색은 거절한다 (경계 양쪽 단정)', () => {
  it('남 말풍선과 OKLab 거리 하한 바로 안쪽은 거절(저장 0), 바로 바깥쪽은 통과한다', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
    const light = paletteFrom('dawnsky', 'light');
    const otherBg = otherBubbleFill(light);
    const base = toOklch(otherBg);
    let inside = '';
    let outside = '';
    for (let step = 1; step <= 400; step += 1) {
      const cand = fromOklch({L: Math.max(0.2, base.L - step * 0.001), C: base.C, h: base.h});
      if (oklabDistance(cand, otherBg) < BUBBLE_OTHER_MIN_DISTANCE) {
        inside = cand;
      } else {
        outside = cand;
        break;
      }
    }
    expect(oklabDistance(inside, otherBg)).toBeLessThan(BUBBLE_OTHER_MIN_DISTANCE);
    expect(oklabDistance(outside, otherBg)).toBeGreaterThanOrEqual(BUBBLE_OTHER_MIN_DISTANCE);

    render(
      <ThemeProvider>
        <ThemeControl />
      </ThemeProvider>,
    );
    openCustomInput();

    // 경계 안쪽 → 거절 + 오류 톤 + 저장 0.
    fireEvent.changeText(screen.getByTestId('appearance-bubble-mine-input'), inside);
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-apply'));
    expect(saved()).toBeNull();
    const notice = screen.getByTestId('appearance-bubble-mine-notice');
    expect(notice).toHaveTextContent(/남 말풍선 색과 너무 비슷해서 쓸 수 없어요/);
    expect(flat(notice.props.style).color).toBe(light.dangerText);
    expect(announce).toHaveBeenCalledWith(expect.stringMatching(/남 말풍선 색과 너무 비슷해서 쓸 수 없어요/));

    // 경계 바깥쪽 → 통과 + 저장.
    fireEvent.changeText(screen.getByTestId('appearance-bubble-mine-input'), outside);
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-apply'));
    expect(saved().bubble?.mine?.bg).toBe(outside.toUpperCase());
  });

  it('남 말풍선을 테마 옅은 면으로 바꾼 뒤 그와 같은 색을 내 말풍선에 넣으면 거절된다', () => {
    const light = paletteFrom('dawnsky', 'light');
    render(
      <ThemeProvider>
        <ThemeControl />
      </ThemeProvider>,
    );
    fireEvent.press(screen.getByTestId('appearance-bubble-other-agent'));
    expect(saved().bubble?.other?.bg).toBe(light.agentSurface.toUpperCase());

    openCustomInput();
    fireEvent.changeText(screen.getByTestId('appearance-bubble-mine-input'), light.agentSurface);
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-apply'));
    expect(saved().bubble?.mine).toBeUndefined();
    expect(screen.getByTestId('appearance-bubble-mine-notice')).toHaveTextContent(/남 말풍선/);
  });

  it('형식이 틀린 색은 거절하고 저장하지 않는다', () => {
    render(
      <ThemeProvider>
        <ThemeControl />
      </ThemeProvider>,
    );
    openCustomInput();
    fireEvent.changeText(screen.getByTestId('appearance-bubble-mine-input'), '파랑');
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-apply'));
    expect(saved()).toBeNull();
    expect(screen.getByTestId('appearance-bubble-mine-notice')).toHaveTextContent(/#RRGGBB/);
  });
});

describe('A3 · A4 — 모서리 셋(22 · 18 · 8)만 저장 · 「처음 값으로」 뒤 말풍선 값 0개', () => {
  it('둥글게(22) · 보통(18) · 각지게(8) 셋을 누르면 그 값만 저장되고 미리보기와 대화 말풍선이 즉시 바뀐다', () => {
    render(
      <ThemeProvider>
        <ThemeControl />
        <MessageRow
          message={message({body: '모서리 확인'})}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={ACTIONS}
        />
      </ThemeProvider>,
    );

    const cases = [
      ['round', 22],
      ['regular', 18],
      ['square', 8],
    ] as const;

    for (const [id, radius] of cases) {
      fireEvent.press(screen.getByTestId(`appearance-bubble-corner-${id}`));
      expect(saved().bubble?.radius).toBe(radius);
      expect(flat(screen.getByTestId('appearance-bubble-preview-mine').props.style).borderRadius).toBe(radius);
      expect(flat(screen.getByTestId('message-bubble').props.style).borderRadius).toBe(radius);
    }
  });

  it('setBubble에 셋(22 · 18 · 8) 밖의 숫자를 넘겨도 저장소에 저장되는 경우 0건이다', () => {
    function Probe(): React.JSX.Element {
      const {setBubble} = useTheme();
      return (
        <>
          {[-1, 0, 4, 10, 14, 20, 24, 28].map(n => (
            <Pressable key={n} testID={`set-radius-${n}`} onPress={() => setBubble({radius: n})}>
              <Text>{String(n)}</Text>
            </Pressable>
          ))}
        </>
      );
    }
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );
    for (const n of [-1, 0, 4, 10, 14, 20, 24, 28]) {
      expect(BUBBLE_CORNER_RADII).not.toContain(n);
      fireEvent.press(screen.getByTestId(`set-radius-${n}`));
      expect(saved()?.bubble?.radius).toBeUndefined();
    }
  });

  it('「처음 값으로」를 누르면 저장소에 말풍선 값이 0개가 되고 화면이 테마 기본으로 돌아온다', () => {
    const light = paletteFrom('dawnsky', 'light');
    render(
      <ThemeProvider>
        <ThemeControl />
        <MessageRow
          message={message({body: '초기화 확인'})}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={ACTIONS}
        />
      </ThemeProvider>,
    );

    const resetBtn = () => screen.getByTestId('appearance-bubble-reset');
    expect(resetBtn().props.accessibilityState?.disabled).toBe(true);

    fireEvent.press(screen.getByTestId('appearance-bubble-mine-agent'));
    fireEvent.press(screen.getByTestId('appearance-bubble-other-ok'));
    fireEvent.press(screen.getByTestId('appearance-bubble-corner-square'));
    expect(saved().bubble).toEqual({
      mine: {bg: light.agent.toUpperCase()},
      other: {bg: light.okSurface.toUpperCase()},
      radius: 8,
    });
    expect(resetBtn().props.accessibilityState?.disabled).toBe(false);

    fireEvent.press(resetBtn());
    expect(saved()).not.toHaveProperty('bubble');
    expect(resetBtn().props.accessibilityState?.disabled).toBe(true);

    const rowBubble = flat(screen.getByTestId('message-bubble').props.style);
    expect(rowBubble.backgroundColor).toBe(light.accent);
    expect(rowBubble.borderRadius).toBe(CONV.bubbleRadius);
  });
});

describe('C6 시안 계약 — 테마 토큰 칸 · 모드/테마 전환 시 토큰 유지 · 전 조합 대비', () => {
  it('밝게에서 내 ② · 남 ②를 고른 뒤 어둡게나 다른 테마로 바꿔도 지금 팔레트의 ② 색으로 그리고 ② 칸이 고른 상태(낭독 포함)로 남는다', () => {
    const light = paletteFrom('dawnsky', 'light');
    const dark = paletteFrom('dawnsky', 'dark');
    const graphiteDark = paletteFrom('graphite', 'dark');

    function ThemeSwitcher(): React.JSX.Element {
      const {setTheme} = useTheme();
      return (
        <Pressable testID="switch-theme-graphite" onPress={() => setTheme('graphite')}>
          <Text>흑연</Text>
        </Pressable>
      );
    }

    render(
      <ThemeProvider>
        <ThemeSwitcher />
        <ThemeControl />
        <MessageRow
          message={message({
            id: 'm-mine',
            authorMemberId: SELF,
            body: '내 말풍선 `npm test` [링크](https://example.com)',
          })}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={ACTIONS}
        />
        <MessageRow
          message={message({
            id: 'm-other',
            authorMemberId: OTHER,
            body: '남 말풍선 `npm test` [링크](https://example.com)',
          })}
          startsGroup
          directory={DIRECTORY}
          chips={[]}
          nowMs={BASE_MS}
          actions={ACTIONS}
        />
      </ThemeProvider>,
    );

    // 시안 도움말 문구 확인.
    expect(screen.getByTestId('appearance-bubble-mine-hint')).toHaveTextContent(
      '첫 칸은 「테마를 따라감」이에요. 글자색은 앱이 읽히는 쪽으로 골라요.',
    );
    expect(screen.getByTestId('appearance-bubble-other-hint')).toHaveTextContent(
      '옅은 색 다섯 가운데 골라요.',
    );

    // 라이트에서 내 ② · 남 ② 선택 → 저장 값은 라이트 hex, 고름 표시는 둘 다 ② 칸.
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-agent'));
    fireEvent.press(screen.getByTestId('appearance-bubble-other-agent'));
    expect(saved().bubble?.mine?.bg).toBe(light.agent.toUpperCase());
    expect(saved().bubble?.other?.bg).toBe(light.agentSurface.toUpperCase());
    expect(screen.getByTestId('appearance-bubble-mine-agent').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('appearance-bubble-mine-agent-ring')).toBeTruthy();
    expect(screen.getByTestId('appearance-bubble-mine-custom-swatch').props.accessibilityState?.selected).toBe(false);
    expect(screen.getByTestId('appearance-bubble-other-agent').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('appearance-bubble-other-agent-ring')).toBeTruthy();

    // 어둡게로 전환 → 저장 값은 그대로지만, 그려진 바탕은 어둡게의 ② 토큰 색이고 ② 칸이 고른 상태(낭독 포함)로 남는다.
    fireEvent.press(screen.getByTestId('theme-dark'));
    expect(saved().bubble?.mine?.bg).toBe(light.agent.toUpperCase());
    expect(saved().bubble?.other?.bg).toBe(light.agentSurface.toUpperCase());

    const assertFollowing = (expected: ReturnType<typeof paletteFrom>) => {
      const mineSwatch = screen.getByTestId('appearance-bubble-mine-agent');
      const otherSwatch = screen.getByTestId('appearance-bubble-other-agent');
      expect(mineSwatch.props.accessibilityRole).toBe('radio');
      expect(mineSwatch.props.accessibilityState?.selected).toBe(true);
      expect(mineSwatch.props.accessibilityLabel).toContain('에이전트');
      expect(screen.getByTestId('appearance-bubble-mine-agent-ring')).toBeTruthy();
      expect(screen.getByTestId('appearance-bubble-mine-custom-swatch').props.accessibilityState?.selected).toBe(false);
      expect(screen.queryByTestId('appearance-bubble-mine-custom-row-detail')).toBeNull();

      expect(otherSwatch.props.accessibilityRole).toBe('radio');
      expect(otherSwatch.props.accessibilityState?.selected).toBe(true);
      expect(otherSwatch.props.accessibilityLabel).toContain('에이전트');
      expect(screen.getByTestId('appearance-bubble-other-agent-ring')).toBeTruthy();

      const previewMine = flat(screen.getByTestId('appearance-bubble-preview-mine').props.style);
      const previewOther = flat(screen.getByTestId('appearance-bubble-preview-other').props.style);
      expect(String(previewMine.backgroundColor).toLowerCase()).toBe(expected.agent.toLowerCase());
      expect(String(previewOther.backgroundColor).toLowerCase()).toBe(expected.agentSurface.toLowerCase());

      const rowBubbles = screen.getAllByTestId('message-bubble');
      const mineRowBg = String(flat(rowBubbles[0].props.style).backgroundColor);
      const otherRowBg = String(flat(rowBubbles[1].props.style).backgroundColor);
      expect(mineRowBg.toLowerCase()).toBe(expected.agent.toLowerCase());
      expect(otherRowBg.toLowerCase()).toBe(expected.agentSurface.toLowerCase());

      // 내·남 말풍선 안 인라인 코드 칩도 글자 대비 4.5:1 이상.
      const codes = screen.getAllByTestId('message-inline-code');
      const mineTone = bubbleFor(expected, saved().bubble).mine;
      const otherTone = bubbleFor(expected, saved().bubble).other;
      const mineCodeBg = inlineCodeEffectiveBg(String(flat(codes[0].props.style).backgroundColor), mineRowBg);
      const otherCodeBg = inlineCodeEffectiveBg(String(flat(codes[1].props.style).backgroundColor), otherRowBg);
      expect(contrast(mineTone.fg, mineCodeBg)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN_CONTRAST);
      expect(contrast(otherTone.fg, otherCodeBg)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN_CONTRAST);
    };

    assertFollowing(dark);

    // 흑연 테마로 전환 → 흑연 어둡게의 ② 토큰 색으로 바뀌고 ② 칸이 고른 상태로 남는다.
    fireEvent.press(screen.getByTestId('switch-theme-graphite'));
    assertFollowing(graphiteDark);
  });

  it('강조색을 직접 고른 뒤 남 ⑤(강조색)를 선택하고 어둡게로 바꿔도 ⑤ 칸이 남고 어둡게 강조색 옅은 면으로 그린다', () => {
    const customHex = '#7A4FA0';
    const lightSignal = resolveSignal(customHex, 'dawnsky', 'light');
    const darkSignal = resolveSignal(customHex, 'dawnsky', 'dark');
    expect(lightSignal.ok).toBe(true);
    expect(darkSignal.ok).toBe(true);
    if (!lightSignal.ok || !darkSignal.ok) return;

    render(
      <ThemeProvider>
        <ThemeControl />
      </ThemeProvider>,
    );

    fireEvent.changeText(screen.getByTestId('appearance-signal-input'), customHex);
    fireEvent.press(screen.getByTestId('appearance-signal-apply'));
    fireEvent.press(screen.getByTestId('appearance-bubble-other-signal'));
    expect(saved().bubble?.other?.bg).toBe(lightSignal.values['signal-soft'].toUpperCase());
    expect(screen.getByTestId('appearance-bubble-other-signal').props.accessibilityState?.selected).toBe(true);

    fireEvent.press(screen.getByTestId('theme-dark'));
    expect(screen.getByTestId('appearance-bubble-other-signal').props.accessibilityState?.selected).toBe(true);
    expect(screen.getByTestId('appearance-bubble-other-signal-ring')).toBeTruthy();
    const previewOther = flat(screen.getByTestId('appearance-bubble-preview-other').props.style);
    expect(String(previewOther.backgroundColor).toLowerCase()).toBe(
      darkSignal.values['signal-soft'].toLowerCase(),
    );
  });

  it('전 조합(세 테마 × 두 모드 × 내·남 토큰 칸)에서 본문 · 링크 · 멘션 · 인라인 코드 · 인용 줄 대비가 기준을 모두 지킨다', () => {
    const failures: string[] = [];
    let checked = 0;

    for (const [theme, mode] of DS2_COMBOS) {
      const palette = paletteFrom(theme, mode);
      const otherMode = mode === 'light' ? 'dark' : 'light';
      const oppositePalette = paletteFrom(theme, otherMode);

      const mineCases: [string, string | undefined, string][] = [
        ['default', undefined, palette.accent],
        ['agent', oppositePalette.agent, palette.agent],
        ['ok', oppositePalette.ok, palette.ok],
        ['warn', oppositePalette.warn, palette.warn],
        ['danger', oppositePalette.danger, palette.danger],
      ];

      const otherCases: [string, string | undefined, string][] = [
        ['default', undefined, otherBubbleFill(palette)],
        ['agent', oppositePalette.agentSurface, palette.agentSurface],
        ['ok', oppositePalette.okSurface, palette.okSurface],
        ['warn', oppositePalette.warnSurface, palette.warnSurface],
        ['signal', oppositePalette.accentSurface, palette.accentSurface],
      ];

      // 멘션 칩 자체 대비(일반 멘션 · 내 멘션).
      if (contrast(palette.accentText, palette.accentSurface) < BUBBLE_TEXT_MIN_CONTRAST) {
        failures.push(`${theme}/${mode} mention`);
      }
      if (contrast(palette.onAccent, palette.accent) < BUBBLE_TEXT_MIN_CONTRAST) {
        failures.push(`${theme}/${mode} self-mention`);
      }

      for (const [slot, savedHex, expectedBg] of mineCases) {
        checked += 1;
        const resolved = resolveBubbleTokens(palette, savedHex ? {mine: {bg: savedHex}} : undefined);
        const tone = resolved.tokens.mine;
        if (tone.bg.toLowerCase() !== expectedBg.toLowerCase()) {
          failures.push(`${theme}/${mode}/mine:${slot} bg=${tone.bg}!=${expectedBg}`);
        }
        if (contrast(tone.fg, tone.bg) < BUBBLE_TEXT_MIN_CONTRAST) {
          failures.push(`${theme}/${mode}/mine:${slot} body`);
        }
        // 내 말풍선 링크는 ink.fg를 쓴다.
        if (contrast(tone.fg, tone.bg) < BUBBLE_LINK_MIN_CONTRAST) {
          failures.push(`${theme}/${mode}/mine:${slot} link`);
        }
        // 인라인 코드(알파 합성을 반영한 실제 바탕 위 대비).
        const chipBg = inlineCodeFor(palette, tone, true);
        const effBg = inlineCodeEffectiveBg(chipBg, tone.bg);
        if (contrast(tone.fg, effBg) < BUBBLE_TEXT_MIN_CONTRAST) {
          failures.push(`${theme}/${mode}/mine:${slot} inlineCode=${contrast(tone.fg, effBg).toFixed(2)}`);
        }
        // 인용 머리.
        const qh = quoteHeadFor(palette, tone, true);
        if (
          contrast(qh.label, qh.fill) < BUBBLE_TEXT_MIN_CONTRAST ||
          contrast(qh.excerpt, qh.fill) < BUBBLE_TEXT_MIN_CONTRAST
        ) {
          failures.push(`${theme}/${mode}/mine:${slot} quote`);
        }
      }

      for (const [slot, savedHex, expectedBg] of otherCases) {
        checked += 1;
        const resolved = resolveBubbleTokens(palette, savedHex ? {other: {bg: savedHex}} : undefined);
        const tone = resolved.tokens.other;
        if (tone.bg.toLowerCase() !== expectedBg.toLowerCase()) {
          failures.push(`${theme}/${mode}/other:${slot} bg=${tone.bg}!=${expectedBg}`);
        }
        if (contrast(tone.fg, tone.bg) < BUBBLE_TEXT_MIN_CONTRAST) {
          failures.push(`${theme}/${mode}/other:${slot} body`);
        }
        // 남 말풍선 링크는 accentText가 3:1 미만이면 ink.fg로 물러난다.
        const linkFg =
          contrast(palette.accentText, tone.bg) < BUBBLE_LINK_MIN_CONTRAST ? tone.fg : palette.accentText;
        if (contrast(linkFg, tone.bg) < BUBBLE_LINK_MIN_CONTRAST) {
          failures.push(`${theme}/${mode}/other:${slot} link`);
        }
        // 인라인 코드.
        const chipBg = inlineCodeFor(palette, tone, false);
        const effBg = inlineCodeEffectiveBg(chipBg, tone.bg);
        if (contrast(tone.fg, effBg) < BUBBLE_TEXT_MIN_CONTRAST) {
          failures.push(`${theme}/${mode}/other:${slot} inlineCode=${contrast(tone.fg, effBg).toFixed(2)}`);
        }
        // 인용 머리.
        const qh = quoteHeadFor(palette, tone, false);
        if (
          contrast(qh.label, qh.fill) < BUBBLE_TEXT_MIN_CONTRAST ||
          contrast(qh.excerpt, qh.fill) < BUBBLE_TEXT_MIN_CONTRAST
        ) {
          failures.push(`${theme}/${mode}/other:${slot} quote`);
        }
      }
    }

    // 토큰 밖 임의 밝은 색이 어두운 남 말풍선에 들어와도 인라인 코드 대비는 4.5:1 이상을 지킨다.
    const graphiteDark = paletteFrom('graphite', 'dark');
    const arbitrary = resolveBubbleTokens(graphiteDark, {other: {bg: '#E8F0FE'}}).tokens.other;
    const arbitraryCode = inlineCodeEffectiveBg(
      inlineCodeFor(graphiteDark, arbitrary, false),
      arbitrary.bg,
    );
    expect(contrast(arbitrary.fg, arbitraryCode)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN_CONTRAST);

    // 경계 대비(4.5:1 부근) 어두운 말풍선에서도 칩 색이 말풍선과 같은 색으로 묻히지 않고 4.5:1을 지킨다.
    const tightTone = {bg: '#121212', fg: '#787878'};
    const tightChip = inlineCodeFor(graphiteDark, tightTone, true);
    const tightEff = inlineCodeEffectiveBg(tightChip, tightTone.bg);
    expect(tightEff.toLowerCase()).not.toBe(tightTone.bg.toLowerCase());
    expect(contrast(tightTone.fg, tightEff)).toBeGreaterThanOrEqual(BUBBLE_TEXT_MIN_CONTRAST);

    expect(checked).toBe(60);
    expect(failures).toEqual([]);
  });
});

describe('A5 · A6 · A7 — 미선택 차이 0 · 반응 칩/멘션 불변 · 새 저장 칸 0 · 서버 요청 0', () => {
  it('고르지 않은 사람의 대화 화면은 기존 기본 말풍선 토큰과 픽셀·색 차이 0이다', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const palette = paletteFrom('dawnsky', scheme);
      const {unmount} = render(
        <FixedScheme scheme={scheme}>
          <MessageRow
            message={message({id: 'm-mine', authorMemberId: SELF, body: '내 글'})}
            startsGroup
            directory={DIRECTORY}
            chips={[]}
            nowMs={BASE_MS}
            actions={ACTIONS}
          />
          <MessageRow
            message={message({id: 'm-other', authorMemberId: OTHER, body: '남 글'})}
            startsGroup
            directory={DIRECTORY}
            chips={[]}
            nowMs={BASE_MS}
            actions={ACTIONS}
          />
        </FixedScheme>,
      );

      const bubbles = screen.getAllByTestId('message-bubble');
      const mineStyle = flat(bubbles[0].props.style);
      const otherStyle = flat(bubbles[1].props.style);
      expect(mineStyle).toMatchObject({
        backgroundColor: palette.accent,
        borderRadius: CONV.bubbleRadius,
        paddingHorizontal: CONV.bubblePadX,
        paddingVertical: CONV.bubblePadY,
      });
      expect(otherStyle).toMatchObject({
        backgroundColor: otherBubbleFill(palette),
        borderRadius: CONV.bubbleRadius,
        paddingHorizontal: CONV.bubblePadX,
        paddingVertical: CONV.bubblePadY,
      });
      expect(flat(screen.getByText('내 글').props.style).color).toBe(palette.onAccent);
      expect(flat(screen.getByText('남 글').props.style).color).toBe(palette.text);
      expect(bubbleFor(palette)).toEqual(bubbleFor(palette, undefined));
      unmount();
    }
  });

  it('내 반응 칩 · 멘션은 말풍선 색을 바꿔도 색 값이 그대로다 (말풍선 색을 따라가지 않는다)', () => {
    const light = paletteFrom('dawnsky', 'light');
    const chips = [{emoji: '👍', count: 2, mine: true}];
    const readColors = () => {
      const bubbleBg = flat(screen.getByTestId('message-bubble').props.style).backgroundColor;
      const chipStyle = flat(screen.getByTestId('reaction-chip-👍').props.style);
      const chipCountStyle = flat(within(screen.getByTestId('reaction-chip-👍')).getByText('2').props.style);
      const mentionStyle = flat(screen.getByTestId('message-mention').props.style);
      const selfMentionStyle = flat(screen.getByTestId('message-self-mention').props.style);
      const linkStyle = flat(screen.getByTestId('message-link').props.style);
      return {
        bubbleBg,
        chipBg: chipStyle.backgroundColor,
        chipBorder: chipStyle.borderColor,
        chipCountColor: chipCountStyle.color,
        mentionBg: mentionStyle.backgroundColor,
        mentionColor: mentionStyle.color,
        selfMentionBg: selfMentionStyle.backgroundColor,
        selfMentionColor: selfMentionStyle.color,
        linkColor: linkStyle.color,
      };
    };

    const {rerender} = render(
      <FixedScheme scheme="light">
        <MessageRow
          message={message()}
          startsGroup
          directory={DIRECTORY}
          chips={chips}
          nowMs={BASE_MS}
          actions={ACTIONS}
        />
      </FixedScheme>,
    );
    const before = readColors();

    rerender(
      <FixedScheme
        scheme="light"
        bubble={{
          mine: {bg: light.agent},
          other: {bg: light.okSurface},
          radius: 8,
        }}>
        <MessageRow
          message={message()}
          startsGroup
          directory={DIRECTORY}
          chips={chips}
          nowMs={BASE_MS}
          actions={ACTIONS}
        />
      </FixedScheme>,
    );
    const after = readColors();

    // 말풍선 색은 실제로 바뀌었다(헛도는 단정 방지).
    expect(after.bubbleBg).not.toBe(before.bubbleBg);
    expect(String(after.bubbleBg).toLowerCase()).toBe(light.agent.toLowerCase());
    // 내 반응 칩 · 멘션(남/내)의 색 값은 말풍선 색을 따라가지 않는다.
    expect(after.chipBg).toBe(before.chipBg);
    expect(after.chipBorder).toBe(before.chipBorder);
    expect(after.chipCountColor).toBe(before.chipCountColor);
    expect(after.mentionBg).toBe(before.mentionBg);
    expect(after.mentionColor).toBe(before.mentionColor);
    expect(after.selfMentionBg).toBe(before.selfMentionBg);
    expect(after.selfMentionColor).toBe(before.selfMentionColor);
    // 말풍선 안 링크 대비 ≥ 3:1 (실제 4.5:1 이상).
    expect(contrast(String(after.linkColor), String(after.bubbleBg))).toBeGreaterThanOrEqual(
      BUBBLE_LINK_MIN_CONTRAST,
    );
  });

  it('새 저장 칸 0개 · 서버 요청 0건 · 배치 선택지 0개 · 내 6칸/남 5칸 · 28+hitSlop=44pt · 어절 줄바꿈', () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('server request forbidden for local bubble setting');
    });

    render(
      <ThemeProvider>
        <ThemeControl />
      </ThemeProvider>,
    );

    // 시안 8 C6: 내 말풍선 6칸(테마·에이전트·정상·주의·위험·직접) · 남 말풍선 5칸(테마·에이전트·정상·주의·강조색).
    const mineGroup = screen.getByTestId('appearance-bubble-mine-group');
    const otherGroup = screen.getByTestId('appearance-bubble-other-group');
    expect(flat(mineGroup.props.style).gap).toBe(space.md);
    expect(flat(otherGroup.props.style).gap).toBe(space.md);
    expect(within(mineGroup).getAllByRole('radio')).toHaveLength(6);
    expect(within(otherGroup).getAllByRole('radio')).toHaveLength(5);

    for (const id of ['default', ...BUBBLE_MINE_TOKEN_IDS, 'custom-swatch']) {
      const node = screen.getByTestId(`appearance-bubble-mine-${id}`);
      const style = flat(node.props.style);
      const slop = typeof node.props.hitSlop === 'number' ? node.props.hitSlop : 0;
      expect(style.width).toBe(28);
      expect(style.height).toBe(28);
      expect(Number(style.width) + 2 * slop).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(Number(style.height) + 2 * slop).toBeGreaterThanOrEqual(TOUCH_TARGET);
    }
    for (const id of ['default', ...BUBBLE_OTHER_TOKEN_IDS]) {
      const node = screen.getByTestId(`appearance-bubble-other-${id}`);
      const style = flat(node.props.style);
      const slop = typeof node.props.hitSlop === 'number' ? node.props.hitSlop : 0;
      expect(style.width).toBe(28);
      expect(style.height).toBe(28);
      expect(Number(style.width) + 2 * slop).toBeGreaterThanOrEqual(TOUCH_TARGET);
      expect(Number(style.height) + 2 * slop).toBeGreaterThanOrEqual(TOUCH_TARGET);
    }
    for (const id of ['round', 'regular', 'square']) {
      const style = flat(screen.getByTestId(`appearance-bubble-corner-${id}`).props.style);
      expect(style.minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
    }

    // 배치 선택지는 열지 않는다.
    expect(screen.queryByText(/줄로 보기|줄 보기|말풍선 배치/)).toBeNull();

    // 조작 전체 동안 서버 요청 0건, 새 저장 키 0개.
    fireEvent.press(screen.getByTestId('appearance-bubble-mine-ok'));
    fireEvent.press(screen.getByTestId('appearance-bubble-other-warn'));
    fireEvent.press(screen.getByTestId('appearance-bubble-corner-round'));
    expect([...store.map.keys()]).toEqual([NON_SECRET_KEYS.appearance]);
    expect(Object.keys(saved()).sort()).toEqual([
      'bubble',
      'density',
      'marks',
      'scheme',
      'signal',
      'theme',
      'v',
    ]);
    fireEvent.press(screen.getByTestId('appearance-bubble-reset'));
    expect([...store.map.keys()]).toEqual([NON_SECRET_KEYS.appearance]);
    expect(saved()).not.toHaveProperty('bubble');
    expect(fetchSpy).not.toHaveBeenCalled();

    // 말풍선 묶음의 모든 한글 텍스트가 hangul-word 어절 줄바꿈이다.
    const swept = sweepHangulWord(screen.getByTestId('appearance-bubble-section'));
    expect(swept.checked).toBeGreaterThan(8);
    expect(swept.missing).toEqual([]);
  });

  it('미리보기 바닥은 실제 대화 바닥(conversationFloor)과 같다', () => {
    const light = paletteFrom('dawnsky', 'light');
    render(
      <FixedScheme scheme="light">
        <ThemeControl />
      </FixedScheme>,
    );
    expect(flat(screen.getByTestId('appearance-bubble-preview').props.style).backgroundColor).toBe(
      conversationFloor(light),
    );
  });
});
