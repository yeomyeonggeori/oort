// 앱을 켜는 순간의 이음새 (#8126 · #8097): 네이티브 화면의 그림을 앱의 첫 그림이 같은 자리에서 이어받고, 걷히는 바로 그 장에 앱의 바탕이 서 있어야 한다.
//
// `SafeAreaProvider` 는 여백을 모르면 네이티브가 재서 알려 줄 때까지 아무것도 그리지 않는다. 그 사이에는 네이티브 뿌리의 밝은 바탕
// (`LaunchBackground`)이 비쳐, 어두운 테마를 고른 폰은 켤 때마다 어두운 첫 로딩과 밤하늘 사이에서 한 번 번쩍였다. jest.setup 의 가짜는 여백을 늘
// 알고 있어서 이 틈이 보이지 않으므로, 여기서는 진짜 프로바이더를 세우고 네이티브가 아직 답하지 않은 순간을 잰다.
import {act, cleanup, render, screen} from '@testing-library/react-native';
import {COMETTO_ROLL_AT} from '@momo/core/features/cometto/motion';
import {FLOOR, FLOOR_TRACKS, WAIT_SIZE} from '@momo/core/features/waiting/roller';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {Directory, File, Paths} from 'expo-file-system';
import React from 'react';
import {Dimensions, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {darkPalette, lightPalette} from '../src/design/tokens';
import {NON_SECRET_KEYS, nonSecretStore} from '../src/storage/kv';

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  // 기기에서는 네이티브 모듈이 앱을 켤 때 창에서 읽어 둔 값이다.
  initialWindowMetrics: {insets: {top: 62, right: 0, bottom: 34, left: 0}, frame: {x: 0, y: 0, width: 402, height: 874}},
}));

// 저장된 세션을 읽는 동안에 멈춰 둔다: 여백을 아는 앱은 이때 이미 바탕을 칠하고 있다.
jest.mock('../src/storage/secureSession', () => ({
  ...jest.requireActual('../src/storage/secureSession'),
  initSessionStore: () => new Promise(() => {}),
}));

afterEach(() => {
  cleanup();
  resetLaunchForTest();
  nonSecretStore().remove(NON_SECRET_KEYS.themeChoice);
});

it('첫 로딩이 걷히는 장에 앱의 바탕이 이미 서 있다', async () => {
  nonSecretStore().set(NON_SECRET_KEYS.themeChoice, 'dark');
  render(<App />);
  expect(screen.getByTestId('locale-boot')).toBeTruthy();
  for (let turn = 0; screen.queryByTestId('locale-boot'); turn += 1) {
    if (turn > 50) throw new Error('첫 로딩이 걷히지 않는다');
    await act(async () => {});
  }
  expect(StyleSheet.flatten(screen.getByTestId('booting').props.style)).toMatchObject({flex: 1, backgroundColor: darkPalette.bg});
  // 고른 테마가 어두워도 켜는 화면은 네이티브가 칠한 밝은 한 색 그대로다.
  expect(StyleSheet.flatten(screen.getByTestId('launch-cover').props.style).backgroundColor).toBe(lightPalette.bg);
});

it('앱의 첫 그림은 네이티브 화면의 그림과 같은 자리 · 같은 크기 · 같은 점선이다', async () => {
  render(<App />);
  await act(async () => {});
  const {width, height} = Dimensions.get('window');
  let node = screen.getByTestId('launch-cometto', {includeHiddenElements: true});
  expect(StyleSheet.flatten(node.props.style)).toMatchObject({width: WAIT_SIZE.hero, height: WAIT_SIZE.hero});
  // 로더를 세운 자리: 창의 한가운데다. 네이티브의 그림은 가운데에 선 정사각형이고 로더는 그 한가운데에 그려져 있다.
  let at: {left?: number; top?: number} = {};
  while (at.left === undefined) {
    node = node.parent!;
    at = StyleSheet.flatten(node.props.style) ?? {};
  }
  expect([at.left, at.top]).toEqual([(width - WAIT_SIZE.hero) / 2, (height - WAIT_SIZE.hero) / 2]);

  // 네이티브의 그림을 떠내는 도구가 적어 둔 값. 코어의 값이 바뀌면 그림을 다시 떠내야 한다.
  const tool = readFileSync(path.join(__dirname, '../../../docs/brand/cometto/render-wait.py'), 'utf8');
  const read = (name: string) => {
    const [, left, right] = new RegExp(`^([A-Z_, ]*\\b${name}\\b[A-Z_, ]*) = (.+)$`, 'm').exec(tool)!;
    const value: unknown = JSON.parse(`[${right!.replace(/\(/g, '[').replace(/\)/g, ']').replace(/0x([0-9A-F]{2})/g, (_, hex: string) => String(parseInt(hex, 16)))}]`);
    const all = value as unknown[];
    const names = left!.split(',').map(each => each.trim());
    return names.length === 1 ? all[0] : all[names.indexOf(name)];
  };
  expect(read('HERO')).toBe(WAIT_SIZE.hero);
  expect(read('LAUNCH_SIDE')).toBe(188);
  expect(read('ROLL_AT')).toEqual([COMETTO_ROLL_AT.x, COMETTO_ROLL_AT.y]);
  expect([read('DASH'), read('THICK'), read('LIFT'), read('INK')]).toEqual([FLOOR.dash, FLOOR.thick, FLOOR.lift, FLOOR.ink]);
  const first = FLOOR_TRACKS.map(({x, ink, wide}) => ({x: x[0]![1], ink: ink[0]![1], wide})).filter(({ink}) => ink > 0);
  expect(first.every(({ink}) => ink === FLOOR.ink)).toBe(true);
  expect(read('DASHES')).toEqual(first.map(({x, wide}) => [expect.closeTo(x, 6), wide]));
  expect(`#${(read('INK_MUTED') as number[]).map(each => each.toString(16).padStart(2, '0')).join('')}`).toBe(lightPalette.textMuted.toLowerCase());
});

it('앞선 실행이 받은 첨부와 고른 파일의 사본은, 누구의 세션인지 정해지기 전에 지운다 (#4253)', async () => {
  const left = ['oort-attachments', 'oort-file-preview'].map(name => {
    const folder = new Directory(Paths.cache, name);
    folder.create();
    const file = new File(folder, 'from-an-earlier-run');
    file.write('x');
    return file;
  });
  render(<App />);
  await act(async () => {});
  expect(left.map(file => file.exists)).toEqual([false, false]);
});
