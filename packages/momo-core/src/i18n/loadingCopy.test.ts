import { expect, it } from 'vitest';
import { createMessageService, loadMessageCatalog, supportedLocales, type CatalogLocale } from './index';

const loadingCopy: Record<CatalogLocale, string> = {
  'ko-KR': '불러오는 중',
  'en-US': 'Loading',
  'ja-JP': '読み込み中',
  'zh-Hans': '正在加载',
  'zh-Hant': '正在載入',
  'es-419': 'Cargando',
  'fr-FR': 'Chargement',
};

it.each(supportedLocales)('X-1b reads the loading status directly in %s', async (messageLocale) => {
  const key = 'common.state.loading';
  const { default: source } = await import(`./catalogs/${messageLocale}/common.json`);
  expect(source[key]).toBe(loadingCopy[messageLocale]);

  const catalog = await loadMessageCatalog(messageLocale);
  expect(Object.hasOwn(catalog, key)).toBe(true);
  const service = createMessageService({ messageLocale, catalog, fallbackCatalog: {} });
  expect(service.formatMessage(key)).toBe(loadingCopy[messageLocale]);
});
