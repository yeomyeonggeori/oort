import {act, fireEvent, render, screen} from '@testing-library/react-native';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import React from 'react';

import {PushTestRow} from '../src/features/profile/PushTestRow';
import {usePushTest} from '../src/push/usePushTest';

// 정말 오는지 눌러 보기 (#4342, 확정 시안 2장 A): 「방금 왔어요」는 이 폰이 받았을 때만이다.

const mockRun = jest.fn();
const mockOffered = jest.fn();
let mockEar: ((notification: unknown) => void) | null = null;
const mockHere = {workspaceId: 'ws', memberId: 'me'};
const mockOwner = jest.fn(() => mockHere);
jest.mock('@momo/core/features/settings/pushTest', () => ({
  hidesPushTest: () => false,
  readPushTestOffered: () => mockOffered(),
  runPushTest: (...sent: unknown[]) => mockRun(...sent),
}));
jest.mock('expo-notifications', () => ({
  addNotificationReceivedListener: (ear: (notification: unknown) => void) => {
    mockEar = ear;
    return {remove: () => { mockEar = null; }};
  },
}));
jest.mock('../src/push/pushOwner', () => ({usePushOwner: () => mockOwner()}));
jest.mock('../src/push/envelope', () => ({
  pushPayloadOfRequest: (request: unknown) => request,
  parsePushEnvelope: (payload: unknown) => payload,
}));

function Probe() {
  const {offered, view, send} = usePushTest('ws', 'me');
  return offered ? <PushTestRow view={view} onSend={send} /> : null;
}
const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
const pass = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
async function mount() {
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
  await pass(10);
}
const press = () => fireEvent.press(screen.getByTestId('profile-push-test-send'));
const told = () => screen.queryByTestId('profile-push-test-status');
const arrive = (reason: string) => act(() => mockEar?.({request: {reason}}));

beforeEach(() => {
  jest.useFakeTimers();
  client.clear();
  mockOffered.mockReset().mockResolvedValue(true);
  mockRun.mockReset().mockResolvedValue('sent');
  mockOwner.mockReturnValue(mockHere);
});
afterEach(() => { jest.useRealTimers(); });

it('이 폰이 받으면 「방금 왔어요」다. 다른 알림은 그 말을 하게 하지 않는다', async () => {
  await mount();
  expect(told()).toBeNull();
  press();
  await pass(100);
  expect(told()).toHaveTextContent('보내는 중');
  arrive('mention');
  expect(told()).toHaveTextContent('보내는 중');
  arrive('test_notification');
  expect(told()).toHaveTextContent('방금 왔어요');
  await pass(20_000);
  expect(told()).toHaveTextContent('방금 왔어요');
  expect(mockEar).toBeNull();
});

it('서버가 보냈어도 이 폰에 닿지 않으면 「오지 않았어요」다', async () => {
  await mount();
  press();
  await pass(5_000);
  expect(told()).toHaveTextContent('보내는 중');
  await pass(6_000);
  expect(told()).toHaveTextContent('오지 않았어요');
  expect(screen.getByTestId('profile-push-test-send')).toHaveTextContent('한 번 더');
});

it('너무 잦아 보내지 않았으면 안 왔다고 하지 않는다', async () => {
  mockRun.mockResolvedValue('busy');
  await mount();
  press();
  await pass(100);
  expect(told()).toBeNull();
});

it('이 길이 없는 서버와, 알림이 다른 계정의 것인 폰에는 줄이 없다', async () => {
  mockOffered.mockResolvedValue(false);
  await mount();
  expect(screen.queryByTestId('profile-push-test-row')).toBeNull();
  screen.unmount();
  client.clear();
  mockOffered.mockReset().mockResolvedValue(true);
  mockOwner.mockReturnValue({workspaceId: 'other', memberId: 'someone'});
  await mount();
  expect(screen.queryByTestId('profile-push-test-row')).toBeNull();
  expect(mockOffered).not.toHaveBeenCalled();
});
