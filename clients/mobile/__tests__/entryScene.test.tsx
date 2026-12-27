import {contrast} from '@momo/core/design/color';
import {COMETTO_EXPRESSIONS, type ComettoExpression} from '@momo/core/features/onboarding/guide';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {AccessibilityInfo, Animated, AppState, StyleSheet, type AppStateStatus, type StyleProp, type ViewStyle} from 'react-native';

import {BUTTON_MAX_SCALE} from '../src/design/atoms';
import {
  ENTRY_APPEAR_MS,
  ENTRY_BLINK_MS,
  ENTRY_BREATH,
  ENTRY_BREATH_MS,
  ENTRY_LOOK_MS,
  ENTRY_MOON_MS,
  ENTRY_STAR_MS,
} from '../src/design/motion';
import {FixedScheme, type ColorScheme} from '../src/design/theme';
import {darkPalette, ENTRY_SCENE, font, space, TOUCH_TARGET} from '../src/design/tokens';
import {EntryScene} from '../src/features/onboarding/EntryScene';
import {
  ENTRY_ACTIONS,
  ENTRY_COMETTO,
  ENTRY_MOON,
  ENTRY_RING,
  ENTRY_SKY,
  ENTRY_STAR,
  ENTRY_STARS,
  entrySceneAt,
} from '../src/features/onboarding/entrySceneLayout';
import {PHONE_OB} from '../src/features/onboarding/OnboardingControls';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// =============================================================================
// 폰 첫 화면의 장면 (#8126, owner 확정 시안 「하늘 가득」). 이 파일이 지키는 것:
//   1. 자리(순수): 402 × 874 에서 시안의 숫자 그대로이고, 어느 크기에서나 하늘이 네 변을 덮고 코메토가 언어 단추 아래에 선다.
//   2. 구운 그림과의 짝: 테마마다 제 하늘과 제 위성이고, 위성이 도는 길이 그림의 고리이고, 웹에서 옮긴 그림은 바이트까지 같다.
//   3. 멈춤과 나타남: 「동작 줄이기」 · 뒤로 간 앱 · 덮인 화면에서는 아무것도 돌지 않고, 그림을 다 읽기 전에는 보이지 않는다.
//   4. 읽힘: 밤하늘을 닫는 그늘은 언어와 링크가 선 높이에서 다 짙다.
// =============================================================================

const REPO = path.join(__dirname, '../../..');
const HIDDEN = {includeHiddenElements: true} as const;
const flat = (testID: string) => StyleSheet.flatten(screen.getByTestId(testID, HIDDEN).props.style) as Record<string, unknown>;

// ---- 1. 자리 --------------------------------------------------------------------

/** 화면 크기와 위 여백(안전 영역). */
const ROOMS = [
  ['아이폰 SE', 375, 667, 20],
  ['아이폰 17e', 390, 844, 47],
  ['시안', 402, 874, 62],
  ['아이폰 17 Pro Max', 440, 956, 62],
  ['아이패드 좁은 창', 320, 1180, 24],
  ['아이패드 작은 창', 375, 560, 32],
  ['아이패드', 820, 1180, 24],
  ['아이패드 옆으로', 1180, 820, 24],
  ['13인치 아이패드 옆으로', 1376, 1032, 24],
] as const;
const at = (width: number, height: number, inset: number, notice = 0, actions = ENTRY_ACTIONS) =>
  entrySceneAt({width, height, top: inset + PHONE_OB.topBar, actions, notice});

