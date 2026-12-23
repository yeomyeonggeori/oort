import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Linking} from 'react-native';

import {
  AppUpdateBanner,
  AppUpdateSheet,
  updateDestination,
} from '../src/features/appUpdate/AppUpdateBanner';
import type {AppUpdateOffer} from '../src/features/appUpdate/feed';
import {PrimaryButton} from '../src/design/atoms';
import {BUTTON, TOUCH_TARGET} from '../src/design/tokens';
import {StyleSheet} from 'react-native';
import {describeCloseContract} from './fixtures/sheetContract';

const TF: AppUpdateOffer = {version: '0.1.29', latestBuild: 3036, currentBuild: 3035, testflight: true};
const STORE: AppUpdateOffer = {...TF, testflight: false};

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe('배너', () => {
  it('판 이름과 「업데이트」 하나만 있다 — 빌드 번호 · 닫기 · 나중에는 없다', () => {
    const onPress = jest.fn();
    render(<AppUpdateBanner offer={TF} onPress={onPress} testID="b" />);
    expect(screen.getByText('새 버전 0.1.29')).toBeTruthy();
    expect(screen.queryByText(/303[56]/)).toBeNull();
    const action = screen.getByTestId('b-action');
    expect(action.props.accessibilityRole).toBe('button');
    expect(action.props.accessibilityLabel).toBe('업데이트, 새 버전 0.1.29');
    expect(screen.queryByText('닫기')).toBeNull();
    expect(screen.queryByText('나중에')).toBeNull();
    fireEvent.press(action);
    expect(onPress).toHaveBeenCalledTimes(1);
    // 누르는 면은 44pt 이상(보이는 38 + 위아래 여유).
    const flat = StyleSheet.flatten(action.props.style);
    expect(Number(flat.minHeight) + action.props.hitSlop.top + action.props.hitSlop.bottom).toBe(TOUCH_TARGET);
  });
});

describe('시트', () => {
  it('TestFlight 판: 안내 문장과 [TestFlight 열기] 가 itms-beta:// 를 연다', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    render(<AppUpdateSheet offer={TF} onClose={jest.fn()} />);
    expect(screen.getByText('새 버전 0.1.29')).toBeTruthy();
    expect(screen.getByText('TestFlight 앱에서 업데이트를 눌러 주세요.')).toBeTruthy();
    fireEvent.press(screen.getByText('TestFlight 열기'));
    expect(open).toHaveBeenCalledWith('itms-beta://');
  });

  it('스토어 판: 스토어 주소를 연다(자리표시 상수)', () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    render(<AppUpdateSheet offer={STORE} onClose={jest.fn()} />);
    fireEvent.press(screen.getByText('App Store 열기'));
    expect(open).toHaveBeenCalledWith(updateDestination(STORE).url);
    expect(screen.queryByText('TestFlight 열기')).toBeNull();
  });

  it('열지 못하면 이유와 다음 행동을 단추 아래에서 말하고, 소리로도 말한다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => undefined);
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('nope'));
    render(<AppUpdateSheet offer={TF} onClose={jest.fn()} />);
    expect(screen.queryByTestId('app-update-sheet-failure')).toBeNull();
    fireEvent.press(screen.getByText('TestFlight 열기'));
    await waitFor(() => expect(screen.getByTestId('app-update-sheet-failure')).toBeTruthy());
    expect(screen.getByTestId('app-update-sheet-failure').props.children).toContain('직접 열어 주세요');
    expect(say).toHaveBeenCalledWith(expect.stringContaining('직접 열어 주세요'));
  });

  it('할 일은 폭 가득한 공용 단추 하나다 (확정 시안 A)', () => {
    render(<AppUpdateSheet offer={TF} onClose={jest.fn()} />);
    expect(screen.UNSAFE_getAllByType(PrimaryButton)).toHaveLength(1);
    const open = screen.getByTestId('app-update-open');
    expect(within(open).getByText('TestFlight 열기')).toBeTruthy();
    expect(open.props.accessibilityRole).toBe('button');
    expect(StyleSheet.flatten(open.props.style).minHeight).toBe(BUTTON.largeHeight);
  });

  it('단추는 시트를 닫지 않는다 — 다른 앱으로 넘어갔다 돌아와도 안내가 남아 있다', async () => {
    jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const onClose = jest.fn();
    render(<AppUpdateSheet offer={TF} onClose={onClose} />);
    fireEvent.press(screen.getByTestId('app-update-open'));
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(onClose).not.toHaveBeenCalled();
  });
});

const closed = jest.fn();
beforeEach(() => closed.mockReset());

describeCloseContract({
  name: 'AppUpdateSheet',
  open: () => {
    render(<AppUpdateSheet offer={TF} onClose={closed} />);
  },
  closedCount: () => closed.mock.calls.length,
  closeTestID: 'app-update-close',
  closeLabel: '업데이트 안내 닫기',
  scrimTestID: 'app-update-sheet-backdrop',
  scrimLabel: '업데이트 안내 닫기',
});
