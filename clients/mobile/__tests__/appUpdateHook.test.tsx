import {act, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AppState, type AppStateStatus, Text} from 'react-native';

// 훅의 실물은 전역 설정이 null 로 덮어 둔다. 여기서는 실물과 가짜 fetch/빌드로 잰다.
jest.unmock('../src/features/appUpdate/useAppUpdateOffer');
jest.mock('expo-application', () => ({
  nativeBuildVersion: '3035',
  nativeApplicationVersion: '0.1.28',
}));

import {resetIosFeedCacheForTest} from '../src/features/appUpdate/feed';
import {useAppUpdateOffer} from '../src/features/appUpdate/useAppUpdateOffer';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const appStateListen = AppState.addEventListener as unknown as jest.Mock;
const presetAppStateListen = appStateListen.getMockImplementation();

function captureAppState(): (status: AppStateStatus) => void {
  const listeners = new Set<(status: AppStateStatus) => void>();
  appStateListen.mockImplementation((_type: string, handler: (status: AppStateStatus) => void) => {
    listeners.add(handler);
    return {
      remove: () => {
        listeners.delete(handler);
      },
    };
  });
  return status => {
    for (const listener of [...listeners]) listener(status);
  };
}

function Probe() {
  const offer = useAppUpdateOffer();
  return <Text testID="probe">{offer ? `${offer.version}|${offer.currentBuild}|${offer.testflight}` : 'none'}</Text>;
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountWith(body: unknown, ok = true) {
  globalThis.fetch = jest.fn(async () => ({ok, json: async () => body})) as unknown as typeof fetch;
  render(<Probe />);
  await flushPromises();
}

beforeEach(() => {
  resetIosFeedCacheForTest();
});

afterEach(() => {
  jest.useRealTimers();
  if (presetAppStateListen) appStateListen.mockImplementation(presetAppStateListen);
});

it('피드가 더 새 빌드를 말하면 제안을 만든다', async () => {
  await mountWith({ios: {latest_build: 3036, version: '0.1.29', testflight: true}});
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');
});

it('같은 빌드면 없다', async () => {
  await mountWith({ios: {latest_build: 3035, version: '0.1.28', testflight: true}});
  expect(screen.getByTestId('probe').props.children).toBe('none');
});

it('읽지 못하면(HTTP 오류) 없다', async () => {
  await mountWith({ios: {latest_build: 9999, version: '9.9.9', testflight: true}}, false);
  expect(screen.getByTestId('probe').props.children).toBe('none');
});

it('앱이 앞으로 돌아올 때 1시간 안 넘은 기억은 다시 읽지 않고, 1시간 넘은 기억은 다시 읽는다 (#6014)', async () => {
  jest.useFakeTimers({now: Date.UTC(2026, 10, 20, 1, 0, 0)});
  const emitAppState = captureAppState();
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3035, version: '0.1.28', testflight: true}}),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3036, version: '0.1.29', testflight: true}}),
    });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  render(<Probe />);
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('probe').props.children).toBe('none');

  // 30분 뒤(1시간 미만) 앞으로 돌아옴: 기억이 아직 신선해서 다시 읽지 않는다.
  jest.advanceTimersByTime(30 * MINUTE);
  act(() => {
    emitAppState('background');
    emitAppState('active');
  });
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('probe').props.children).toBe('none');

  // 총 1시간 + 1초 뒤 앞으로 돌아옴: 기억이 낡아 다시 읽고 새 판 제안을 띄운다.
  jest.advanceTimersByTime(30 * MINUTE + 1_000);
  act(() => {
    emitAppState('background');
    emitAppState('active');
  });
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');
});

it('1시간 넘어 앞으로 돌아왔을 때 읽기가 실패하면 직전 제안을 유지한다 (#6387)', async () => {
  jest.useFakeTimers({now: Date.UTC(2026, 10, 20, 1, 0, 0)});
  const emitAppState = captureAppState();
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3036, version: '0.1.29', testflight: true}}),
    })
    .mockRejectedValueOnce(new Error('offline'));
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  render(<Probe />);
  await flushPromises();
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');

  jest.advanceTimersByTime(1 * HOUR + 1_000);
  act(() => {
    emitAppState('background');
    emitAppState('active');
  });
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');
});

it('이미 띠가 보일 때 다시 읽기가 성공해 새 판이 없으면 제안을 지운다 (#6387)', async () => {
  jest.useFakeTimers({now: Date.UTC(2026, 10, 20, 1, 0, 0)});
  const emitAppState = captureAppState();
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3036, version: '0.1.29', testflight: true}}),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3035, version: '0.1.28', testflight: true}}),
    });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  render(<Probe />);
  await flushPromises();
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');

  jest.advanceTimersByTime(1 * HOUR + 1_000);
  act(() => {
    emitAppState('background');
    emitAppState('active');
  });
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('probe').props.children).toBe('none');
});

it('다시 읽기 실패 뒤 다음 성공에서 새 판으로 갱신한다 (#6387)', async () => {
  jest.useFakeTimers({now: Date.UTC(2026, 10, 20, 1, 0, 0)});
  const emitAppState = captureAppState();
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3036, version: '0.1.29', testflight: true}}),
    })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ios: {latest_build: 3037, version: '0.1.30', testflight: true}}),
    });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  render(<Probe />);
  await flushPromises();
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');

  // 1시간 넘어 다시 읽기 실패: 직전 제안을 그대로 둔다.
  jest.advanceTimersByTime(1 * HOUR + 1_000);
  act(() => {
    emitAppState('background');
    emitAppState('active');
  });
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('probe').props.children).toBe('0.1.29|3035|true');

  // 실패 기억(5분)이 지난 뒤 다시 읽기 성공: 새 판으로 바뀐다.
  jest.advanceTimersByTime(5 * MINUTE + 1_000);
  act(() => {
    emitAppState('background');
    emitAppState('active');
  });
  await flushPromises();
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(screen.getByTestId('probe').props.children).toBe('0.1.30|3035|true');
});
