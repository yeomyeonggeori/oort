import { useEffect, useState } from "react";
import { formatTryOnRemaining, tryOnRemainingMs } from "@momo/core/design/themeTryOn";
import {
  clearAppliedUndo,
  endThemeTryOn,
  toggleTryOnPill,
  undoLastAppliedTheme,
  useAppliedUndo,
  useThemeTryOn,
} from "@/design/themeTryOn";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import "@/design/appearance/try-on.css";

// =============================================================================
// 세팅 입어 보기 빛줄기 + 알약 (#6245, ADR-0186 C10-3 9 · C10-22 3 · 시안 20 S5).
//
// 앱 바깥(`main.tsx`)에 달려 있어 채널을 옮기거나 설정을 닫아도 빛줄기와 알약이 따라온다.
// 입어 보기 중이 아니고 전역 되돌리기 안내도 없으면 아무것도 그리지 않는다(평소 DOM 0).
// =============================================================================

export function ThemeTryOnBar() {
  const t = useFormatMessage();
  const tryOn = useThemeTryOn();
  const undo = useAppliedUndo();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revertedNotice, setRevertedNotice] = useState(false);

  // 입어 보기 중에는 1초마다 남은 시간을 갱신한다.
  useEffect(() => {
    if (tryOn === null) {
      setError(null);
      return;
    }
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [tryOn]);

  useEffect(() => {
    if (!revertedNotice) return;
    const id = setTimeout(() => setRevertedNotice(false), 2000);
    return () => clearTimeout(id);
  }, [revertedNotice]);

  if (tryOn !== null) {
    const remaining = formatTryOnRemaining(tryOnRemainingMs(tryOn.expiresAtMs, nowMs)).text;
    const apply = async () => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const { revalidateAndApplyTryOn } = await import("./applyThemeFile");
        const result = await revalidateAndApplyTryOn(tryOn.source, true);
        if (!result.ok) setError(t(result.messageKey));
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="pointer-events-none fixed inset-x-0 top-0 layer-content-float flex flex-col items-center" data-testid="theme-try-on-root">
        {/* 전폭 얇은 띠라 눌림은 스케일이 아니라 띠 자신의 반짝임이다: Button 의 press 스케일을 받지 않는 맨 button. */}
        <button
          type="button"
          onClick={() => toggleTryOnPill()}
          aria-expanded={tryOn.pillOpen}
          aria-label={t("settings.thisSetting.tryOnBeamLabel", { name: tryOn.name, remaining })}
          data-testid="theme-try-on-beam"
          className="try-on-beam pointer-events-auto block h-1.5 min-h-0 w-full cursor-pointer rounded-none border-0 p-0 active:bg-surface-pressed focus-visible:focus-ring"
        />
        {tryOn.pillOpen ? (
          <div
            role="region"
            aria-label={t("settings.thisSetting.tryingOn", { name: tryOn.name })}
            data-testid="theme-try-on-pill"
            className="pointer-events-auto mt-2 flex max-w-full flex-wrap items-center gap-2 rounded-full border border-line bg-surface-raised px-3 py-1.5 shadow-lg"
          >
            <span className="max-w-44 truncate text-meta font-semibold text-ink" data-testid="theme-try-on-name">
              {t("settings.thisSetting.tryingOn", { name: tryOn.name })}
            </span>
            <span className="text-meta text-ink-muted" data-numeric="" data-testid="theme-try-on-remaining">
              {t("settings.thisSetting.tryOnRemaining", { remaining })}
            </span>
            {error ? (
              <span role="alert" className="text-meta text-danger" data-testid="theme-try-on-error">
                {error}
              </span>
            ) : null}
            <Button
              type="button"
              size="sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void apply()}
              data-testid="theme-try-on-apply"
            >
              {t("settings.thisSetting.apply")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => endThemeTryOn()}
              data-testid="theme-try-on-revert"
            >
              {t("settings.thisSetting.revert")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  if (undo !== null && undo.showBar) {
    return (
      <div className="pointer-events-none fixed inset-x-0 top-0 layer-content-float flex flex-col items-center" data-testid="theme-undo-bar">
        <div
          role="status"
          className="pointer-events-auto mt-2 flex max-w-full flex-wrap items-center gap-2 rounded-full border border-line bg-surface-raised px-3 py-1.5 shadow-lg"
        >
          <span className="max-w-52 truncate text-meta text-ink">
            {t("settings.thisSetting.tryOnAppliedUndo", { name: undo.appliedName })}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              if (undoLastAppliedTheme()) setRevertedNotice(true);
            }}
            data-testid="theme-undo-bar-revert"
          >
            {t("settings.thisSetting.revert")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => clearAppliedUndo()}
            data-testid="theme-undo-bar-close"
          >
            {t("common.action.close")}
          </Button>
        </div>
      </div>
    );
  }

  if (revertedNotice) {
    return (
      <div className="pointer-events-none fixed inset-x-0 top-0 layer-content-float flex flex-col items-center" data-testid="theme-reverted-bar">
        <div role="status" className="pointer-events-auto mt-2 rounded-full border border-line bg-surface-raised px-3 py-1.5 text-meta text-ink shadow-lg">
          {t("settings.thisSetting.reverted")}
        </div>
      </div>
    );
  }

  return null;
}
