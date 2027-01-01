import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Member, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {ScrollView, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ThemeProvider} from '../src/design/theme';
import {SAFE_GUTTER} from '../src/design/tokens';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {SettingsPage} from '../src/features/profile/SettingsPage';

// =============================================================================
// #4384 · #4457 · #4489 — 설정 페이지에서 프로필 한 장으로 가는 길
//
// 머리의 큰 얼굴과 「프로필」 카드의 「프로필 고치기」 행이 **같은 장**(확정 시안 3 A)을 연다. 얼굴만 누르게
// 두면 바꿀 수 있다는 것을 아는 사람만 바꾼다. 페이지의 다른 훅(푸시·상태·기기 키·업데이트)은 이
// 시험의 관심이 아니라 가짜로 바꾼다.
// =============================================================================

jest.mock('../src/push/usePushSwitch', () => ({
  PUSH_SWITCH_LABEL_KEY: 'notifications.phoneSwitch.title',
  PUSH_SWITCH_OFF_FAILED_KEY: 'notifications.phoneSwitch.offFailed',
  pushSwitchDetailKey: () => 'notifications.phoneSwitch.off',
  usePushSwitch: () => ({
    on: false,
    busy: false,
    state: 'off',
    toggle: () => {},
    failed: false,
    detail: '',
  }),
}));
jest.mock('../src/features/profile/selfStatus', () => ({
  useRecheckWhenElapsed: () => {},
  useSetPresence: () => ({isPending: false, mutate: () => {}, mutateAsync: async () => {}}),
  usePauseNotifications: () => ({
    paused: false,
    untilMs: undefined,
    pending: false,
    ready: true,
    failed: false,
    resume: () => {},
    pauseUntil: async () => true,
  }),
  usePushKinds: () => ({workComplete: true, ready: true, pending: false, failed: false, set: () => {}}),
}));
jest.mock('../src/features/deviceKey/useDeviceKey', () => ({
  useDeviceKey: () => ({view: {kind: 'unavailable'}}),
}));
jest.mock('../src/features/deviceKey/copy', () => ({
  ...jest.requireActual('../src/features/deviceKey/copy'),
  deviceKeyCopy: () => ({badgeKey: 'common.state.notConnected', detailKey: null}),
}));
jest.mock('../src/features/appUpdate/useAppUpdateOffer', () => ({
  useAppUpdateOffer: () => ({offer: null}),
}));
jest.mock('../src/features/memory/MemoryPauseSection', () => ({MemoryPauseSection: () => null}));
jest.mock('../src/features/inbox/useOnline', () => ({useOnline: () => true}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  changeMyDisplayName: async (workspaceId: string, displayName: string) => ({id: 'me-1', workspaceId, kind: 'human', displayName, handle: 'dohyun'}),
}));

const WS = 'ws-1';
const SELF: Member = {id: 'me-1', workspaceId: WS, kind: 'human', displayName: '이도현', handle: 'dohyun'};
const ROW = {
  ...SELF,
  status: 'active',
  channelCount: 0,
  channelIds: [],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
} as unknown as RosterMember;

function mount() {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  return render(
    <ThemeProvider>
      <QueryClientProvider client={client}>
        <SettingsPage
          workspaceId={WS}
          member={SELF}
          directory={makeDirectory([ROW])}
          connected
          onSignOut={() => {}}
          onClose={() => {}}
        />
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

/** 이 시험들은 움직임이 주제가 아니다 — 층이 누르는 즉시 걷히도록 동작 줄이기를 켠 채 돈다(`layerMotion.test.tsx` 가 움직임을 잰다). */
let releaseMotion: (() => void) | null = null;

beforeEach(async () => {
  releaseMotion = await pinReduceMotion(true);
});

afterEach(() => {
  cleanup();
  releaseMotion?.();
  releaseMotion = null;
});

describe('설정 페이지 → 프로필 한 장', () => {
  it('가로 여백은 이 장이 진다 — 이름 칸이 화면 가장자리까지 번지지 않는다', () => {
    mount();
    fireEvent.press(screen.getByTestId('self-profile-avatar', {includeHiddenElements: true}));
    const body = screen.UNSAFE_getAllByType(ScrollView).at(-1);
    expect(StyleSheet.flatten(body?.props.contentContainerStyle).paddingHorizontal).toBe(SAFE_GUTTER);
  });

  it('큰 얼굴을 누르면 프로필 장이 한 겹 더 쌓이고, 머리의 ‹ 뒤로가 설정으로 돌려보낸다', () => {
    mount();
    expect(screen.queryByTestId('profile-edit-page')).toBeNull();
    fireEvent.press(screen.getByTestId('self-profile-avatar', {includeHiddenElements: true}));
    expect(screen.getByTestId('profile-edit-page')).toBeTruthy();
    expect(screen.getByTestId('settings-sub-title')).toHaveTextContent('프로필');
    // 설정 페이지는 밑에 마운트된 채 남는다 — 닫히는 것은 한 겹뿐이다.
    expect(screen.getByTestId('settings-page')).toBeTruthy();
    fireEvent.press(screen.getByTestId('settings-back'));
    expect(screen.queryByTestId('profile-edit-page')).toBeNull();
    expect(screen.getByTestId('self-profile-name')).toBeTruthy();
  });

  it('낭독은 「프로필 고치기」 줄 하나만 읽고, 얼굴 탭은 낭독에서 숨은 채 같은 장을 연다', () => {
    mount();
    expect(screen.getByTestId('self-profile-edit')).toHaveTextContent('프로필 고치기');
    const face = screen.getByTestId('self-profile-avatar', {includeHiddenElements: true});
    expect(face.props.accessible).toBe(false);
    expect(face.props.accessibilityElementsHidden).toBe(true);
    fireEvent.press(screen.getByTestId('self-profile-edit'));
    expect(screen.getByTestId('profile-edit-page')).toBeTruthy();
  });

  it('저장하면 설정으로 돌아와 「저장했어요」를 한 번 말한다', async () => {
    mount();
    fireEvent.press(screen.getByTestId('self-profile-edit'));
    fireEvent.changeText(screen.getByTestId('profile-edit-name'), '이도현 (배송)');
    await act(async () => { fireEvent.press(screen.getByTestId('profile-edit-save')); });
    expect(screen.queryByTestId('profile-edit-page')).toBeNull();
    expect(screen.getByTestId('home-toast')).toHaveTextContent('저장했어요');
  });
});