describe('자리', () => {
  it('402 × 874 는 시안의 숫자 그대로다', () => {
    expect(ENTRY_ACTIONS).toBe(132);
    const {sky, shade, figure} = at(402, 874, 62);
    expect(sky).toEqual({left: 0, top: 0, width: 402, height: 874});
    expect(shade).toEqual({top: 0, bottom: 0});
    // 글자: 왼쪽 32 · 폭 338 · 땅은 바닥에서 272(상자는 땅 아래로 열 칸 더 내려선다).
    const cell = 338 / 378;
    expect(figure?.word.left).toBeCloseTo(32, 6);
    expect(figure?.word.width).toBe(338);
    expect((figure?.word.top ?? 0) + (figure?.word.height ?? 0)).toBeCloseTo(874 - 272 + 10 * cell, 6);
    // 코메토: 높이 230 · 글자 왼쪽에서 열여섯 칸 · 그림의 바닥이 글자 윗줄에서 12.2% 아래.
    expect(figure?.cometto.height).toBe(230);
    expect(figure?.cometto.left).toBeCloseTo(32 + 16 * cell, 6);
    expect((figure?.cometto.top ?? 0) + 230).toBeCloseTo(874 - 272 - 96 * cell + 0.122 * 230, 6);
  });

  it.each(ROOMS)('%s (%i × %i): 하늘이 네 변을 덮고, 코메토의 머리끝이 언어 단추 아래이고, 글자가 좌우로 넘치지 않는다', (_name, width, height, inset) => {
    const {sky, figure} = at(width, height, inset);
    expect(sky.left).toBeLessThanOrEqual(1e-6);
    expect(sky.top).toBeLessThanOrEqual(1e-6);
    expect(sky.left + sky.width).toBeGreaterThanOrEqual(width - 1e-6);
    expect(sky.top + sky.height).toBeGreaterThanOrEqual(height - 1e-6);
    // 그림은 눌리거나 늘어나지 않는다.
    expect(sky.width / sky.height).toBeCloseTo(402 / 874, 6);
    if (!figure) throw new Error('코메토가 설 자리가 있어야 하는 크기다');
    expect(figure.cometto.top).toBeGreaterThanOrEqual(inset + PHONE_OB.topBar + 8 - 1e-6);
    expect(figure.word.left).toBeGreaterThanOrEqual(0);
    expect(figure.word.left + figure.word.width).toBeLessThanOrEqual(width);
    expect(figure.word.top + figure.word.height).toBeLessThan(height - ENTRY_ACTIONS);
    // 그림 속의 땅(402 × 874 의 602)이 글자가 선 땅이다: 고리가 늘 같은 자리에서 글자와 코메토 뒤를 지난다.
    const ground = figure.word.top + (figure.word.height * 124) / 134;
    expect(sky.top + (602 / 874) * sky.height).toBeCloseTo(ground, 6);
  });

  it('폰에서는 밤하늘의 위아래를 닫지 않고, 크게 키우는 아이패드에서는 닫는다', () => {
    for (const [name, width, height, inset] of ROOMS.filter(([room]) => room.startsWith('아이폰') || room === '시안')) {
      expect([name, at(width, height, inset).shade]).toEqual([name, {top: 0, bottom: 0}]);
    }
    expect(at(820, 1180, 24).shade).toEqual({top: 1, bottom: 1});
    expect(at(1180, 820, 24).shade).toEqual({top: 1, bottom: 1});
  });

  it('키가 작아 고리가 언어 단추 뒤에 오는 화면에서는 위를 다 닫는다: 밝은 가루 위의 흰 글은 4.5:1 이 되지 않는다', () => {
    const {x, y, r, squash, tilt} = ENTRY_RING;
    const ringAt = (column: number, row: number) => {
      const [dx, dy] = [column - x, row - y];
      return Math.hypot(dx * Math.cos(tilt) + dy * Math.sin(tilt), (dy * Math.cos(tilt) - dx * Math.sin(tilt)) / squash) / r;
    };
    let met = 0;
    const open: string[] = [];
    for (let width = 320; width <= 1376; width += 16) {
      for (let height = 480; height <= 1376; height += 16) {
        const {sky, shade} = at(width, height, 32);
        const cell = sky.width / ENTRY_SKY.width;
        // 「한국어」와 화살표가 선 상자.
        const behind = [width - 100, width - 57, width - 14].some(left =>
          [42, 66].some(down => {
            const ring = ringAt((left - sky.left) / cell, (down - sky.top) / cell);
            return ring > 0.44 && ring < 1;
          }),
        );
        if (!behind) continue;
        met += 1;
        if (shade.top !== 1) open.push(`${width} × ${height}`);
      }
    }
    expect(met).toBeGreaterThan(100);
    expect(open).toEqual([]);
    // 확대해 쓰는 작은 폰: 아래는 그대로 두고 위만 닫는다.
    expect(at(320, 568, 20).shade).toEqual({top: 1, bottom: 0});
  });

  it('언어 단추에 걸리는 큰 별만 그리지 않는다: 시안의 화면에서는 모두 남고, 작은 폰에서는 오른쪽 위의 둘이 빠진다', () => {
    const all = ENTRY_STARS.map((_, n) => n);
    expect(at(402, 874, 62).stars).toEqual(all);
    expect(at(440, 956, 62).stars).toEqual(all);
    const {sky, stars} = at(375, 667, 20);
    const place = (n: number) => [sky.left + (ENTRY_STARS[n]![0] / 1000) * sky.width, sky.top + (ENTRY_STARS[n]![1] / 1000) * sky.width];
    // 빠진 것 가운데 화면 안에 있던 것은 언어 단추 줄(위 64)의 오른쪽에 있던 별이다.
    const gone = all.filter(n => !stars.includes(n)).map(place).filter(([, y]) => y! > 0);
    expect(gone).toHaveLength(2);
    for (const [x, y] of gone) {
      expect(x).toBeGreaterThan(375 / 2);
      expect(y).toBeLessThan(20 + PHONE_OB.topBar);
    }
  });

  it.each([
    ['낮은 카드', 66],
    ['단추가 있는 카드', 117],
    ['가장 큰 글자의 카드', 300],
  ])('안내 카드(%s)가 서면 글자가 카드 위로 비켜서고 하늘은 움직이지 않는다', (_name, notice) => {
    for (const [, width, height, inset] of ROOMS) {
      const quiet = at(width, height, inset);
      const told = at(width, height, inset, notice);
      expect(told.sky).toEqual(quiet.sky);
      if (!told.figure) continue;
      const cardTop = height - ENTRY_ACTIONS - space.lg - notice;
      expect(told.figure.word.top + told.figure.word.height).toBeLessThanOrEqual(cardTop - space.lg + 1e-6);
      expect(told.figure.cometto.top).toBeGreaterThanOrEqual(inset + PHONE_OB.topBar + 8 - 1e-6);
    }
  });

  it('카드가 화면을 다 쓰면 글자와 코메토를 그리지 않는다', () => {
    expect(at(375, 667, 20, 460).figure).toBeNull();
  });
});

