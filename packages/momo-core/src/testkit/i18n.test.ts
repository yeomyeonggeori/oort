import {expect, expectTypeOf, it, vi} from 'vitest';
import {loadMessageCatalog} from '../i18n';
import type {MessageKey} from '../i18n';
import {createMessageCopy} from './i18n';

it('binds typed dictionary keys/arguments and refuses fallback labels without poisoning later calls', async () => {
  const catalog = await loadMessageCatalog('en-US');
  const onDiagnostic = vi.fn();
  const copy = createMessageCopy({messageLocale: 'en-US', catalog, onDiagnostic});
  // Equality by mutual assignability (plus a not-`any` check). expect-type's `toEqualTypeOf` compares the whole key
  // union pair by pair, which grows with the square of the dictionary and stopped tsc at ~3,400 keys (#6174).
  type CopyKey = Parameters<typeof copy>[0];
  expectTypeOf<0 extends 1 & CopyKey ? 'any' : [CopyKey] extends [MessageKey]
    ? [MessageKey] extends [CopyKey] ? 'same' : 'narrower' : 'wider'>().toEqualTypeOf<'same'>();
  expect(copy('common.members.count', {count: 2})).toBe('2 members');
  expect(() => copy('common.members.count', {count: 'bad'} as never)).toThrow(/invalid-arguments/);
  expect(onDiagnostic).toHaveBeenCalledWith({code: 'invalid-arguments', key: 'common.members.count'});
  expect(copy('common.members.count', {count: 1})).toBe('1 member');
  expect(() => copy('toString' as never)).toThrow(/unknown-key/);
  const missing = createMessageCopy({messageLocale: 'ko-KR', catalog: {}});
  expect(() => missing('settings.profile.languageRetry')).toThrow(/missing-message/);
  const broken = createMessageCopy({messageLocale: 'en-US', catalog: {
    ...catalog, 'settings.profile.languageRetry': [{type: 0, value: ' '}],
  }});
  expect(() => broken('settings.profile.languageRetry')).toThrow(/format-failed/);
});
