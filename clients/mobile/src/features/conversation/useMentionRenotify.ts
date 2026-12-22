import {
  MentionRenotifyClientStore,
  mentionRenotifyScopeKey,
  type MentionRenotifyInlineNotice,
} from '@momo/core/features/timeline/mentionRenotify';
import {requestMentionRenotify} from '@momo/core/lib/api';
import {apiBase} from '@momo/core/runtime/host';
import {useCallback, useEffect, useSyncExternalStore} from 'react';
import {useOnline} from '../inbox/useOnline';

const store = new MentionRenotifyClientStore();

/** 테스트 격리용. */
export function resetMobileMentionRenotifyStore(): void {
  store.resetAll();
}

export function getMobileMentionRenotifyStore(): MentionRenotifyClientStore {
  return store;
}

function makeRequestId(): string {
  const cryptoGlobal = (globalThis as {crypto?: {randomUUID?: () => string}}).crypto;
  if (cryptoGlobal && typeof cryptoGlobal.randomUUID === 'function') {
    return cryptoGlobal.randomUUID();
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] % 16) + 64;
  bytes[8] = (bytes[8] % 64) + 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function useActiveMobileScope(
  workspaceId: string | undefined,
  memberId: string | undefined,
): string | null {
  const scopeKey =
    workspaceId && memberId
      ? mentionRenotifyScopeKey({
          serverBase: apiBase(),
          workspaceId,
          memberId,
        })
      : null;

  useEffect(() => {
    if (scopeKey !== null) {
      store.activateScope(scopeKey);
    } else {
      store.resetAll();
    }
  }, [scopeKey]);

  return scopeKey;
}

/** 대화를 열거나 나갈 때 내 글 아래 일시 확인 문장을 비운다(R2-Q1 가). */
export function useClearMobileRenotifyNoticesForChannel(
  workspaceId: string | undefined,
  memberId: string | undefined,
  channelId: string | undefined,
): void {
  const scopeKey = useActiveMobileScope(workspaceId, memberId);
  useEffect(() => {
    if (scopeKey === null || !channelId) return;
    store.clearChannelInlineNotices(scopeKey, channelId);
    return () => {
      store.clearChannelInlineNotices(scopeKey, channelId);
    };
  }, [scopeKey, channelId]);
}

export function useMobileMentionRenotifyForMessage(
  workspaceId: string | undefined,
  memberId: string | undefined,
  channelId: string,
  messageId: string,
): {
  notice: MentionRenotifyInlineNotice | null;
  alreadyRequested: boolean;
  rateLimitUntilMs: number | null;
  unsupported: boolean;
  submit: () => Promise<void>;
} {
  const scopeKey = useActiveMobileScope(workspaceId, memberId);
  const online = useOnline();
  const version = useSyncExternalStore(
    store.subscribe,
    store.getVersion,
    store.getVersion,
  );

  void version;
  const nowMs = Date.now();
  const notice = scopeKey ? store.getNotice(scopeKey, messageId) : null;
  const alreadyRequested = scopeKey ? store.isAlreadyRequested(scopeKey, messageId) : false;
  const rateLimitUntilMs = scopeKey ? store.getRateLimitUntilMs(scopeKey, nowMs) : null;
  const unsupported = scopeKey ? store.isUnsupported(scopeKey) : false;

  const submit = useCallback(async () => {
    if (!scopeKey || !workspaceId) return;
    store.activateScope(scopeKey);
    await store.submit({
      scopeKey,
      channelId,
      messageId,
      createId: makeRequestId,
      offline: !online,
      send: clientRequestId =>
        requestMentionRenotify(workspaceId, messageId, clientRequestId),
    });
  }, [scopeKey, workspaceId, channelId, messageId, online]);

  return {
    notice,
    alreadyRequested,
    rateLimitUntilMs,
    unsupported,
    submit,
  };
}
