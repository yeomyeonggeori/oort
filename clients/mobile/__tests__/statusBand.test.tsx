import {blend} from '@momo/core/design/scrim';
import {contrast} from '@momo/core/design/color';
import {render, screen} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {darkPalette, lightPalette, type Palette} from '../src/design/tokens';
import {conversationFloor} from '../src/features/conversation/bubble';
import {CONV} from '../src/features/conversation/convDesign';
import {statusBand} from '../src/features/conversation/ConversationHeader';
import {RailFade} from '../src/features/conversation/RailFade';
import {UNDER_DOCK} from '../src/features/conversation/Timeline';

// 떠 있는 것 뒤로 지나가는 글을 지우는 두 띠 (#8126): 시계와 단추 뒤, 입력창 위 줄 뒤. 화면에서 잰 값은 PR 본문에 있다.

const TOP = 62;
const HIGH = 874;
const stopsOf = (image: unknown) =>
  [...String(image).matchAll(/(#[\da-f]{6})([\da-f]{2})? (\d+(?:\.\d+)?)px/gi)].map(([, color, alpha, at]) => ({color: color.toLowerCase(), alpha: alpha === undefined ? 1 : parseInt(alpha, 16) / 255, at: Number(at)}));

describe.each([['밝게', lightPalette], ['어둡게', darkPalette]] as ReadonlyArray<readonly [string, Palette]>)('시계와 단추 뒤의 띠 — %s', (_name, color) => {
  const band = statusBand(color, TOP, HIGH);
  const stops = stopsOf(band.experimental_backgroundImage);

  it('단추의 아래 끝까지 불투명하고, 떠 있는 알약이 시작하는 자리에서 0이다', () => {
    const buttonsEnd = TOP + (CONV.headHeight + CONV.circle) / 2;
    const pillsStart = TOP + CONV.headHeight + CONV.dayFloatTop;
    expect(stops.filter(stop => stop.alpha === 1).at(-1)?.at).toBe(buttonsEnd);
    expect(stops.at(-1)).toMatchObject({alpha: 0, at: pillsStart});
    expect(band.height).toBe(pillsStart);
    // 유리 알약이 바로 밑의 빛을 머금으므로 앞쪽 7할은 거의 다 덮은 채로 둔다: 여기가 옅어지면 어두운 화면의 작은 글이 4.5 아래로 내려간다.
    const dense = stops.find(stop => stop.at > buttonsEnd)!;
    expect(dense.alpha).toBeGreaterThanOrEqual(0.94);
    expect((dense.at - buttonsEnd) / (pillsStart - buttonsEnd)).toBeCloseTo(0.7, 5);
  });

  it('높이마다 그 자리의 바탕색이라 빈 대화에서는 띠가 보이지 않는다', () => {
    for (const {color: painted, at} of stops) {
      const ground = blend(conversationFloor(color), color.canvasTop, at / (HIGH * 0.25));
      expect(contrast(painted, ground)).toBeLessThan(1.01);
    }
  });
});

it('사진 바탕에는 판을 세우지 않는다', () => {
  const band = statusBand({...lightPalette, backdrop: 'image'}, TOP, HIGH);
  expect(band).toEqual({height: TOP + CONV.headHeight, experimental_backgroundImage: `linear-gradient(180deg, ${lightPalette.canvasTop}, transparent)`});
});

it('입력창 위 줄의 띠: 목록 꼬리 안에서만 옅어지고, 도크 밑으로 지나가는 목록 전부를 덮는다', () => {
  render(<RailFade floor={lightPalette.surface} reach={CONV.conversationTail} />);
  const fade = screen.getByTestId('rail-fade');
  const {height, bottom, experimental_backgroundImage: image} = StyleSheet.flatten(fade.props.style) as Record<string, number | string>;
  expect(fade.props.pointerEvents).toBe('none');
  // 위 끝 = 목록 끝에서 꼬리만큼: 맨 아래에 앉은 마지막 글에 닿지 않는다.
  expect(Number(height) + Number(bottom)).toBe(CONV.conversationTail);
  expect(bottom).toBe(-UNDER_DOCK);
  expect(stopsOf(image)).toEqual([
    {color: lightPalette.surface.toLowerCase(), alpha: 0, at: 0},
    {color: lightPalette.surface.toLowerCase(), alpha: 1, at: CONV.conversationTail},
  ]);
});
