import { createIntl, createIntlCache, type IntlShape } from '@formatjs/intl';
import type { MessageKey } from './generated/messages';
import type { MessageCatalog, MessageDiagnostic, MessageService, MessageServiceOptions } from './types';

// The formatter itself, with no catalog and no generated table linked in (#8029). `service.ts` binds it to the
// bundled English (phone, tests); `deferred.ts` binds it to whatever dictionary the web has loaded.

/** Last resort is independent of both catalogs and contains no key or internal error. */
export const SAFE_MESSAGE = 'Content is unavailable. Please try again.';

/** `value` is a bare `{name}`: the catalog alone does not say which primitive it is. */
export type ArgumentKind = 'string' | 'number' | 'date' | 'value';
/** The arguments a registered key takes; undefined for a key nobody registered. */
export type ArgumentLookup = (key: string) => Readonly<Record<string, ArgumentKind>> | undefined;

const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const isDate = (value: unknown) => value instanceof Date && Number.isFinite(value.getTime());

function validArguments(specs: Readonly<Record<string, ArgumentKind>>, values: unknown): values is Record<string, string | number | Date> {
  if (typeof values !== 'object' || values === null || Array.isArray(values)) return false;
  const input = values as Record<string, unknown>;
  if (Object.keys(input).some(name => !Object.hasOwn(specs, name))) return false;
  return Object.entries(specs).every(([name, kind]) => {
    if (!Object.hasOwn(input, name)) return false;
    const value = input[name];
    if (kind === 'string') return typeof value === 'string';
    if (kind === 'number') return isNumber(value);
    if (kind === 'date') return isDate(value) || isNumber(value);
    return typeof value === 'string' || isNumber(value) || isDate(value);
  });
}

export function buildMessageService(
  options: MessageServiceOptions, fallback: MessageCatalog, argumentsOf: ArgumentLookup,
): MessageService {
  const selected = options.catalog ?? (options.messageLocale === 'en-US' ? fallback : {});
  const diagnostic = (code: MessageDiagnostic['code'], key?: MessageKey) => {
    try { options.onDiagnostic?.(key ? { code, key } : { code }); }
    catch { /* A failing observer must not interrupt the safe user message. */ }
  };
  const initialize = (locale: string, messages: MessageCatalog): IntlShape | undefined => {
    try {
      return createIntl({
        locale, messages, timeZone: options.timeZone, defaultLocale: 'en-US', fallbackOnEmptyString: false,
        // FormatJS normally returns source text/IDs after an error. Throw into our fallback instead.
        onError: () => { throw new Error('i18n-format-failed'); },
        onWarn: () => {},
      }, createIntlCache());
    } catch {
      diagnostic('initialization-failed');
      return undefined;
    }
  };
  // Lazy construction also lets an English-only safe path survive a selected-locale failure.
  let selectedIntl: IntlShape | undefined;
  let fallbackIntl: IntlShape | undefined;
  const format = (key: MessageKey, values: Record<string, string | number | Date>): string => {
    const candidates: [string, MessageCatalog, boolean][] = [
      [options.messageLocale, selected, true], ['en-US', fallback, false],
    ];
    for (const [locale, messages, isSelected] of candidates) {
      if (!Object.hasOwn(messages, key) || !Array.isArray(messages[key]) || !messages[key].length) {
        diagnostic('missing-message', key);
        continue;
      }
      try {
        const intl = isSelected
          ? (selectedIntl ??= initialize(options.formatLocale ?? locale, messages))
          : (fallbackIntl ??= initialize(locale, messages));
        if (!intl) continue;
        const result = intl.formatMessage({ id: key }, values);
        if (typeof result === 'string' && result.trim() && result !== key) return result;
      } catch { /* Try English; never return FormatJS's source/error fallback. */ }
      diagnostic('format-failed', key);
    }
    return SAFE_MESSAGE;
  };
  return {
    messageLocale: options.messageLocale,
    formatMessage(key, ...args) {
      const specs = typeof key === 'string' ? argumentsOf(key) : undefined;
      if (!specs) {
        diagnostic('unknown-key');
        return SAFE_MESSAGE;
      }
      const values: unknown = args[0] ?? {};
      if (!validArguments(specs, values)) {
        diagnostic('invalid-arguments', key);
        return SAFE_MESSAGE;
      }
      return format(key, values);
    },
  };
}
