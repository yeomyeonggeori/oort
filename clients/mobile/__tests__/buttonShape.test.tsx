import {
  BUTTON_SHAPE_RADIUS,
  BUTTON_SHAPES,
  DEFAULT_BUTTON_SHAPE,
  buttonShapeRadius,
  type ButtonShape,
} from '@momo/core/design/buttonShape';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {Dimensions, View} from 'react-native';

import {
  DangerButton,
  OutlineButton,
  PrimaryButton,
  QuietButton,
  type ButtonSize,
} from '../src/design/atoms';
import {ButtonShapeControl} from '../src/design/ButtonShapeControl';
import {HeaderActionGroup} from '../src/design/HeaderActionGroup';
import {ThemeControl} from '../src/design/ThemeControl';
import {BrandAppearance, FixedScheme, ThemeProvider} from '../src/design/theme';
import {BUTTON, radius, TOUCH_TARGET} from '../src/design/tokens';
import {Composer} from '../src/features/conversation/Composer';
import {CONV} from '../src/features/conversation/convDesign';
import {NON_SECRET_KEYS, __setNonSecretStore} from '../src/storage/kv';
import {sweepHangulWord} from './fixtures/hangulWord';
import {flat} from './testkit';

// =============================================================================
// #7703 — 폰 단추 모양 (ADR-0186 증보 v10 C10-16 · 시안 8 C15).
//
// 공용 단추 넷(Primary/Outline/Quiet/Danger × regular/small), 보내기 단추,
// 테마 화면 「단추 모양」 묶음, 기기 저장소 분리, 영향 밖 부품 불변을 검증한다.
// =============================================================================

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

beforeEach(() => {
  store = memoryStore();
  __setNonSecretStore(store);
});

afterEach(() => {
  cleanup();
  __setNonSecretStore(null);
});

function FourButtons({size}: {size: ButtonSize}) {
  return (
    <View>
      <PrimaryButton label="확인" size={size} onPress={() => {}} testID={`btn-primary-${size}`} />
      <OutlineButton label="취소" size={size} onPress={() => {}} testID={`btn-outline-${size}`} />
      <QuietButton label="닫기" size={size} onPress={() => {}} testID={`btn-quiet-${size}`} />
      <DangerButton label="지우기" size={size} onPress={() => {}} testID={`btn-danger-${size}`} />
    </View>
  );
}

