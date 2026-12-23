import { describe, expect, it } from 'vitest';
import { argumentsOfMessage, createDeferredMessageService } from './deferred';
import { argumentSpecs, loadMessageCatalog, messageKeys, SAFE_MESSAGE, type MessageDiagnostic } from './index';

// That neither a catalog nor the argument table is linked in is measured on the shipped bundle: clients/web gate:boot-bundle.
describe('message service with no dictionary linked in (#8029)', () => {
  it.each(['ko-KR', 'en-US'] as const)('reads the same arguments from every %s message as the generated table', async locale => {
    const catalog = await loadMessageCatalog(locale);
    expect(messageKeys.length).toBeGreaterThan(5_000);
    for (const key of messageKeys) {
      const table: Readonly<Record<string, string>> = argumentSpecs[key];
      const read = argumentsOfMessage(catalog[key]);
      expect(Object.keys(read).sort(), key).toEqual(Object.keys(table).sort());
      // A bare `{name}` does not say its kind; every other element must agree with the table.
      for (const [name, kind] of Object.entries(read)) if (kind !== 'value') expect(kind, key).toBe(table[name]);
    }
  });

  it('formats the loaded language and refuses wrong arguments like the bundled service', async () => {
    const service = createDeferredMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(service.formatMessage('common.members.count', { count: 3 })).toBe('3명');
    // @ts-expect-error Wrong numeric type.
    expect(service.formatMessage('common.members.count', { count: '3' })).toBe(SAFE_MESSAGE);
    // @ts-expect-error Missing argument.
    expect(service.formatMessage('common.invitation.received')).toBe(SAFE_MESSAGE);
    // @ts-expect-error Extra argument.
    expect(service.formatMessage('settings.profile.languageLabel', { extra: 'x' })).toBe(SAFE_MESSAGE);
    // @ts-expect-error A bare argument still takes only text, numbers and dates.
    expect(service.formatMessage('common.invitation.received', { actorName: { toString: () => 'x' } })).toBe(SAFE_MESSAGE);
  });

  it('reports a key it cannot find as missing until English is there, then as unknown', async () => {
    const english = await loadMessageCatalog('en-US');
    const seen: MessageDiagnostic[] = [];
    const onDiagnostic = (diagnostic: MessageDiagnostic) => seen.push(diagnostic);
    const alone = createDeferredMessageService({ messageLocale: 'ko-KR', catalog: {}, onDiagnostic });
    expect(alone.formatMessage('settings.profile.languageLabel')).toBe(SAFE_MESSAGE);
    expect(seen).toEqual([{ code: 'missing-message' }]);
    seen.length = 0;
    const backed = createDeferredMessageService({ messageLocale: 'ko-KR', catalog: {}, fallbackCatalog: english, onDiagnostic });
    expect(backed.formatMessage('settings.profile.languageLabel')).toBe('Language');
    expect(seen).toEqual([{ code: 'missing-message', key: 'settings.profile.languageLabel' }]);
    seen.length = 0;
    // @ts-expect-error Not a registered key.
    expect(backed.formatMessage('toString')).toBe(SAFE_MESSAGE);
    expect(seen).toEqual([{ code: 'unknown-key' }]);
  });
});
