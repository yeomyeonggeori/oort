import type { MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { buildLocaleService, type LocaleService, type LocaleServiceContext } from './localeRuntime';
import { buildMessageService, type ArgumentKind } from './messageRuntime';
import type { MessageCatalog, MessageService, MessageServiceOptions } from './types';

// The same services with **no dictionary linked in** (#8029). The web loads the chosen language as its own chunk, so
// its first bundle must not carry English and the argument table too. What changes for a caller:
//
//   - `catalog` is the only source of text. `fallbackCatalog` has no default: pass English when it is loaded.
//   - Arguments are checked against the loaded message itself. The generator already refuses catalogs whose argument
//     names differ, so the message says the same names the generated table does (`deferred.test.ts` compares them all).
//   - A key that is in no loaded catalog reports `missing-message` while English is absent (it may still be there)
//     and `unknown-key` once English is present.
//
// Never import `service.ts`, `context.ts` or the `i18n` barrel's value exports of those two from here.

/** `TYPE` of the ICU parser. The core may not import it (purity gate), so the web's `standaloneLocale.test.ts` pins these. */
export const ELEMENT = { argument: 1, number: 2, date: 3, time: 4, select: 5, plural: 6 } as const;

/** The argument names and kinds one compiled message takes. */
export function argumentsOfMessage(message: readonly MessageFormatElement[]): Readonly<Record<string, ArgumentKind>> {
  const kinds: Record<string, ArgumentKind> = Object.create(null);
  const visit = (elements: readonly MessageFormatElement[]) => {
    for (const element of elements) {
      const type: number = element.type;
      const kind: ArgumentKind | undefined = type === ELEMENT.argument ? 'value'
        : type === ELEMENT.select ? 'string'
          : type === ELEMENT.date || type === ELEMENT.time ? 'date'
            : type === ELEMENT.number || type === ELEMENT.plural ? 'number' : undefined;
      if (!kind) continue;
      const { value: name } = element as { value: string };
      if (!kinds[name] || kinds[name] === 'value') kinds[name] = kind;
      if ('options' in element) for (const option of Object.values(element.options)) visit(option.value);
    }
  };
  visit(message);
  return kinds;
}

const EMPTY: MessageCatalog = {};
const has = (catalog: MessageCatalog, key: string) => Object.hasOwn(catalog, key) && Array.isArray(catalog[key]);

export function createDeferredMessageService(options: MessageServiceOptions): MessageService {
  const fallback = options.fallbackCatalog ?? EMPTY;
  const selected = options.catalog ?? EMPTY;
  const known = new Map<string, Readonly<Record<string, ArgumentKind>>>();
  const reported = options.fallbackCatalog ? 'unknown-key' : 'missing-message';
  return buildMessageService({
    ...options,
    catalog: selected,
    onDiagnostic: diagnostic => options.onDiagnostic?.(
      diagnostic.code === 'unknown-key' ? { code: reported } : diagnostic),
  }, fallback, key => {
    let specs = known.get(key);
    if (!specs) {
      const catalog = has(selected, key) ? selected : has(fallback, key) ? fallback : undefined;
      if (!catalog) return undefined;
      specs = argumentsOfMessage(catalog[key]);
      known.set(key, specs);
    }
    return specs;
  });
}

export function createDeferredLocaleService(initial: LocaleServiceContext): LocaleService {
  return buildLocaleService(initial, createDeferredMessageService);
}
