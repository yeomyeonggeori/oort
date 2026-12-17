import { describe, expect, it } from 'vitest';
import { createIntl, createIntlCache } from '@formatjs/intl';
import { COMPLETE_LOCALES, DRAFT_LOCALES, GENERATED_HEADER, compileCatalogs, generate } from './tooling/generate.mjs';
import {
  fixture, generatedFileExists, listGeneratedDir, productFeatures, readGeneratedFile, removeFeature, removeLocale,
  tamperGenerated, writeFeature, writeGeneratedFile,
} from './tooling/fixtures.mjs';
import { createMessageService } from './service';
import { loadMessageCatalog } from './catalogs';
import { argumentSpecs, messageKeys } from './generated/messages';
import { supportedLocales } from './locale';
import type { MessageDiagnostic } from './types';

const ENTRY_FILES = [
  ...COMPLETE_LOCALES.map(locale => `${locale}.ts`),
  ...DRAFT_LOCALES.map(locale => `${locale}.ts`),
  'messages.ts',
];

describe('ICU catalog generation and sabotage fixtures', () => {
  it('reproduces committed AST, keys and argument types without a diff', async () => {
    expect(() => generate({ check: true })).not.toThrow();
    const output = generate({ check: true });
    const features = productFeatures('en-US')!.map(f => f.slice(0, -5)).sort((a, b) => a.localeCompare(b, 'en'));
    const expectedFiles = [
      ...ENTRY_FILES,
      ...[...COMPLETE_LOCALES, ...DRAFT_LOCALES].flatMap(locale => features.map(feature => `${locale}/${feature}.ts`)),
      ...features.map(feature => `messages/${feature}.ts`),
    ];
    expect(Object.keys(output)).toEqual(expectedFiles);
    expect(output['en-US.ts']).not.toMatch(/location|parse\(/);
    expect(output['en-US/common.ts']).not.toMatch(/location|parse\(/);

    // Runtime entrypoints preserve exact key order, argument specs, and 7-locale AST parity.
    const compiled = compileCatalogs();
    expect([...messageKeys]).toEqual(Object.keys(compiled.args));
    expect(argumentSpecs).toEqual(compiled.args);
    expect(messageKeys.indexOf('huddles.control.rechecking')).toBeLessThan(
      messageKeys.indexOf('huddleSurface.shortcut.resetNotice'),
    );
    for (const locale of supportedLocales) {
      const loaded = await loadMessageCatalog(locale);
      expect(Object.keys(loaded)).toEqual(Object.keys(compiled.catalogs[locale]));
      expect(loaded).toEqual(compiled.catalogs[locale]);
    }
  });

  it('rejects duplicate JSON keys before JSON.parse can overwrite them', () => {
    fixture((root, write) => {
      write('en-US', '{"sample.surface.label":"First","sample.surface.label":"Last"}');
      expect(() => compileCatalogs(root)).toThrow(/duplicate key/);
    });
  });

  it('rejects missing keys, empty catalogs, blank values and invalid key namespaces', () => {
    fixture((root, write) => {
      const cases: Record<string, string>[] = [
        { 'sample.surface.extra': 'Extra' }, {}, { 'sample.surface.label': ' \n ' },
        { 'wrong.surface.label': 'Sample' }, { 'sample.label': 'Sample' },
      ];
      for (const source of cases) {
        write('en-US', source);
        expect(() => compileCatalogs(root)).toThrow();
      }
    });
  });

  it('rejects invalid ICU, plural without other, and unapproved rich text', () => {
    fixture((root, write) => {
      for (const source of ['{count, plural, one {one}}', '{unclosed', '<b>Unsafe</b>', '{bad_name}']) {
        write('en-US', { 'sample.surface.label': source });
        expect(() => compileCatalogs(root)).toThrow();
      }
    });
  });

  it('rejects renamed and incompatible arguments including nested branch arguments', () => {
    fixture((root, write) => {
      for (const [en, ko] of [
        ['Hello {actorName}', '안녕 {name}'],
        ['{count, number}', '{count, date}'],
        ['{count, plural, other {{actorName}}}', '{count, number}'],
        ['{count, number} {count, date}', '{count}'],
      ]) {
        write('en-US', { 'sample.surface.label': en });
        write('ko-KR', { 'sample.surface.label': ko });
        expect(() => compileCatalogs(root)).toThrow(/argument|conflicting/);
      }
    });
  });

  it('infers numeric bare placeholders across languages and traverses select/date/ordinal branches', () => {
    fixture((root, write) => {
      write('en-US', { 'sample.surface.label': '{mode, select, full {{count, selectordinal, one {#st} other {#th}} {at, date}} other {{actorName}}}' });
      write('ko-KR', { 'sample.surface.label': '{mode, select, full {{count} {at, time}} other {{actorName}}}' });
      expect(compileCatalogs(root).args['sample.surface.label']).toEqual({ actorName: 'string', at: 'date', count: 'number', mode: 'string' });
      // Valid semantic names must not inherit Object.prototype and corrupt generated TypeScript.
      for (const locale of ['en-US', 'ko-KR']) {
        write(locale, { 'sample.surface.label': '{constructor} {toString} {hasOwnProperty}' });
      }
      expect(compileCatalogs(root).args['sample.surface.label']).toEqual({ constructor: 'string', hasOwnProperty: 'string', toString: 'string' });
      const generated = generate({ catalogRoot: root, outputRoot: `${root}/generated` });
      expect(generated['messages/sample.ts']).toContain('constructor: string; hasOwnProperty: string; toString: string');
      expect(generated['messages/sample.ts']).not.toContain('[native code]');
    });
  });

  it('detects a stale generated AST in an isolated output directory', () => {
    fixture((root) => {
      const outputRoot = `${root}/generated`;
      generate({ catalogRoot: root, outputRoot });
      tamperGenerated(outputRoot);
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).toThrow(/Stale generated/);
    });
  });

  it('keeps shared entrypoints unchanged on existing feature edits and rejects stale removed fragments (#7612)', () => {
    fixture((root) => {
      const outputRoot = `${root}/generated`;
      writeFeature(root, 'en-US', 'alpha.json', { 'alpha.surface.title': 'Alpha' });
      writeFeature(root, 'ko-KR', 'alpha.json', { 'alpha.surface.title': '알파' });
      writeFeature(root, 'en-US', 'beta.json', { 'beta.surface.title': 'Beta' });
      writeFeature(root, 'ko-KR', 'beta.json', { 'beta.surface.title': '베타' });
      for (const locale of DRAFT_LOCALES) {
        writeFeature(root, locale, 'alpha.json', {});
        writeFeature(root, locale, 'beta.json', {});
      }

      const before = generate({ catalogRoot: root, outputRoot });

      // Editing an existing feature only updates that feature's generated fragments.
      writeFeature(root, 'en-US', 'alpha.json', {
        'alpha.surface.title': 'Alpha updated',
        'alpha.surface.count': '{count, plural, one {# item} other {# items}}',
      });
      writeFeature(root, 'ko-KR', 'alpha.json', {
        'alpha.surface.title': '알파 수정',
        'alpha.surface.count': '항목 {count}개',
      });
      const after = generate({ catalogRoot: root, outputRoot });

      for (const entry of ENTRY_FILES) {
        expect(after[entry], entry).toBe(before[entry]);
      }
      for (const locale of [...COMPLETE_LOCALES, ...DRAFT_LOCALES]) {
        expect(after[`${locale}/beta.ts`], `${locale}/beta.ts`).toBe(before[`${locale}/beta.ts`]);
      }
      expect(after['messages/beta.ts']).toBe(before['messages/beta.ts']);
      expect(after['en-US/alpha.ts']).not.toBe(before['en-US/alpha.ts']);
      expect(after['ko-KR/alpha.ts']).not.toBe(before['ko-KR/alpha.ts']);
      expect(after['messages/alpha.ts']).not.toBe(before['messages/alpha.ts']);
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).not.toThrow();

      // Leftover removed fragments owned by the generator must fail --check and be pruned by generate().
      writeGeneratedFile(outputRoot, 'en-US/removed.ts', `${GENERATED_HEADER}\n// leftover\n`);
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).toThrow(/unexpected fragment.*en-US\/removed\.ts/);
      writeGeneratedFile(outputRoot, 'messages/removed.ts', `${GENERATED_HEADER}\n// leftover\n`);
      generate({ catalogRoot: root, outputRoot });
      expect(generatedFileExists(outputRoot, 'en-US/removed.ts')).toBe(false);
      expect(generatedFileExists(outputRoot, 'messages/removed.ts')).toBe(false);
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).not.toThrow();
    });
  });

  it('prunes only generator-owned feature fragments and preserves unrelated files inside outputRoot (#7612)', () => {
    fixture((root) => {
      const outputRoot = `${root}/generated`;
      const allLocales = [...COMPLETE_LOCALES, ...DRAFT_LOCALES];
      writeFeature(root, 'en-US', 'alpha.json', { 'alpha.surface.title': 'Alpha' });
      writeFeature(root, 'ko-KR', 'alpha.json', { 'alpha.surface.title': '알파' });
      writeFeature(root, 'en-US', 'beta.json', { 'beta.surface.title': 'Beta' });
      writeFeature(root, 'ko-KR', 'beta.json', { 'beta.surface.title': '베타' });
      for (const locale of DRAFT_LOCALES) {
        writeFeature(root, locale, 'alpha.json', {});
        writeFeature(root, locale, 'beta.json', {});
      }
      generate({ catalogRoot: root, outputRoot });

      // Unrelated files inside outputRoot (non-fragment paths, unknown folders, or .ts files without generator header).
      const unrelatedFiles: Record<string, string> = {
        'notes.md': 'local memo\n',
        'en-US/notes.md': 'locale memo\n',
        'en-US/scratch.ts': 'export const scratch = "keep";\n',
        'messages/scratch.ts': 'export const scratch = "keep";\n',
        'backup/alpha.ts': `${GENERATED_HEADER}\nexport const backup = true;\n`,
        'extra.ts': `${GENERATED_HEADER}\nexport const top = true;\n`,
      };
      for (const [relPath, content] of Object.entries(unrelatedFiles)) {
        writeGeneratedFile(outputRoot, relPath, content);
      }

      // --check ignores unknown/unowned files inside outputRoot.
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).not.toThrow();

      // Removing beta leaves owned beta.ts fragments, which must fail --check and be pruned on generate().
      const ownedBetaContent = readGeneratedFile(outputRoot, 'en-US/beta.ts');
      for (const locale of allLocales) {
        removeFeature(root, locale, 'beta.json');
      }
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).toThrow(/Stale generated/);

      generate({ catalogRoot: root, outputRoot });
      for (const dir of [...allLocales, 'messages']) {
        expect(generatedFileExists(outputRoot, `${dir}/beta.ts`), `${dir}/beta.ts`).toBe(false);
      }
      for (const [relPath, content] of Object.entries(unrelatedFiles)) {
        expect(generatedFileExists(outputRoot, relPath), relPath).toBe(true);
        expect(readGeneratedFile(outputRoot, relPath), relPath).toBe(content);
      }
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).not.toThrow();

      // Reintroducing only an owned leftover fragment must fail --check as unexpected fragment, while unrelated files stay untouched.
      writeGeneratedFile(outputRoot, 'en-US/beta.ts', ownedBetaContent);
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).toThrow(/unexpected fragment.*en-US\/beta\.ts/);
      generate({ catalogRoot: root, outputRoot });
      expect(generatedFileExists(outputRoot, 'en-US/beta.ts')).toBe(false);
      for (const [relPath, content] of Object.entries(unrelatedFiles)) {
        expect(generatedFileExists(outputRoot, relPath), relPath).toBe(true);
        expect(readGeneratedFile(outputRoot, relPath), relPath).toBe(content);
      }
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).not.toThrow();
    });
  });

  it('handles case-only feature rename in a single generate pass and passes --check (#7612)', () => {
    fixture((root) => {
      const outputRoot = `${root}/generated`;
      const allLocales = [...COMPLETE_LOCALES, ...DRAFT_LOCALES];
      writeFeature(root, 'en-US', 'fooBar.json', { 'fooBar.surface.title': 'Foo Bar' });
      writeFeature(root, 'ko-KR', 'fooBar.json', { 'fooBar.surface.title': '푸 바' });
      for (const locale of DRAFT_LOCALES) {
        writeFeature(root, locale, 'fooBar.json', {});
      }
      generate({ catalogRoot: root, outputRoot });
      for (const dir of [...allLocales, 'messages']) {
        expect(listGeneratedDir(outputRoot, dir), dir).toContain('fooBar.ts');
      }

      // Rename feature case-only: fooBar -> foobar across all 7 locales.
      for (const locale of allLocales) {
        removeFeature(root, locale, 'fooBar.json');
      }
      writeFeature(root, 'en-US', 'foobar.json', { 'foobar.surface.title': 'Foobar' });
      writeFeature(root, 'ko-KR', 'foobar.json', { 'foobar.surface.title': '푸바' });
      for (const locale of DRAFT_LOCALES) {
        writeFeature(root, locale, 'foobar.json', {});
      }

      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).toThrow(/Stale generated/);

      // A single generate() pass must recreate the new casing without deleting the newly written fragments.
      generate({ catalogRoot: root, outputRoot });
      expect(() => generate({ catalogRoot: root, outputRoot, check: true })).not.toThrow();
      for (const dir of [...allLocales, 'messages']) {
        const entries = listGeneratedDir(outputRoot, dir);
        expect(entries, dir).toContain('foobar.ts');
        expect(entries, dir).not.toContain('fooBar.ts');
      }
      expect(readGeneratedFile(outputRoot, 'en-US/foobar.ts')).toContain('foobar.surface.title');
      expect(readGeneratedFile(outputRoot, 'messages/foobar.ts')).toContain('foobar.surface.title');
    });
  });
});