// ---- 2. 구운 그림과의 짝 ------------------------------------------------------------

type Matrix = [a: number, b: number, c: number, d: number, x: number, y: number];
const times = ([a, b, c, d, x, y]: Matrix, [e, f, g, h, u, v]: Matrix): Matrix => [
  a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h, a * u + c * v + x, b * u + d * v + y,
];
const radians = (turn: string) => (turn.endsWith('rad') ? parseFloat(turn) : (parseFloat(turn) * Math.PI) / 180);
function matrixOf(transform: readonly Record<string, number | string>[]): Matrix {
  return transform.reduce<Matrix>((sum, step) => {
    const [[kind, value]] = Object.entries(step) as [string, number | string][];
    const n = typeof value === 'number' ? value : radians(value);
    if (kind === 'rotate') return times(sum, [Math.cos(n), Math.sin(n), -Math.sin(n), Math.cos(n), 0, 0]);
    if (kind === 'scaleY') return times(sum, [1, 0, 0, n, 0, 0]);
    if (kind === 'scale') return times(sum, [n, 0, 0, n, 0, 0]);
    if (kind === 'translateX') return times(sum, [1, 0, 0, 1, n, 0]);
    throw new Error(`모르는 움직임: ${kind}`);
  }, [1, 0, 0, 1, 0, 0]);
}

interface Host {
  type: unknown;
  props: {testID?: string; style?: StyleProp<ViewStyle>; source?: {testUri: string}};
  parent: Host | null;
}
const hosts = (testID: string): Host[] => screen.getByTestId(testID, HIDDEN).findAll((node: {type: unknown}) => typeof node.type === 'string');
const pictureOf = (node: Host) => (node.props.source ? path.basename(node.props.source.testUri) : null);

/** 화면에 그려지는 자리(pt): 장면에서부터 자리 · 축 · 움직임을 차례로 곱한다. 장면 안은 모두 절대 자리라 셈으로 나온다. */
function onScreen(node: Host, [roomWidth, roomHeight]: readonly [number, number] = MOCK_ROOM) {
  const chain: ViewStyle[] = [];
  for (let one: Host | null = node; one && one.props.testID !== 'entry-scene'; one = one.parent) {
    if (typeof one.type === 'string') chain.unshift(StyleSheet.flatten(one.props.style) ?? {});
  }
  let [width, height] = [roomWidth, roomHeight];
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  for (const {left, top, width: wide, height: tall, transform, transformOrigin: origin} of chain) {
    // 크기를 수로 적지 않은 것은 부모를 다 채운다.
    [width, height] = [typeof wide === 'number' ? wide : width, typeof tall === 'number' ? tall : height];
    const [x, y] = origin === 'top left' ? [0, 0] : Array.isArray(origin) ? [width / 2, Number(origin[1])] : [width / 2, height / 2];
    matrix = times(matrix, [1, 0, 0, 1, Number(left ?? 0) + x, Number(top ?? 0) + y]);
    matrix = times(matrix, matrixOf((transform ?? []) as unknown as Record<string, number | string>[]));
    matrix = times(matrix, [1, 0, 0, 1, -x, -y]);
  }
  const [a, b, c, d, x, y] = matrix;
  return {
    center: [a * (width / 2) + c * (height / 2) + x, b * (width / 2) + d * (height / 2) + y] as const,
    top: y,
    width: Math.hypot(a, b) * width,
    height: Math.hypot(c, d) * height,
  };
}
const MOCK_ROOM = [402, 874] as const;
const resize = ([width, height]: readonly [number, number]) =>
  fireEvent(screen.getByTestId('entry-scene', HIDDEN), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width, height}}});

