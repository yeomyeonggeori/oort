import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createMessageService, loadMessageCatalog, messageKeys, SAFE_MESSAGE,
  type MessageDiagnostic, type MessageService, type MessageCatalog, type MessageArgs,
} from './index';

describe('ADR-0213 compiled message service', () => {
  it('loads both nonempty catalogs and renders real ko/en copy and plural boundaries', async () => {
    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    const en = createMessageService({ messageLocale: 'en-US' });
    expect(messageKeys.length).toBeGreaterThan(0);
    expect(new Set(messageKeys).size).toBe(messageKeys.length);
    expect(messageKeys).toContain('desktop.menu.edit');
    for (const locale of ['en-US', 'ko-KR'] as const) {
      expect(Object.keys(await loadMessageCatalog(locale)).sort()).toEqual([...messageKeys].sort());
    }
    expect(ko.formatMessage('settings.profile.languageLabel')).toBe('언어');
    expect(en.formatMessage('settings.profile.languageLabel')).toBe('Language');
    expect(ko.formatMessage('settings.profile.languageCurrent', { languageName: 'English' })).toBe('현재 언어: English');
    for (const count of [0, 1, 2, 1.5, 1_000_000]) {
      const number = new Intl.NumberFormat('en-US').format(count);
      expect(en.formatMessage('common.members.count', { count })).toBe(`${number} ${count === 1 ? 'member' : 'members'}`);
      expect(ko.formatMessage('common.members.count', { count })).toBe(`${number}명`);
    }
  });

  it('keeps user values literal without interpreting HTML, ICU or Korean particles', async () => {
    const actorName = '<b>{count, plural, other {secret}}</b>';
    for (const locale of ['en-US', 'ko-KR'] as const) {
      const service = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
      expect(service.formatMessage('common.invitation.received', { actorName })).toBe(
        locale === 'en-US' ? `${actorName} invited you.` : `${actorName} 님이 초대했어요.`,
      );
    }
  });

  it('falls through missing, blank and broken selected ASTs to English', () => {
    const key = 'settings.profile.languageLabel';
    const cases: MessageCatalog[] = [
      {}, { [key]: [] }, { [key]: [{ type: 0, value: '  ' }] },
      { [key]: [{ type: 1, value: 'missingValue' }] },
    ];
    for (const catalog of cases) {
      const diagnostics: MessageDiagnostic[] = [];
      const service = createMessageService({ messageLocale: 'ko-KR', catalog, onDiagnostic: d => diagnostics.push(d) });
      expect(service.formatMessage(key)).toBe('Language');
      expect(diagnostics.length).toBeGreaterThan(0);
    }
    expect(createMessageService({ messageLocale: 'ja-JP' }).formatMessage(key)).toBe('Language');
  });

  it('uses a catalog-independent safe message and redacts diagnostics for invalid runtime calls', () => {
    const diagnostics: MessageDiagnostic[] = [];
    const service = createMessageService({ messageLocale: 'ko-KR', catalog: {}, fallbackCatalog: {}, onDiagnostic: d => diagnostics.push(d) });
    expect(service.formatMessage('settings.profile.languageLabel')).toBe(SAFE_MESSAGE);
    // These calls represent stale/untyped adapters; they must also be safe in production.
    // @ts-expect-error Unknown IDs are compile errors, including prototype names.
    expect(service.formatMessage('private.secret')).toBe(SAFE_MESSAGE);
    // @ts-expect-error Prototype names are not registered keys.
    expect(service.formatMessage('toString')).toBe(SAFE_MESSAGE);
    // @ts-expect-error Missing semantic argument.
    expect(service.formatMessage('common.members.count')).toBe(SAFE_MESSAGE);
    // @ts-expect-error Wrong numeric type; the private value must not reach diagnostics.
    expect(service.formatMessage('common.members.count', { count: 'private-value' })).toBe(SAFE_MESSAGE);
    expect(service.formatMessage('common.members.count', { count: NaN })).toBe(SAFE_MESSAGE);
    expect(service.formatMessage('common.members.count', { count: Infinity })).toBe(SAFE_MESSAGE);
    // @ts-expect-error Extra arguments cannot be reused as another template.
    expect(service.formatMessage('settings.profile.languageLabel', { secret: 'private-value' })).toBe(SAFE_MESSAGE);
    expect(JSON.stringify(diagnostics)).not.toMatch(/private|value|Error|stack/);
    expect(diagnostics).toContainEqual({ code: 'unknown-key' });
    expect(diagnostics).toContainEqual({ code: 'invalid-arguments', key: 'common.members.count' });
  });

  it('survives a throwing diagnostic observer and discards old service formatter caches', async () => {
    const broken = createMessageService({ messageLocale: 'ko-KR', fallbackCatalog: {}, onDiagnostic: () => { throw new Error('private observer error'); } });
    expect(broken.formatMessage('settings.profile.languageLabel')).toBe(SAFE_MESSAGE);
    const first = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    const next = createMessageService({ messageLocale: 'en-US' });
    expect(next.formatMessage('settings.profile.languageLabel')).toBe('Language');
    expect(first.formatMessage('settings.profile.languageLabel')).toBe('언어');
  });

  it('fails safely when the host has not initialized Intl.PluralRules (not Hermes execution evidence)', () => {
    const missing = vi.spyOn(Intl, 'PluralRules').mockImplementation(() => { throw new Error('host Intl missing'); });
    try {
      const service = createMessageService({ messageLocale: 'en-US' });
      expect(service.formatMessage('common.members.count', { count: 2 })).toBe(SAFE_MESSAGE);
      expect(service.formatMessage('settings.profile.languageLabel')).toBe('Language');
    } finally { missing.mockRestore(); }
  });

  it('exposes typed public keys and required semantic arguments', () => {
    expectTypeOf<MessageArgs['common.members.count']>().toEqualTypeOf<{ count: number }>();
    expectTypeOf<MessageArgs['common.invitation.received']>().toEqualTypeOf<{ actorName: string }>();
    const checkTypes = (service: MessageService) => {
      service.formatMessage('common.members.count', { count: 1 });
      // @ts-expect-error Required values reject extra fields.
      service.formatMessage('common.members.count', { count: 1, extra: true });
      // @ts-expect-error Wrong argument name.
      service.formatMessage('common.invitation.received', { name: 'Alex' });
      // @ts-expect-error Parameter-free message rejects arbitrary values.
      service.formatMessage('settings.profile.languageLabel', { count: 1 });
    };
    expectTypeOf(checkTypes).toBeFunction();
  });

  it('formats huddleSurface.shortcut.resetNotice with singular/plural agreement across shipped and draft locales (#6468)', async () => {
    const en = createMessageService({ messageLocale: 'en-US' });
    expect(en.formatMessage('huddleSurface.shortcut.resetNotice', { count: 1, names: 'Open inbox' }))
      .toBe('Open inbox was reset to its default because it overlapped a huddle shortcut.');
    expect(en.formatMessage('huddleSurface.shortcut.resetNotice', { count: 2, names: 'Open settings, Open inbox' }))
      .toBe('Open settings, Open inbox were reset to their defaults because they overlapped a huddle shortcut.');

    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(ko.formatMessage('huddleSurface.shortcut.resetNotice', { count: 1, names: '인박스 열기' }))
      .toBe('허들 단축키와 겹치던 인박스 열기 단축키를 기본 키로 되돌렸어요.');

    const es = createMessageService({ messageLocale: 'es-419', catalog: await loadMessageCatalog('es-419') });
    expect(es.formatMessage('huddleSurface.shortcut.resetNotice', { count: 1, names: 'A' }))
      .toContain('Se restableció la combinación predeterminada de A');
    expect(es.formatMessage('huddleSurface.shortcut.resetNotice', { count: 2, names: 'A, B' }))
      .toContain('Se restablecieron las combinaciones predeterminadas de A, B');

    const fr = createMessageService({ messageLocale: 'fr-FR', catalog: await loadMessageCatalog('fr-FR') });
    expect(fr.formatMessage('huddleSurface.shortcut.resetNotice', { count: 1, names: 'A' }))
      .toBe('Raccourci réinitialisé par défaut suite à un conflit avec un raccourci du huddle : A.');
    expect(fr.formatMessage('huddleSurface.shortcut.resetNotice', { count: 2, names: 'A, B' }))
      .toBe('Raccourcis réinitialisés par défaut suite à un conflit avec un raccourci du huddle : A, B.');

    for (const locale of ['ja-JP', 'zh-Hans', 'zh-Hant'] as const) {
      const service = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
      const single = service.formatMessage('huddleSurface.shortcut.resetNotice', { count: 1, names: 'A' });
      const plural = service.formatMessage('huddleSurface.shortcut.resetNotice', { count: 2, names: 'A, B' });
      expect(single).toContain('A');
      expect(plural).toContain('A, B');
    }
  });

  it('ships huddles.control.rechecking and all 11 app.shortcut.* names across all 7 locales without Hangul leaks (#6545)', async () => {
    const shortcutKeys = [
      'app.shortcut.openQuickSwitcher',
      'app.shortcut.openNewDm',
      'app.shortcut.openSettings',
      'app.shortcut.openInbox',
      'app.shortcut.toggleSidebar',
      'app.shortcut.moveUnreadChannel',
      'app.shortcut.openShortcutHelp',
      'app.shortcut.primaryAction',
      'app.shortcut.huddleToggle',
      'app.shortcut.huddleMute',
      'app.shortcut.rowActions',
    ] as const;

    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(ko.formatMessage('huddles.control.rechecking')).toBe('허들 다시 확인 중');
    expect(ko.formatMessage('app.shortcut.openInbox')).toBe('인박스 열기');
    expect(ko.formatMessage('app.shortcut.openSettings')).toBe('설정 열기');

    const en = createMessageService({ messageLocale: 'en-US' });
    expect(en.formatMessage('huddles.control.rechecking')).toBe('Checking huddle again');
    expect(en.formatMessage('app.shortcut.openInbox')).toBe('Open inbox');
    expect(en.formatMessage('app.shortcut.openSettings')).toBe('Open settings');

    for (const locale of ['en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const) {
      const catalog = await loadMessageCatalog(locale);
      const service = createMessageService({ messageLocale: locale, catalog });
      expect(Object.hasOwn(catalog, 'huddles.control.rechecking')).toBe(true);
      expect(service.formatMessage('huddles.control.rechecking')).not.toMatch(/[가-힣]/);
      for (const key of shortcutKeys) {
        expect(Object.hasOwn(catalog, key)).toBe(true);
        const value = service.formatMessage(key);
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toMatch(/[가-힣]/);
      }
    }
  });

  it('ships all #6608 shortcut help, settings, and terminal keys across all 7 locales without Hangul leaks', async () => {
    const plainKeys = [
      'app.shortcutHelp.title',
      'app.shortcutHelp.search',
      'app.shortcutHelp.change',
      'app.shortcutGroup.navigation',
      'app.shortcutGroup.actions',
      'app.shortcutGroup.rows',
      'settings.shortcuts.title',
      'settings.shortcuts.introDesktop',
      'settings.shortcuts.introWeb',
      'settings.shortcuts.searchPlaceholder',
      'settings.shortcuts.searchLabel',
      'settings.shortcuts.resetAll',
      'settings.shortcuts.storageFailed',
      'settings.shortcuts.empty',
      'settings.shortcuts.groupWorkspaceTerminal',
      'settings.shortcuts.groupWorkspaceTerminalDescDesktop',
      'settings.shortcuts.groupWorkspaceTerminalDescWeb',
      'settings.shortcuts.statusDesktopOnlyFixed',
      'settings.shortcuts.statusFixed',
      'settings.shortcuts.statusCustomized',
      'settings.shortcuts.statusDefault',
      'settings.shortcuts.capturePrompt',
      'settings.shortcuts.change',
      'settings.shortcuts.cancel',
      'settings.shortcuts.reset',
      'settings.shortcuts.swap',
      'settings.shortcuts.sidebarTerminalNote',
      'settings.terminal.sectionTitle',
      'settings.terminal.shortcutsTitle',
      'settings.terminal.shortcutsDescDesktop',
      'settings.terminal.shortcutsDescWeb',
      'settings.terminal.bindingToggleDock',
      'settings.terminal.bindingToggleSidebar',
    ] as const;

    const ko = createMessageService({ messageLocale: 'ko-KR', catalog: await loadMessageCatalog('ko-KR') });
    expect(ko.formatMessage('app.shortcutHelp.title')).toBe('키보드 단축키');
    expect(ko.formatMessage('settings.shortcuts.title')).toBe('단축키');
    expect(ko.formatMessage('settings.shortcuts.resetAll')).toBe('모두 초기화');

    for (const locale of ['en-US', 'ja-JP', 'zh-Hans', 'zh-Hant', 'es-419', 'fr-FR'] as const) {
      const catalog = await loadMessageCatalog(locale);
      const service = createMessageService({ messageLocale: locale, catalog });
      for (const key of plainKeys) {
        expect(Object.hasOwn(catalog, key), `${locale} missing ${key}`).toBe(true);
        const value = service.formatMessage(key);
        expect(value.trim().length, `${locale} blank ${key}`).toBeGreaterThan(0);
        expect(value, `${locale} hangul in ${key}`).not.toMatch(/[가-힣]/);
      }
      expect(Object.hasOwn(catalog, 'app.shortcutHelp.reopenHint'), `${locale} missing reopenHint`).toBe(true);
      expect(service.formatMessage('app.shortcutHelp.reopenHint', { key: '?' })).not.toMatch(/[가-힣]/);
    }
  });
});
