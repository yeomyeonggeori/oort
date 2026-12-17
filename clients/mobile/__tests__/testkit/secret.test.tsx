import {render} from '@testing-library/react-native';
import React from 'react';
import {Text} from 'react-native';
import {copyText} from '../../src/features/conversation/copy';
import {assertSecretMasked, makeFakeSecret, withMockClipboard} from './index';

const secret = makeFakeSecret('fixture');

it('checks masked text, split runs and VoiceOver without printing the secret', () => {
  const view = render(<Text>••••</Text>);
  expect(() => assertSecretMasked(secret)).not.toThrow();
  view.rerender(<Text>{secret.slice(0, 5)}<Text>{secret.slice(5)}</Text></Text>);
  expect(() => assertSecretMasked(secret)).toThrow(/^Secret exposed in rendered output$/);
  view.rerender(<Text accessibilityValue={{text: secret}}>••••</Text>);
  expect(() => assertSecretMasked(secret)).toThrow(/^Secret exposed in rendered output$/);
});

it('checks explicit copies, no writes and an overwritten leak, then restores the mock', async () => {
  const clipboard = jest.requireMock('expo-clipboard');
  const before = clipboard.__box.value;
  const write = clipboard.setStringAsync;
  await withMockClipboard([], () => {});
  await withMockClipboard([secret], () => copyText(secret));
  await expect(withMockClipboard([], () => copyText(secret))).rejects.toThrow(/^Unexpected clipboard writes$/);
  await expect(withMockClipboard(['safe'], async () => {
    await copyText(secret);
    await copyText('safe');
  })).rejects.toThrow(/^Unexpected clipboard writes$/);
  expect(clipboard.__box.value).toBe(before);
  expect(clipboard.setStringAsync).toBe(write);
});
