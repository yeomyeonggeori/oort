import { useEffect, useState, type ReactNode } from "react";
import { matchDeviceLocale, type LocalePreference, type MessageCatalog } from "@momo/core/i18n";
import { createDeferredMessageService } from "@momo/core/i18n/deferred";
import { catalog as englishFloor } from "@momo/core/i18n/generated/en-US/app";
import { catalog as koreanFloor } from "@momo/core/i18n/generated/ko-KR/app";
import { LoadFailed } from "@/features/common/LoadFailed";
import { Skeleton } from "@/features/common/States";
import { reloadForRefusedChunks } from "@/lib/refusedChunks";
import { useLocaleSnapshot } from "./localeContext";
import type { AppLocale } from "./localeStore";

// 고른 언어의 사전이 아직 없으면 화면을 세우지 않는다 (#8029). 사전은 언어마다 따로 받는 묶음이라, 없는 채로 화면을
// 세우면 모든 글이 비거나 다른 언어로 떴다가 바뀐다. 기다리는 동안은 뼈대만 두고, 받지 못했으면 여기서 다시 시도한다.
// 그 두 문장은 사전을 못 받은 때에 쓰는 것이라 사전의 `app` 조각(몇 KB)만 첫 묶음에 함께 싣는다.

const FLOOR: Record<string, MessageCatalog> = { "ko-KR": koreanFloor, "en-US": englishFloor };

/** 요청이 답하지 않을 때 뼈대만 세워 두는 시간. 느린 망(400kbps)에서 사전 하나(약 200KB)를 받는 시간의 두 배쯤이다. */
export const GATE_PATIENCE_MS = 10_000;

export function LocaleGate({
  locale,
  reload = reloadForRefusedChunks,
  children,
}: {
  locale: AppLocale;
  /** 거절된 묶음은 새 문서만 다시 부를 수 있다(`localeStore.ts`). */
  reload?: () => unknown;
  children: ReactNode;
}) {
  const snapshot = useLocaleSnapshot(locale);
  if (!snapshot.blank) return <>{children}</>;
  return <Waiting preference={snapshot.preference} failed={snapshot.needsReload} reload={reload} />;
}

function Waiting({ preference, failed, reload }: { preference: LocalePreference; failed: boolean; reload: () => unknown }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), GATE_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  if (!failed && !late) return <Skeleton ready={false} rows={4} className="p-6" />;
  const chosen = preference === "system" ? matchDeviceLocale(navigator.languages) : preference;
  const messageLocale = chosen === "ko-KR" ? chosen : "en-US";
  const { formatMessage } = createDeferredMessageService({ messageLocale, catalog: FLOOR[messageLocale] });
  return (
    <div lang={messageLocale} data-testid="locale-unavailable">
      <LoadFailed message={formatMessage("app.load.failed")} retryLabel={formatMessage("app.load.retry")} onRetry={() => void reload()} />
    </div>
  );
}
