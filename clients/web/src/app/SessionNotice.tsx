import { useSyncExternalStore } from "react";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { serverHost } from "@momo/core/features/auth/passwordHelp";
import {
  getBootUnreachableNotice,
  getServerSwitchSignedOutNotice,
  getSessionExpiredNotice,
  splitNoticeSentence,
  subscribeSessionNotice,
} from "@/lib/sessionNotice";

// =============================================================================
// 로그인 화면 열 안의 안내 줄 (#5221, #5201 S-C, 자리 #6879).
//   - 로그인이 만료됐다: 「로그인이 만료됐어요. 다시 로그인해 주세요.」 단추 없음(로그인 폼이 바로 아래에 있다).
//   - 콜드 스타트에 서버가 안 닿는다: 「서버에 닿지 못했어요. 저장된 로그인은 그대로 있고, 연결되면 이어서 시도해요.」 + 「다시 시도」.
//   - 저장된 로그인이 있는 채 서버를 바꿔 앞 서버의 로그인을 끝냈다(#5816): 「다른 서버로 바꿔서 앞 서버({host})의 로그인은 끝났어요. …」 단추 없음.
// 겹치면 서버를 바꿔 끝낸 사실 > 만료 > 서버 안 닿음(앞의 둘은 저장된 로그인이 이미 없다). 로그인 폼 자체는 그대로 쓸 수 있다.
// 문장은 사전에서 오고 상태 코드·서버 원문은 없다.
//
// 자리(#6879, 위쪽 띠 시안 12-11 B-2 · C-1 ~ C-3): 창 맨 위 고정 띠가 아니다. 로그인 화면(`ConnectPage`)이 이 줄을
// 서버 칩 아래 · 폼 위의 안내 자리(`notices`) 맨 끝에 세운다. 그래서 창 단추 · 머리 줄 · 창을 끄는 자리를 덮지 않는다.
// 그릇은 같은 화면 서버 줄의 값(둥근 안내 띠 · `--surface` + `--elevation-rest`), 단추는 서버 줄 「선택」과 같은 `onboarding-action-sm`.
// 문장은 사전 문장 그대로이고, 화면에서만 첫 문장(굵게)과 나머지(보조 줄)로 나눠 보인다.
// =============================================================================

/** 둥근 안내 줄의 면: 안내 띠 기본 면(`--surface-muted`)은 이 바닥 위에서 거의 안 보여 서버 줄과 같은 면을 쓴다. */
const NOTICE_ROW_CLASS = "bg-surface shadow-sm";
/** 「다시 시도」: 이 화면 서버 줄의 「선택」과 같은 단추. */
const NOTICE_ACTION_CLASS = "onboarding-action-sm";

// 「다시 시도」가 도는지: 화면 단계가 바뀌어 이 줄이 다시 그려져도(로그인 ↔ 첫 화면) 한 번에 하나만 날고 표시가 이어진다.
let retryRunning = false;
const retryListeners = new Set<() => void>();
function setRetryRunning(next: boolean): void {
  retryRunning = next;
  for (const listener of retryListeners) listener();
}
function subscribeRetry(listener: () => void): () => void {
  retryListeners.add(listener);
  return () => {
    retryListeners.delete(listener);
  };
}

function NoticeRow({
  text,
  testId,
  actionLabel,
  actionBusy,
  onAction,
}: {
  text: string;
  testId: string;
  actionLabel?: string;
  actionBusy?: boolean;
  onAction?: () => void;
}) {
  const { lead, rest } = splitNoticeSentence(text);
  return (
    <InlineBanner
      variant="band"
      tone="neutral"
      message={lead}
      detail={rest ?? undefined}
      actionLabel={actionLabel}
      actionBusy={actionBusy}
      onAction={onAction}
      actionClassName={NOTICE_ACTION_CLASS}
      testId={testId}
      className={NOTICE_ROW_CLASS}
    />
  );
}

export function SessionNotice({ onRetryRestore }: { onRetryRestore: () => Promise<void> | void }) {
  const formatMessage = useFormatMessage();
  const expiredNotice = useSyncExternalStore(subscribeSessionNotice, getSessionExpiredNotice, () => false);
  const unreachableNotice = useSyncExternalStore(subscribeSessionNotice, getBootUnreachableNotice, () => false);
  const switchedFrom = useSyncExternalStore(subscribeSessionNotice, getServerSwitchSignedOutNotice, () => null);
  // 한 번 누른 뒤 다시 그리기 전에 또 눌러도 한 번만 부른다(값은 누르는 그 순간 바뀐다).
  const retrying = useSyncExternalStore(subscribeRetry, () => retryRunning, () => false);

  if (switchedFrom !== null) {
    return (
      <NoticeRow
        text={formatMessage(CONNECTION_KEYS.bootServerSwitchedSignedOut, { host: serverHost(switchedFrom) })}
        testId="server-switch-signed-out-notice"
      />
    );
  }
  if (expiredNotice) {
    return <NoticeRow text={formatMessage(CONNECTION_KEYS.sessionExpired)} testId="session-expired-notice" />;
  }
  if (unreachableNotice) {
    return (
      <NoticeRow
        text={formatMessage(CONNECTION_KEYS.bootUnreachable)}
        actionLabel={formatMessage(CONNECTION_KEYS.retry)}
        actionBusy={retrying}
        onAction={() => {
          if (retryRunning) return;
          setRetryRunning(true);
          void Promise.resolve(onRetryRestore()).finally(() => setRetryRunning(false));
        }}
        testId="boot-unreachable-notice"
      />
    );
  }
  return null;
}
