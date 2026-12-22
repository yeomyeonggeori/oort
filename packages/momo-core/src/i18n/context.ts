import { buildLocaleService, type LocaleService, type LocaleServiceContext } from './localeRuntime';
import { createMessageService } from './service';

export type {
  LocaleService, LocaleServiceContext, DateFormatOptions, NumberFormatOptions, CurrencyFormatOptions,
  DisplaySortOptions, LocaleFormatDiagnostic,
} from './localeRuntime';

/** One context for messages and regional formats with the bundled English behind it; initialize Intl first. */
export function createLocaleService(initial: LocaleServiceContext): LocaleService {
  return buildLocaleService(initial, createMessageService);
}
