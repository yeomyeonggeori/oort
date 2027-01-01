// 앱의 바탕이 첫 장부터 서 있나 (#8126 · #8097). 켤 때는 네이티브의 밤하늘이 덮고 있지만, 그것이 없는 빌드에서는 앱이 바로 보인다.
//
// `SafeAreaProvider` 는 여백을 모르면 네이티브가 재서 알려 줄 때까지 아무것도 그리지 않는다. 그 사이에는 네이티브 뿌리의 밝은 바탕
// (`AppBackground`)이 비쳐, 어두운 테마를 고른 폰은 한 번 번쩍인다. jest.setup 의 가짜는 여백을 늘 알고 있어서 이 틈이 보이지 않으므로, 여기서는 진짜
// 프로바이더를 세우고 네이티브가 아직 답하지 않은 순간을 잰다.
import {act, cleanup, render, screen} from '@testing-library/react-native';
import {Directory, File, Paths} from 'expo-file-system';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {darkPalette} from '../src/design/tokens';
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