describe('구운 그림과의 짝', () => {
  const baker = fs.readFileSync(path.join(REPO, 'docs/brand/entry-sky/render.mjs'), 'utf8');

  it('고리의 자리와 하늘의 칸이 그림을 구운 식과 같다', () => {
    const phone = baker.slice(baker.indexOf('    phone: {'));
    const ring = /ring: \{ x: ([\d.]+), y: ([\d.]+), r: ([\d.]+), squash: ([\d.]+), tilt: (-?[\d.]+) \}/.exec(phone);
    expect(ring?.slice(1).map(Number)).toEqual([ENTRY_RING.x, ENTRY_RING.y, ENTRY_RING.r, ENTRY_RING.squash, ENTRY_RING.tilt]);
    expect(Number(/H: (\d+),/.exec(phone)?.[1])).toBe(ENTRY_SKY.height);
  });

  it.each(['sky-moon-dark', 'sky-moon-light', 'cometto-perch', 'cometto-perch-eyes'])('%s 는 웹의 그림과 바이트까지 같다', name => {
    const read = (folder: string) => fs.readFileSync(path.join(REPO, folder, `${name}.webp`));
    expect(read('clients/mobile/src/design/brand/entry').equals(read('clients/web/src/assets/brand/entry'))).toBe(true);
  });

  it('얼굴 창과 앉은 자리가 웹의 비율과 같다', () => {
    const css = fs.readFileSync(path.join(REPO, 'clients/web/src/features/auth/scene/entryScene.css'), 'utf8');
    const gaze = css.slice(css.indexOf('.entry-cometto-gaze'));
    const percent = (name: string) => Number(new RegExp(`${name}: ([\\d.]+)%`).exec(gaze)?.[1]) / 100;
    const {face, width, height} = ENTRY_COMETTO;
    expect(face.left / width).toBeCloseTo(percent('inset-inline-start'), 6);
    expect(face.top / height).toBeCloseTo(percent('inset-block-start'), 6);
    expect(face.width / width).toBeCloseTo(percent('inline-size'), 6);
    expect(face.height / height).toBeCloseTo(percent('block-size'), 6);
    expect(ENTRY_COMETTO.lid / face.height).toBeCloseTo(Number(/transform-origin: 50% ([\d.]+)%/.exec(gaze)?.[1]) / 100, 6);
  });

  it.each(['light', 'dark'] as const)('%s: 제 하늘과 제 위성을 그리고, 큰 글자와 위성의 빛은 제 색을 입는다', async scheme => {
    release = await pinReduceMotion(true);
    await mount(<Scene scheme={scheme} />);
    const stars = scheme === 'dark' ? ENTRY_STARS.map(() => 'star.webp') : [];
    resize(MOCK_ROOM);
    expect(hosts('entry-sky').map(pictureOf).filter(Boolean)).toEqual([`sky-${scheme}.webp`, ...stars, 'glow.webp', `sky-moon-${scheme}.webp`]);
    expect(pictureOf(hosts('entry-word')[0]!)).toBe('word.webp');
    expect(flat('entry-word').tintColor).toBe(ENTRY_SCENE[scheme].word);
    const glow = hosts('entry-moon').find(node => pictureOf(node) === 'glow.webp');
    expect(StyleSheet.flatten(glow?.props.style)).toMatchObject({tintColor: ENTRY_SCENE[scheme].moonGlow, opacity: ENTRY_SCENE[scheme].moonHaze});
  });

  it('표정마다 웹과 같은 칸의 눈을 보인다', async () => {
    const css = fs.readFileSync(path.join(REPO, 'clients/web/src/features/auth/scene/entryScene.css'), 'utf8');
    const eyes = Number(/\.entry-cometto-eyes \{[^}]*background-size: (\d+)% 100%/.exec(css)?.[1]) / 100;
    expect(eyes).toBe(COMETTO_EXPRESSIONS.length);
    release = await pinReduceMotion(true);
    const view = await mount(<Scene />);
    for (const expression of COMETTO_EXPRESSIONS) {
      view.rerender(<Scene expression={expression} />);
      // 웹은 남는 폭에 대한 비율로 민다. 첫 칸(기다리는 눈)은 적지 않는다.
      const slid = new RegExp(`data-expression="${expression}"\\] \\.entry-cometto-eyes \\{\\s*background-position-x: (\\d+)%`).exec(css)?.[1];
      expect([expression, slid === undefined]).toEqual([expression, expression === 'idle']);
      const sheet = hosts('entry-eyes').find(node => pictureOf(node) === 'cometto-perch-eyes.webp');
      const {left, width} = StyleSheet.flatten(sheet?.props.style) as {left: number; width: number};
      expect(width).toBeCloseTo(eyes * ENTRY_COMETTO.face.width, 6);
      expect([expression, Math.round(-left / ENTRY_COMETTO.face.width)]).toEqual([expression, (Number(slid ?? 0) / 100) * (eyes - 1)]);
    }
  });

  it('시안의 화면에서 위성은 구운 고리 위에, 큰 별은 제자리에 제 크기로, 코메토는 글자 위에 그려진다', async () => {
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    resize(MOCK_ROOM);
    const cell = 402 / ENTRY_SKY.width;
    const {q, from, near, r: radius, glow, art} = ENTRY_MOON;
    const {x, y, r, squash, tilt} = ENTRY_RING;
    const [u, v] = [q * r * Math.cos(from), q * r * Math.sin(from) * squash];
    const size = 2 * radius * (1 + near * Math.sin(from)) * cell;
    const [moon, haze, face] = hosts('entry-moon').map(node => onScreen(node));
    for (const part of [moon, haze, face]) {
      expect(part?.center[0]).toBeCloseTo((x + u * Math.cos(tilt) - v * Math.sin(tilt)) * cell, 3);
      expect(part?.center[1]).toBeCloseTo((y + u * Math.sin(tilt) + v * Math.cos(tilt)) * cell, 3);
    }
    expect([haze?.width, face?.width].map(width => Number(width?.toFixed(3)))).toEqual([size * glow, size * art].map(width => Number(width.toFixed(3))));

    // 별 그림의 절반은 별 크기의 21칸이다(render.mjs 의 paintStar).
    expect(ENTRY_STAR.reach).toBe(Number(/unit\] = \[lightDot\("#ffffff"\), 48 \/ (\d+)\]/.exec(baker)?.[1]));
    const drawn = hosts('welcome-stars').filter(node => pictureOf(node) === 'star.webp').map(node => onScreen(node));
    const wanted = ENTRY_STARS.map(([left, top, big]) => [left * cell, top * cell, 2 * 21 * big * cell]);
    const near0 = (numbers: readonly number[]) => numbers.map(value => Math.round(value * 1e3) / 1e3);
    const inOrder = (rows: readonly number[][]) => rows.map(near0).sort(([a], [b]) => a! - b!);
    expect(inOrder(drawn.map(({center, width}) => [...center, width]))).toEqual(inOrder(wanted));

    const body = hosts('entry-cometto').find(node => pictureOf(node) === 'cometto-perch.webp');
    const {center, width, height} = onScreen(body!);
    const seat = at(...MOCK_ROOM, 0).figure!.cometto;
    expect(near0([...center, width, height])).toEqual(near0([seat.left + seat.width / 2, seat.top + seat.height / 2, seat.width, seat.height]));
  });

  it('위성은 고리 위에 서고, 고리가 누워 있어도 그림은 눌리지 않는다', async () => {
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    const [a, b, c, d, x, y] = matrixOf(flat('entry-moon').transform as Record<string, number | string>[]);
    // render.mjs 의 toSky 와 같은 식.
    const {q, from, near} = ENTRY_MOON;
    const {r, squash, tilt} = ENTRY_RING;
    const [u, v] = [q * r * Math.cos(from), q * r * Math.sin(from) * squash];
    expect(x).toBeCloseTo(u * Math.cos(tilt) - v * Math.sin(tilt), 3);
    expect(y).toBeCloseTo(u * Math.sin(tilt) + v * Math.cos(tilt), 3);
    const size = 1 + near * Math.sin(from);
    [a - size, b, c, d - size].forEach(off => expect(off).toBeCloseTo(0, 6));
  });
});