describe('seven-language catalog skeleton (#5589, ADR-0213 §2)', () => {
  it('has catalog files for every ADR-0213 language, mirroring the en-US features', () => {
    expect([...COMPLETE_LOCALES, ...DRAFT_LOCALES].sort()).toEqual([...supportedLocales].sort());
    const features = productFeatures('en-US');
    expect(features?.length).toBeGreaterThan(10);
    for (const locale of supportedLocales) expect(productFeatures(locale)).toEqual(features);
  });

  it('shows English for a key a draft language does not have yet, and reports it', async () => {
    for (const locale of DRAFT_LOCALES) {
      const diagnostics: MessageDiagnostic[] = [];
      const catalog = await loadMessageCatalog(locale);
      const service = createMessageService({ messageLocale: locale, catalog, onDiagnostic: entry => diagnostics.push(entry) });
      expect(service.formatMessage('common.members.count', { count: 2 })).toBe('2 members');
      expect(service.formatMessage('settings.profile.languageLabel')).toBe('Language');
      expect(diagnostics).toContainEqual({ code: 'missing-message', key: 'common.members.count' });
    }
  });

  it('uses a draft translation where it exists and English beside it (fixture, not the product catalogs)', () => {
    fixture((root, write) => {
      write('en-US', { 'sample.surface.label': 'Sample', 'sample.surface.other': 'Other' });
      write('ko-KR', { 'sample.surface.label': '예시', 'sample.surface.other': '다른 것' });
      write('fr-FR', { 'sample.surface.label': 'Exemple', 'sample.surface.other': '' });
      const { catalogs } = compileCatalogs(root);
      expect(Object.keys(catalogs['fr-FR'])).toEqual(['sample.surface.label']);
      expect(catalogs['ja-JP']).toEqual({});
    });
  });

  it('rejects a draft key that en-US lacks, renamed arguments, and missing draft files', () => {
    fixture((root, write) => {
      write('fr-FR', { 'sample.surface.extra': 'En trop' });
      expect(() => compileCatalogs(root)).toThrow(/not an en-US key/);
      write('en-US', { 'sample.surface.label': 'Hello {actorName}' });
      write('ko-KR', { 'sample.surface.label': '안녕 {actorName}' });
      write('fr-FR', { 'sample.surface.label': 'Bonjour {name}' });
      expect(() => compileCatalogs(root)).toThrow(/argument names differ/);
      write('fr-FR', { 'sample.surface.label': '{actorName, date}' });
      expect(() => compileCatalogs(root)).toThrow(/conflicting/);
      write('fr-FR', {});
      expect(() => compileCatalogs(root)).not.toThrow();
      writeFeature(root, 'en-US', 'second.json', { 'second.surface.label': 'Second' });
      writeFeature(root, 'ko-KR', 'second.json', { 'second.surface.label': '둘째' });
      expect(() => compileCatalogs(root)).toThrow(/ja-JP: draft catalog files must mirror en-US feature files — add second\.json/);
      for (const locale of DRAFT_LOCALES) writeFeature(root, locale, 'second.json', {});
      expect(() => compileCatalogs(root)).not.toThrow();
      expect(removeLocale(root, 'es-419')).toBe(false);
      expect(() => compileCatalogs(root)).toThrow(/es-419: catalog directory is missing/);
    });
  });

  it('compiles ICU plural (one/many/other), number and date for the drafts with CLDR rules per language', () => {
    fixture((root, write) => {
      const source = (one: string, other: string) => `{count, plural, one {# ${one}} other {# ${other}}} · {total, number} · {at, date, medium}`;
      write('en-US', { 'sample.surface.label': source('message', 'messages') });
      write('ko-KR', { 'sample.surface.label': '메시지 {count}개 · {total, number} · {at, date, medium}' });
      write('fr-FR', { 'sample.surface.label': '{count, plural, one {# message} many {# de messages} other {# messages}} · {total, number} · {at, date, medium}' });
      write('es-419', { 'sample.surface.label': '{count, plural, one {# mensaje} many {# de mensajes} other {# mensajes}} · {total, number} · {at, date, medium}' });
      write('ja-JP', { 'sample.surface.label': 'メッセージ{count}件 · {total, number} · {at, date, medium}' });
      const { catalogs, args } = compileCatalogs(root);
      expect(args['sample.surface.label']).toEqual({ at: 'date', count: 'number', total: 'number' });
      const at = Date.UTC(2026, 10, 9, 3);
      const format = (locale: string, count: number) => createIntl({
        locale, messages: catalogs[locale], timeZone: 'UTC', onError: (error) => { throw error; },
      }, createIntlCache()).formatMessage({ id: 'sample.surface.label' }, { count, total: 12345.5, at });
      expect(format('fr-FR', 1)).toMatch(/^1 message · 12\s345,5 · 9 nov\. 2026$/);
      expect(format('fr-FR', 0)).toMatch(/^0 message /);
      expect(format('fr-FR', 1_000_000)).toMatch(/^1\s000\s000 de messages /);
      expect(format('es-419', 1_000_000)).toMatch(/de mensajes/);
      expect(format('es-419', 2)).toMatch(/^2 mensajes /);
      expect(format('ja-JP', 1)).toBe('メッセージ1件 · 12,345.5 · 2026年11月9日');
    });
  });

  it('ships app.shortcutHelp.empty in all 7 locale catalogs without en-US fallback (#6474)', async () => {
    expect(supportedLocales).toHaveLength(7);
    for (const locale of supportedLocales) {
      const catalog = await loadMessageCatalog(locale);
      const diagnostics: MessageDiagnostic[] = [];
      const service = createMessageService({
        messageLocale: locale,
        catalog,
        onDiagnostic: entry => diagnostics.push(entry),
      });
      expect(catalog['app.shortcutHelp.empty'], locale).toBeDefined();
      expect(service.formatMessage('app.shortcutHelp.empty').trim().length, locale).toBeGreaterThan(0);
      expect(diagnostics, locale).toEqual([]);
    }
  });

  it('ships timeline.workRecord.kindRead beside common.dialogGroup.write and common.action.cancel in all 7 locales without en-US fallback (#7492)', async () => {
    const keys = [
      'timeline.workRecord.kindRead',
      'common.dialogGroup.write',
      'common.action.cancel',
    ] as const;
    expect(supportedLocales).toHaveLength(7);
    for (const locale of supportedLocales) {
      const catalog = await loadMessageCatalog(locale);
      const diagnostics: MessageDiagnostic[] = [];
      const service = createMessageService({
        messageLocale: locale,
        catalog,
        onDiagnostic: entry => diagnostics.push(entry),
      });
      for (const key of keys) {
        expect(catalog[key], `${locale}:${key}`).toBeDefined();
        const formatted = service.formatMessage(key).trim();
        expect(formatted.length, `${locale}:${key}`).toBeGreaterThan(0);
        if (locale !== 'en-US' && key === 'timeline.workRecord.kindRead') {
          expect(formatted, `${locale}:${key}`).not.toBe('Read');
        }
      }
      expect(diagnostics, locale).toEqual([]);
    }
  });
});
