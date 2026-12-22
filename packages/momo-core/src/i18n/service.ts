import { argumentSpecs } from './generated/messages';
import { catalog as english } from './generated/en-US';
import { buildMessageService, type ArgumentKind } from './messageRuntime';
import type { MessageService, MessageServiceOptions } from './types';

export { SAFE_MESSAGE } from './messageRuntime';

const specs: Readonly<Record<string, Readonly<Record<string, ArgumentKind>>>> = argumentSpecs;

/**
 * P0-2 recreates this immutable service on locale/catalog changes, discarding formatter caches.
 * English and the whole argument table are linked in. The web product links `deferred.ts` instead (#8029).
 */
export function createMessageService(options: MessageServiceOptions): MessageService {
  return buildMessageService(options, options.fallbackCatalog ?? english,
    key => Object.hasOwn(specs, key) ? specs[key] : undefined);
}
