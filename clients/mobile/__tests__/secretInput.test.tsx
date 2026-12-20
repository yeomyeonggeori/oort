import {fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';

import {SecretInput} from '../src/design/SecretInput';

it('가린 채 시작하고 보기와 가림을 바꿔도 값은 그대로이며 다시 열면 가린다', () => {
  const field = <SecretInput testID="key" value="fixture" />;
  const input = () => screen.getByTestId('key').props;
  const {unmount} = render(field);
  expect(input().secureTextEntry).toBe(true);
  fireEvent.press(screen.getByRole('button', {name: '키 보기'}));
  expect(input().secureTextEntry).toBe(false);
  expect(input().value).toBe('fixture');
  fireEvent.press(screen.getByRole('button', {name: '키 가리기'}));
  expect(input().secureTextEntry).toBe(true);
  fireEvent.press(screen.getByRole('button', {name: '키 보기'}));
  expect(input().secureTextEntry).toBe(false);
  unmount();
  render(field);
  expect(input().secureTextEntry).toBe(true);
});

it('로그인 칸은 보기 단추 없이 가리고 자동 완성 힌트를 전달한다', () => {
  render(<SecretInput testID="login" revealable={false} textContentType="password" />);
  expect(screen.getByTestId('login').props).toMatchObject({
    secureTextEntry: true,
    textContentType: 'password',
  });
  expect(screen.queryByRole('button')).toBeNull();
});

it('보기 기능을 껐다가 다시 켜도 앞서 보던 값을 드러내지 않는다', () => {
  const {rerender} = render(<SecretInput testID="key" />);
  fireEvent.press(screen.getByRole('button', {name: '키 보기'}));
  rerender(<SecretInput testID="key" revealable={false} />);
  expect(screen.getByTestId('key').props.secureTextEntry).toBe(true);
  rerender(<SecretInput testID="key" />);
  expect(screen.getByTestId('key').props.secureTextEntry).toBe(true);
});
