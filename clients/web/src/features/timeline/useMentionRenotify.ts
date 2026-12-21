import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  MentionRenotifyClientStore,
  mentionRenotifyScopeKey,
  type MentionRenotifyInlineNotice,
} from "@momo/core/features/timeline/mentionRenotify";
import { requestMentionRenotify } from "@momo/core/lib/api";
import { apiBase } from "@momo/core/runtime/host";
import { useOptionalSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";

const store = new MentionRenotifyClientStore();

/** 테스트 격리용. */
export function resetWebMentionRenotifyStore(): void {
  store.resetAll();
}

export function getWebMentionRenotifyStore(): MentionRenotifyClientStore {
  return store;
}

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function useActiveScope(): { scopeKey: string | null; workspaceId: string | null } {
  const sessionCtx = useOptionalSession();
  const workspaceId = sessionCtx?.workspaceId ?? null;
  const memberId = sessionCtx?.session.member.id ?? null;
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

  return { scopeKey, workspaceId };
}

/** 채널을 다시 열거나 떠날 때 내 글 아래 일시 확인 문장을 비운다(R2-Q1 가). */
export function useClearRenotifyNoticesForChannel(channelId: string | null): void {
  const { scopeKey } = useActiveScope();
  useEffect(() => {
    if (scopeKey === null || channelId === null) return;
    store.clearChannelInlineNotices(scopeKey, channelId);
    return () => {
      store.clearChannelInlineNotices(scopeKey, channelId);
    };
  }, [scopeKey, channelId]);
}

export function useMentionRenotifyForMessage(
  channelId: string,
  messageId: string
): {
  notice: MentionRenotifyInlineNotice | null;
  alreadyRequested: boolean;
  rateLimitUntilMs: number | null;
  unsupported: boolean;
  submit: () => Promise<void>;
} {
  const { scopeKey, workspaceId } = useActiveScope();
  const offline = useOffline();
  const version = useSyncExternalStore(
    store.subscribe,
    store.getVersion,
    store.getVersion
  );

  // `version` subscribes this component to store transitions.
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
      offline,
      send: (clientRequestId) =>
        requestMentionRenotify(workspaceId, messageId, clientRequestId),
    });
  }, [scopeKey, workspaceId, channelId, messageId, offline]);

  return {
    notice,
    alreadyRequested,
    rateLimitUntilMs,
    unsupported,
    submit,
  };
}
