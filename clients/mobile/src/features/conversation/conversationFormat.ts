import {createMessageService} from '@momo/core/i18n/service';
import {catalog as koreanCatalog} from '@momo/core/i18n/generated/ko-KR';

/** Compatibility formatter for pure helpers whose existing tests call them without a locale. */
export const koreanConversationFormat = createMessageService({
  messageLocale: 'ko-KR',
  catalog: koreanCatalog,
}).formatMessage;
