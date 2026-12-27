import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {act, fireEvent, render, screen, within} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {FixedScheme} from '../src/design/theme';
import {QrScannerSheet} from '../src/features/deviceLink/QrScannerSheet';

// 「네모 안에 비춰요」라고 말하는 화면에는 네모가 있다 (#8126). 네모는 그림일 뿐이고 찍히는 자리는 카메라 전체다.

const HIDDEN = {includeHiddenElements: true} as const;
const camera = jest.requireMock('expo-camera') as {__state: {onMountError: null | ((e: {message: string}) => void); onCameraReady: null | (() => void)}; __reset: () => void};
const show = (props: Partial<React.ComponentProps<typeof QrScannerSheet>> = {}) =>
  render(<FixedScheme scheme="light"><QrScannerSheet onClose={() => {}} onScan={() => {}} {...props} /></FixedScheme>);
const lay = (width: number, height: number) =>
  fireEvent(screen.getByTestId('qr-frame-room', HIDDEN), 'layout', {nativeEvent: {layout: {x: 0, y: 0, width, height}}});
const side = () => {
  const {width, height} = StyleSheet.flatten(screen.getByTestId('qr-frame', HIDDEN).props.style) as {width: number; height: number};
  return [Math.round(width), Math.round(height)];
};

beforeEach(() => camera.__reset());

it('네모는 카메라 폭의 7할이고, 큰 글자로 자리가 낮아지면 그 안으로 줄어든다', () => {
  show();
  lay(402, 666);
  expect(side()).toEqual([281, 281]);
  lay(402, 200);
  expect(side()).toEqual([168, 168]);
});

it('네모는 손도 낭독도 받지 않고, 카메라를 담지도 않는다', () => {
  show();
  lay(402, 666);
  const room = screen.getByTestId('qr-frame-room', HIDDEN);
  expect(room.props).toMatchObject({pointerEvents: 'none', accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants'});
  expect(within(room).queryByTestId('qr-camera-view', HIDDEN)).toBeNull();
  expect(screen.getByTestId('qr-camera-view')).toBeTruthy();
});

it('여는 중의 글은 자리를 차지하지 않는다: 열리는 순간 카메라가 움직이지 않는다', () => {
  show();
  expect(screen.getByTestId('qr-camera-opening')).toHaveTextContent('카메라 여는 중');
  expect(StyleSheet.flatten(screen.getByTestId('qr-camera-opening-room').props.style)).toMatchObject({position: 'absolute'});
  act(() => camera.__state.onCameraReady?.());
  expect(screen.queryByTestId('qr-camera-opening')).toBeNull();
});

it('카메라를 못 열면 네모도, 네모 안에 비추라는 말도 없다. 머리와 주소로 가는 길은 그대로다', () => {
  const onClose = jest.fn();
  show({onClose});
  act(() => camera.__state.onMountError?.({message: 'no camera'}));
  expect(screen.queryByTestId('qr-frame-room', HIDDEN)).toBeNull();
  expect(screen.queryByTestId('qr-scanner-instruction')).toBeNull();
  expect(screen.getByTestId('qr-camera-error')).toHaveTextContent('카메라를 열 수 없어요. 주소로 연결하세요.');
  expect(screen.getByTestId('header-title')).toHaveTextContent('QR 찍기');
  fireEvent.press(screen.getByTestId('header-back'));
  expect(onClose).toHaveBeenCalledTimes(1);
});