describe('폰 공용 단추 넷 × 크기 × 세 모양 (#7703)', () => {
  const kinds = ['primary', 'outline', 'quiet', 'danger'] as const;
  const sizes: readonly ButtonSize[] = ['regular', 'small'];

  it('값을 고르지 않은 폰(기본 알약)에서 공용 단추 넷은 이전과 같은 radius.pill 이다', () => {
    render(
      <ThemeProvider>
        <FourButtons size="regular" />
        <FourButtons size="small" />
      </ThemeProvider>,
    );
    for (const size of sizes) {
      for (const kind of kinds) {
        const node = screen.getByTestId(`btn-${kind}-${size}`);
        expect(flat(node.props.style).borderRadius).toBe(radius.pill);
      }
    }
  });

  it('세 모양에서 공용 단추 넷 × 두 크기의 반경이 코어 표를 따르고, 높이·여백·누르는 자리(44+)·글자 스타일은 차이 0 이다', () => {
    const baseline = new Map<
      string,
      {
        minHeight: number | undefined;
        paddingHorizontal: number | undefined;
        paddingVertical: number | undefined;
        hitSlop: unknown;
        labelStyle: Record<string, unknown>;
      }
    >();

    for (const shape of BUTTON_SHAPES) {
      const {unmount} = render(
        <FixedScheme scheme="light" buttonShape={shape}>
          <FourButtons size="regular" />
          <FourButtons size="small" />
        </FixedScheme>,
      );

      for (const size of sizes) {
        const expectedRadius = buttonShapeRadius(shape, size, radius.pill);
        for (const kind of kinds) {
          const id = `btn-${kind}-${size}`;
          const node = screen.getByTestId(id);
          const style = flat(node.props.style);
          expect(style.borderRadius).toBe(expectedRadius);

          // 누르는 자리 44 이상 확인
          const minHeight = Number(style.minHeight ?? 0);
          const slop = node.props.hitSlop as {top?: number; bottom?: number} | undefined;
          const touchHeight = minHeight + (slop?.top ?? 0) + (slop?.bottom ?? 0);
          expect(touchHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
          expect(minHeight).toBe(size === 'small' ? BUTTON.smallHeight : BUTTON.height);

          const textNode = within(node).getByText(/.+/);
          const labelFlat = flat(textNode.props.style);
          const snap = {
            minHeight: style.minHeight as number | undefined,
            paddingHorizontal: style.paddingHorizontal as number | undefined,
            paddingVertical: style.paddingVertical as number | undefined,
            hitSlop: node.props.hitSlop,
            labelStyle: {
              fontSize: labelFlat.fontSize,
              lineHeight: labelFlat.lineHeight,
              fontWeight: labelFlat.fontWeight,
            },
          };

          if (shape === 'pill') {
            baseline.set(id, snap);
          } else {
            expect(snap).toEqual(baseline.get(id));
          }
        }
      }
      unmount();
    }
  });

  it('온보딩(BrandAppearance) 안에서는 저장된 단추 모양과 무관하게 알약이다', () => {
    store.set(NON_SECRET_KEYS.buttonShape, 'square');
    render(
      <ThemeProvider>
        <BrandAppearance>
          <PrimaryButton label="시작하기" onPress={() => {}} testID="onboarding-btn" />
        </BrandAppearance>
      </ThemeProvider>,
    );
    expect(flat(screen.getByTestId('onboarding-btn').props.style).borderRadius).toBe(radius.pill);
  });
});

describe('보내기 단추와 영향 밖 부품 (#7703)', () => {
  it('보내기 단추는 세 모양에서 코어 표(알약 18 · 둥근 네모 10 · 각진 4)를 읽고 크기·위치는 같다', () => {
    const expectedByShape: Record<ButtonShape, number> = {
      pill: CONV.composerCircle / 2,
      rounded: BUTTON_SHAPE_RADIUS.rounded.regular,
      square: BUTTON_SHAPE_RADIUS.square.regular,
    };

    for (const shape of BUTTON_SHAPES) {
      const {unmount} = render(
        <FixedScheme scheme="light" buttonShape={shape}>
          <Composer
            recipient="place"
            channelLabel="일반"
            directory={makeDirectory([])}
            attachmentTarget={{workspaceId: 'ws', channelId: 'ch'}}
            onSend={() => {}}
          />
        </FixedScheme>,
      );
      const send = screen.getByTestId('composer-send');
      const style = flat(send.props.style);
      expect(style.borderRadius).toBe(expectedByShape[shape]);
      expect(style.width).toBe(CONV.composerCircle);
      expect(style.height).toBe(CONV.composerCircle);
      unmount();
    }
  });

  it('머리의 둥근 유리 단추(HeaderActionGroup)는 세 모양에서 반경이 변하지 않는다', () => {
    const radii: number[] = [];
    for (const shape of BUTTON_SHAPES) {
      const {unmount} = render(
        <FixedScheme scheme="light" buttonShape={shape}>
          <HeaderActionGroup
            actions={[
              {
                key: 'more',
                icon: 'kebab',
                label: '더 보기',
                onPress: () => {},
                testID: 'header-glass-btn',
              },
            ]}
          />
        </FixedScheme>,
      );
      const btn = screen.getByTestId('header-glass-btn');
      const r = flat(btn.props.style).borderRadius as number;
      radii.push(r);
      unmount();
    }
    expect(radii[0]).toBe(radii[1]);
    expect(radii[1]).toBe(radii[2]);
  });
});

describe('테마 화면 「단추 모양」 묶음과 기기 저장소 (#7703)', () => {
  it('ThemeControl 안에 「단추 모양」 묶음이 서고, 라디오 묶음·견본·안쪽 고리·처음 값으로·설명이 계약대로 동작한다', () => {
    const dimsSpy = jest
      .spyOn(Dimensions, 'get')
      .mockReturnValue({width: 393, height: 852, scale: 3, fontScale: 1});
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      render(
        <ThemeProvider>
          <ThemeControl />
        </ThemeProvider>,
      );

      expect(screen.getByTestId('appearance-button-shape-section')).toBeTruthy();
      const group = screen.getByTestId('appearance-button-shape-group');
      expect(group.props.accessibilityRole).toBe('radiogroup');
      expect(flat(group.props.style).flexDirection).toBe('row');

      const radios = within(group).getAllByRole('radio');
      expect(radios).toHaveLength(3);
      // 처음엔 알약만 선택됨(고른 것 1)
      expect(radios.filter(r => r.props.accessibilityState?.selected)).toHaveLength(1);
      expect(screen.getByTestId('appearance-button-shape-pill').props.accessibilityState).toEqual({
        selected: true,
      });

      // 세 칸이 같은 폭(flex: 1)이고 견본 반경이 코어 표를 읽는다
      for (const shape of BUTTON_SHAPES) {
        const opt = screen.getByTestId(`appearance-button-shape-${shape}`);
        expect(flat(opt.props.style).flex).toBe(1);
        const expectedSampleRadius = buttonShapeRadius(shape, 'small', radius.pill);
        expect(
          flat(
            screen.getByTestId(`appearance-button-shape-sample-primary-${shape}`, {
              includeHiddenElements: true,
            }).props.style,
          ).borderRadius,
        ).toBe(expectedSampleRadius);
        expect(
          flat(
            screen.getByTestId(`appearance-button-shape-sample-send-${shape}`, {
              includeHiddenElements: true,
            }).props.style,
          ).borderRadius,
        ).toBe(expectedSampleRadius);
      }

      // 설명 한 줄
      const note = screen.getByTestId('appearance-button-shape-note');
      expect(String(note.props.children)).toContain('유리 단추');
      expect(String(note.props.children)).toContain('말풍선');

      // 기본(알약)일 때는 「처음 값으로」가 비활성
      const resetRow = screen.getByTestId('appearance-button-shape-reset');
      expect(resetRow.props.accessibilityState?.disabled).toBe(true);

      // 「둥근 네모」 선택 → 저장소 새 키에만 기록, 라디오 선택 이동, 「처음 값으로」 활성
      fireEvent.press(screen.getByTestId('appearance-button-shape-rounded'));
      expect(store.map.get(NON_SECRET_KEYS.buttonShape)).toBe('rounded');
      expect(store.map.get(NON_SECRET_KEYS.appearance)).toBeUndefined();
      expect(screen.getByTestId('appearance-button-shape-rounded').props.accessibilityState).toEqual({
        selected: true,
      });
      expect(screen.getByTestId('appearance-button-shape-pill').props.accessibilityState).toEqual({
        selected: false,
      });
      expect(screen.getByTestId('appearance-button-shape-reset').props.accessibilityState?.disabled).toBeFalsy();

      // 테마 스킴을 바꿔도 단추 모양은 그대로 남고 외양 레코드에는 들어가지 않는다
      fireEvent.press(screen.getByTestId('theme-dark'));
      expect(store.map.get(NON_SECRET_KEYS.buttonShape)).toBe('rounded');
      const appearanceRaw = store.map.get(NON_SECRET_KEYS.appearance) ?? '';
      expect(appearanceRaw).not.toMatch(/buttonShape|rounded/i);

      // 「처음 값으로」 → 저장된 값 0, 알약으로 복귀
      fireEvent.press(screen.getByTestId('appearance-button-shape-reset'));
      expect(store.map.has(NON_SECRET_KEYS.buttonShape)).toBe(false);
      expect(screen.getByTestId('appearance-button-shape-pill').props.accessibilityState).toEqual({
        selected: true,
      });
      expect(screen.getByTestId('appearance-button-shape-reset').props.accessibilityState?.disabled).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      dimsSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('저장소에 셋 밖의 값이 있으면 알약으로 읽는다', () => {
    store.set(NON_SECRET_KEYS.buttonShape, 'hexagon');
    render(
      <ThemeProvider>
        <ButtonShapeControl />
        <PrimaryButton label="확인" onPress={() => {}} testID="fallback-btn" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('appearance-button-shape-pill').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(flat(screen.getByTestId('fallback-btn').props.style).borderRadius).toBe(radius.pill);
    expect(DEFAULT_BUTTON_SHAPE).toBe('pill');
  });

  it('ButtonShapeControl 의 한글 문장은 모두 어절 줄바꿈(Sentence)을 쓴다', () => {
    render(
      <ThemeProvider>
        <ButtonShapeControl />
      </ThemeProvider>,
    );
    const swept = sweepHangulWord(screen.getByTestId('appearance-button-shape-section'));
    expect(swept.checked).toBeGreaterThan(3);
    expect(swept.missing).toEqual([]);
  });
});
