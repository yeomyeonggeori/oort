import React from 'react';
import {Text, View} from 'react-native';
import {render, screen} from '@testing-library/react-native';
import {bubbleFlowAt, bubbleFlowFor} from '@momo/core/design/bubble';
import {contrast} from '@momo/core/design/color';
import {darkPalette, lightPalette} from '../src/design/tokens';
import {bubbleFor, inlineCodeFor, quoteHeadOnFlow, weakestFlowFill} from '../src/features/conversation/bubble';
import {BubbleFlowCell, BubbleFlowFill, FrozenBubbleFlow, useInBubbleFlow} from '../src/features/conversation/bubbleFlow';

// 내 말풍선의 색 흐름(#8126). 색 규칙의 대비는 코어 시험이 테마 × 모드 × 강조색으로 잰다. 여기는 누구에게 흐르는가와 그 위의 덧칠이다.

const palettes = {light: lightPalette, dark: darkPalette};

describe('누구의 말풍선이 흐르는가', () => {
  it.each(Object.entries(palettes))('%s — 테마를 따르는 사람은 흐르고 맨 아래는 신호색 그대로다', (_mode, palette) => {
    const flow = bubbleFor(palette).mineFlow;
    expect(flow?.[2].toUpperCase()).toBe(palette.accent.toUpperCase());
    expect(new Set(flow).size).toBe(3);
  });

  it.each(Object.entries(palettes))('%s — 말풍선 색을 직접 고른 사람은 고른 한 색이다', (_mode, palette) => {
    const mine = bubbleFor(palette, {mine: {bg: '#1D5FB8'}});
    expect(mine.mineFlow).toBeNull();
    expect(bubbleFor(palette, {mine: {bg: '#000000', fg: '#ffffff'}}).mineFlow).toBeNull();
  });

  it('상대 말풍선만 고른 사람의 내 말풍선은 흐른다', () => {
    expect(bubbleFor(lightPalette, {other: {bg: '#E3ECF6'}}).mineFlow).not.toBeNull();
  });
});

describe('흐름 위의 덧칠은 어느 높이에서나 읽힌다', () => {
  const over = (hex8: string, bg: string) => {
    const alpha = hex8.length === 9 ? parseInt(hex8.slice(7), 16) / 255 : 1;
    const part = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
    return '#' + [0, 1, 2].map(i => Math.round(part(hex8, i) * alpha + part(bg, i) * (1 - alpha)).toString(16).padStart(2, '0')).join('');
  };
  it.each(Object.entries(palettes))('%s — 인용 머리의 띠와 인라인 코드', (_mode, palette) => {
    const tone = bubbleFor(palette).mine;
    const flow = bubbleFlowFor(tone.bg, tone.fg)!;
    const head = quoteHeadOnFlow(flow, tone);
    const code = inlineCodeFor(palette, {fg: tone.fg, bg: weakestFlowFill(flow, tone.fg)}, true);
    for (let i = 0; i <= 40; i += 1) {
      const bg = bubbleFlowAt(flow, i / 40);
      if (head.fill !== 'transparent') expect(contrast(tone.fg, over(head.fill, bg))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tone.fg, over(code, bg))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('흐름은 목록 안에서만', () => {
  const Probe = () => <Text testID="in">{String(useInBubbleFlow())}</Text>;
  const stops = bubbleFor(lightPalette).mineFlow!;

  it('목록 밖(하네스 · 다른 표면)의 말풍선은 겹을 그리지 않는다', () => {
    render(<View><Probe /><BubbleFlowFill stops={stops} shape={[]} /></View>);
    expect(screen.getByTestId('in')).toHaveTextContent('false');
    expect(screen.queryByTestId('bubble-flow')).toBeNull();
  });

  it('칸만 있고 목록의 흐름이 없으면 한 색이다', () => {
    render(<BubbleFlowCell><Probe /></BubbleFlowCell>);
    expect(screen.getByTestId('in')).toHaveTextContent('false');
  });

  it('꾹 누른 글의 사본은 흐름 안이고 손과 낭독을 받지 않는다', () => {
    render(<FrozenBubbleFlow top={120}><Probe /><BubbleFlowFill stops={stops} shape={[]} /></FrozenBubbleFlow>);
    expect(screen.getByTestId('in')).toHaveTextContent('true');
    expect(screen.getByTestId('bubble-flow').props.pointerEvents).toBe('none');
  });
});