// ---- 3. 멈춤과 나타남 ---------------------------------------------------------------

type SceneProps = {scheme?: ColorScheme; expression?: ComettoExpression; paused?: boolean; hold?: boolean};
function Scene({scheme = 'dark', expression = 'idle', paused = false, hold = false}: SceneProps) {
  return (
    <FixedScheme scheme={scheme}>
      <EntryScene expression={expression} actions={ENTRY_ACTIONS} notice={0} paused={paused} hold={hold} />
    </FixedScheme>
  );
}

const frame = () => act(() => void jest.advanceTimersByTime(16));

/** 시스템의 답(대비 높이기)까지 흘려보내고 그림을 건 첫 모습. */
async function mount(scene: React.JSX.Element) {
  const view = render(scene);
  await act(async () => {});
  frame();
  return view;
}

interface Loop {
  start: jest.Mock;
  stop: jest.Mock;
  reset: jest.Mock;
}
let loops: Loop[] = [];
const live = () => loops.filter(loop => loop.start.mock.calls.length > 0 && loop.stop.mock.calls.length === 0).length;
let appState: ((state: AppStateStatus) => void)[] = [];
let release = () => {};

beforeEach(() => {
  installAppClock();
  loops = [];
  appState = [];
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, listener: (state: AppStateStatus) => void) => {
    appState.push(listener);
    return {remove: () => {}};
  }) as never);
  // RN jest 의 네이티브 드라이버는 길이를 무시하고 끝난다. 값이 흐르는 것을 보려고 JS 로 돌린다.
  const timing = Animated.timing;
  jest.spyOn(Animated, 'timing').mockImplementation((value, config) => timing(value, {...config, useNativeDriver: false}));
  jest.spyOn(Animated, 'loop').mockImplementation(() => {
    const loop: Loop = {start: jest.fn(), stop: jest.fn(), reset: jest.fn()};
    loops.push(loop);
    return loop as never;
  });
});
afterEach(() => {
  cleanup();
  release();
  release = () => {};
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('멈춤', () => {
  // 밤: 별의 박자 다섯 · 위성 · 숨. 낮: 위성 · 숨.
  it.each([['dark', ENTRY_STAR_MS.length + 2], ['light', 2]] as const)('%s: 도는 것이 다 돌고, 앱이 뒤로 가거나 다른 화면이 덮으면 모두 멈췄다가 다시 돈다', async (scheme, all) => {
    release = await pinReduceMotion(false);
    const view = await mount(<Scene scheme={scheme} />);
    expect(live()).toBe(all);
    act(() => appState.forEach(tell => tell('background')));
    expect(live()).toBe(0);
    act(() => appState.forEach(tell => tell('active')));
    expect(live()).toBe(all);
    view.rerender(<Scene scheme={scheme} paused />);
    expect(live()).toBe(0);
    view.rerender(<Scene scheme={scheme} />);
    expect(live()).toBe(all);
    view.unmount();
    expect(live()).toBe(0);
  });

  it('다시 켜면 위성은 처음이 아니라 서 있던 자리에서 잇는다', async () => {
    release = await pinReduceMotion(false);
    await mount(<Scene />);
    resize(MOCK_ROOM);
    /** 고리를 돈 각(도). */
    const turned = () => {
      const {x, y, squash, tilt} = ENTRY_RING;
      const [dx, dy] = onScreen(hosts('entry-moon')[0]!).center.map((value, n) => (value * ENTRY_SKY.width) / 402 - [x, y][n]!) as [number, number];
      const angle = Math.atan2((dy * Math.cos(tilt) - dx * Math.sin(tilt)) / squash, dx * Math.cos(tilt) + dy * Math.sin(tilt));
      return ((angle - ENTRY_MOON.from) * 180) / Math.PI;
    };
    expect(turned()).toBeCloseTo(0, 3);
    let passed = 0;
    for (const ms of [30_000, 20_000]) {
      passed += ms;
      act(() => jest.advanceTimersByTime(ms));
      act(() => appState.forEach(tell => tell('background')));
      // 뒤에 있던 동안은 세지 않는다.
      act(() => jest.advanceTimersByTime(60_000));
      act(() => appState.forEach(tell => tell('active')));
      expect(turned()).toBeCloseTo((360 * passed) / ENTRY_MOON_MS, 1);
    }
  });

  it('숨은 머리끝이 2pt 안에서 오르내리는 만큼이고, 앉은 자리는 움직이지 않는다', async () => {
    release = await pinReduceMotion(false);
    await mount(<Scene />);
    resize(MOCK_ROOM);
    const breath = (Animated.timing as unknown as jest.Mock).mock.calls.find(([, {duration}]) => duration === ENTRY_BREATH_MS)?.[0] as Animated.Value;
    const stand = () => {
      const {top, height} = onScreen(hosts('entry-cometto').find(node => pictureOf(node) === 'cometto-perch.webp')!);
      return {head: top, seat: top + (height * ENTRY_COMETTO.seat) / ENTRY_COMETTO.height};
    };
    const still = stand();
    act(() => breath.setValue(ENTRY_BREATH.inhaled));
    const full = stand();
    expect(still.head - full.head).toBeGreaterThan(1);
    expect(still.head - full.head).toBeLessThan(2);
    expect(full.seat).toBeCloseTo(still.seat, 6);
  });

  it('「동작 줄이기」에서는 아무것도 돌지 않고 눈도 앞을 본 채다', async () => {
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    expect(loops).toHaveLength(0);
    const still = flat('entry-eyes').transform;
    act(() => jest.advanceTimersByTime(20_000));
    expect(flat('entry-eyes').transform).toEqual(still);
    expect(still).toEqual([{translateX: 0}, {translateY: 0}, {scaleY: 1}]);
  });

  it('숨은 앉은 자리를, 깜박임은 눈높이를 축으로 한다', async () => {
    // RN 은 글로 적은 소수 퍼센트('50% 62.5%')를 5% 로 읽는다. 그러면 감는 눈이 얼굴 위로 튀어 오른다(#8126 캡처에서 찾은 고장).
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    const [, body] = screen.getByTestId('entry-cometto', HIDDEN).findAll((node: {type: unknown}) => typeof node.type === 'string');
    expect((StyleSheet.flatten(body?.props.style) as {transformOrigin: unknown}).transformOrigin).toEqual(['50%', ENTRY_COMETTO.seat, 0]);
    expect(flat('entry-eyes').transformOrigin).toEqual(['50%', ENTRY_COMETTO.lid, 0]);
  });

  it('기다리는 눈은 돌아다니고 깜박이며, 당황하면 그 자리에서 앞을 보고 멈춘다', async () => {
    release = await pinReduceMotion(false);
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const view = await mount(<Scene />);
    act(() => jest.advanceTimersByTime(ENTRY_LOOK_MS.hold[1]));
    const [{translateX}] = flat('entry-eyes').transform as [{translateX: number}];
    expect(translateX).not.toBe(0);
    let shut = 1;
    for (let ms = 0; ms < ENTRY_BLINK_MS.gap[1]; ms += 16) {
      act(() => jest.advanceTimersByTime(16));
      shut = Math.min(shut, (flat('entry-eyes').transform as [unknown, unknown, {scaleY: number}])[2].scaleY);
    }
    expect(shut).toBeLessThan(0.3);
    view.rerender(<Scene expression="flustered" />);
    expect(flat('entry-eyes').transform).toEqual([{translateX: 0}, {translateY: 0}, {scaleY: 1}]);
    act(() => jest.advanceTimersByTime(20_000));
    expect(flat('entry-eyes').transform).toEqual([{translateX: 0}, {translateY: 0}, {scaleY: 1}]);
  });
});

describe('나타남', () => {
  const pictures = () => hosts('entry-scene').filter(node => typeof (node.props as {onLoad?: unknown}).onLoad === 'function') as unknown as Parameters<typeof fireEvent>[0][];
  /** 장면의 바로 안쪽 한 겹이 통째로 차오른다. */
  const opacity = () => (StyleSheet.flatten(hosts('entry-scene')[1]?.props.style) as {opacity: number}).opacity;

  it('큰 그림 넷을 다 읽은 뒤에야 0.2초에 걸쳐 차오른다', async () => {
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    const all = pictures();
    expect(all).toHaveLength(4);
    for (const picture of all.slice(0, 3)) fireEvent(picture, 'load');
    act(() => jest.advanceTimersByTime(1_000));
    expect(opacity()).toBe(0);
    // 읽지 못한 그림도 다 읽은 것으로 친다: 빈 화면으로 남지 않는다.
    fireEvent(all[3]!, 'error');
    act(() => jest.advanceTimersByTime(ENTRY_APPEAR_MS / 2));
    expect(opacity()).toBeGreaterThan(0.3);
    expect(opacity()).toBeLessThan(0.7);
    act(() => jest.advanceTimersByTime(ENTRY_APPEAR_MS));
    expect(opacity()).toBe(1);
  });

  it('곧 떠날 수 있는 동안에는 그림을 걸지 않고, 한 번 걸면 내려갈 때까지 그대로다', async () => {
    release = await pinReduceMotion(true);
    const view = await mount(<Scene hold />);
    act(() => jest.advanceTimersByTime(1_000));
    expect(pictures()).toHaveLength(0);
    view.rerender(<Scene />);
    // 링크를 받는 화면이 먼저 움직일 틈을 한 장면 준다.
    expect(pictures()).toHaveLength(0);
    view.rerender(<Scene hold />);
    frame();
    expect(pictures()).toHaveLength(0);
    view.rerender(<Scene />);
    frame();
    expect(pictures()).toHaveLength(4);
    view.rerender(<Scene hold />);
    frame();
    expect(pictures()).toHaveLength(4);
  });

  it('밤하늘만, 필요한 쪽만 닫는다', async () => {
    release = await pinReduceMotion(true);
    const view = await mount(<Scene />);
    const room = (width: number, height: number) => resize([width, height]);
    const closed = () => ['entry-shade-top', 'entry-shade-bottom'].map(side => screen.queryByTestId(side, HIDDEN) !== null);
    room(402, 874);
    expect(closed()).toEqual([false, false]);
    room(320, 568);
    expect(closed()).toEqual([true, false]);
    expect(flat('entry-shade-top').opacity).toBe(1);
    room(1180, 820);
    expect(closed()).toEqual([true, true]);
    view.rerender(<Scene scheme="light" />);
    room(1180, 820);
    expect(closed()).toEqual([false, false]);
  });

  it('그늘은 화면의 끝에서 시작하고, 언어와 링크가 선 높이에서 아직 다 짙다: 언어 뒤로 순백이 지나가도 4.5:1 이다', async () => {
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    resize([1180, 820]);
    /** 화면의 끝에서 `from` 만큼 안쪽의 그늘: 색과 알파. */
    const shadeAt = (side: 'top' | 'bottom', from: number) => {
      const look = flat(`entry-shade-${side}`) as {height: number; opacity: number; experimental_backgroundImage: string} & Record<string, unknown>;
      expect([look[side], look.left, look.right]).toEqual([0, 0, 0]);
      const [, turn, color, deep, solid, end] = /^linear-gradient\((\d+)deg, (#[\da-f]{6})([\da-f]{2}) (\d+)%, #[\da-f]{6}00 (\d+)%\)$/.exec(look.experimental_backgroundImage) ?? [];
      // 180deg 는 위에서 아래로, 0deg 는 아래에서 위로 흐른다.
      const starts = {180: 'top', 0: 'bottom'}[turn as '180' | '0'];
      const along = ((side === starts ? from : look.height - from) / look.height) * 100;
      const left = along < 0 || along > 100 ? 0 : Math.min(1, (Number(end) - along) / (Number(end) - Number(solid)));
      return {color: color!, alpha: (parseInt(deep!, 16) / 255) * left * look.opacity};
    };
    // 언어는 안전 영역 아래 막대(44)의 가운데에 선다. 가장 큰 글자는 24pt 가 넘는 큰 글이라 3:1 이면 된다.
    for (const [scale, need] of [[1, 4.5], [BUTTON_MAX_SCALE, 3]] as const) {
      for (const inset of new Set(ROOMS.filter(([name]) => name.includes('아이패드')).map(([, , , top]) => top))) {
        const [middle, half] = [inset + PHONE_OB.topBar / 2, (font.body * scale) / 2];
        for (let y = middle - half; y <= middle + half; y += 1) {
          const {color, alpha} = shadeAt('top', y);
          const worst = [1, 3, 5].map(n => Math.round(parseInt(color.slice(n, n + 2), 16) * alpha + 255 * (1 - alpha)).toString(16).padStart(2, '0'));
          expect([inset, y, contrast(darkPalette.text, `#${worst.join('')}`) >= need]).toEqual([inset, y, true]);
        }
      }
    }
    // 링크는 바닥 여백 위 누르는 자리(44)의 가운데에 선다.
    const link = PHONE_OB.bottom + TOUCH_TARGET / 2;
    const reach = (font.label * BUTTON_MAX_SCALE) / 2;
    for (const from of [0, link - reach, link, link + reach]) expect(shadeAt('bottom', from).alpha).toBeCloseTo(ENTRY_SCENE.shade.alpha, 2);
    // 안쪽 끝에서는 하늘이 그대로 보인다.
    expect([shadeAt('top', 160).alpha, shadeAt('bottom', 240).alpha]).toEqual([0, 0]);
  });

  it('장면은 통째로 읽기에서 숨는다', async () => {
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    const scene = screen.getByTestId('entry-scene', HIDDEN);
    expect(scene.props.accessibilityElementsHidden).toBe(true);
    expect(scene.props.pointerEvents).toBe('none');
    expect(screen.queryByTestId('entry-scene')).toBeNull();
  });

  it('「대비 높이기」에서는 무늬 없이 한 색 위에 글자와 코메토만 선다', async () => {
    jest.spyOn(AccessibilityInfo, 'isDarkerSystemColorsEnabled').mockResolvedValue(true);
    release = await pinReduceMotion(true);
    await mount(<Scene />);
    expect(screen.queryByTestId('entry-sky', HIDDEN)).toBeNull();
    expect(flat('entry-sky-plain').backgroundColor).toBe(ENTRY_SCENE.dark.plain);
    expect(screen.getByTestId('entry-word', HIDDEN)).toBeTruthy();
    expect(screen.getByTestId('entry-cometto', HIDDEN)).toBeTruthy();
    expect(pictures()).toHaveLength(3);
  });
});
