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
// 세팅 입어 보기 빛줄기 + 알약 (#6245, ADR-0186 C10-3 9 · C10-22 3 · 시안 8b C20 · 시안 20 S5).
//
// 앱 바깥(`main.tsx`)에 달려 있어 채널을 옮기거나 설정을 닫아도 빛줄기와 알약이 따라온다.
// 빛줄기는 창 네 가장자리를 도는 고정 테두리이고, 알약과 되돌리기 줄(.try-on-dock)은 확정 장면 「가」대로
// 앱 레이아웃을 밀지 않는 고정 떠 있음(position: fixed)으로 관제 요약 줄(대기 중인 작업)과 대화 머리 아래에 선다.
// 입어 보기 중이 아니고 전역 되돌리기 안내도 없으면 아무것도 그리지 않는다(평소 DOM 0 · Tab 정거장 0).
// =============================================================================

const UNDO_NAME_SLOT = "\u0000";

function splitAppliedUndoTemplate(templateWithSlot: string): { prefix: string; suffix: string } {
  const idx = templateWithSlot.indexOf(UNDO_NAME_SLOT);
  if (idx < 0) {
    return { prefix: "", suffix: templateWithSlot.trim() };
  }
  return {
    prefix: templateWithSlot.slice(0, idx).trim(),
    suffix: templateWithSlot.slice(idx + UNDO_NAME_SLOT.length).trim(),
  };
}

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
    // 시안 20 S5 · S3: 대화 카드에서 시작했으면 「○○ 님의 세팅」, 내 파일 가져오기면 세팅 이름.
    const subject =
      tryOn.source.origin.kind === "received"
        ? t("attachments.themeCard.from", { name: tryOn.source.origin.from })
        : tryOn.name;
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
      <div data-testid="theme-try-on-root">
        {/* 창 네 가장자리를 도는 빛줄기(시안 8b C20 · 시안 20 S5). */}
        <div aria-hidden="true" className="try-on-beam-frame" data-testid="theme-try-on-beam-frame" />
        {/* 전폭 얇은 띠라 눌림은 스케일이 아니라 띠 자신의 채움이다: Button 의 press 스케일을 받지 않는 맨 button. */}
        <button
          type="button"
          onClick={() => toggleTryOnPill()}
          aria-expanded={tryOn.pillOpen}
          aria-label={t("settings.thisSetting.tryOnBeamLabel", { name: subject, remaining })}
          data-testid="theme-try-on-beam"
          className="try-on-beam-hit tap-target h-2 active:bg-surface-pressed focus-visible:focus-ring"
        >
          <span aria-hidden="true" className="try-on-beam-side try-on-beam-side-top" />
          <span aria-hidden="true" className="try-on-beam-side try-on-beam-side-right" />
          <span aria-hidden="true" className="try-on-beam-side try-on-beam-side-bottom" />
          <span aria-hidden="true" className="try-on-beam-side try-on-beam-side-left" />
        </button>
        {tryOn.pillOpen ? (
          <div className="try-on-dock" data-testid="theme-try-on-dock">
            <div
              role="region"
              aria-label={t("settings.thisSetting.tryingOn", { name: subject })}
              data-testid="theme-try-on-pill"
              className="try-on-pill rounded-full border border-line bg-surface shadow-lg"
            >
              <span className="flex min-w-0 flex-1 items-baseline gap-1 text-meta">
                <strong className="try-on-pill-subject font-semibold text-ink" data-testid="theme-try-on-name">
                  {subject}
                </strong>
                <span className="shrink-0 whitespace-nowrap text-ink-muted" data-numeric="" data-testid="theme-try-on-remaining">
                  {t("settings.thisSetting.tryOnPillStatus", { remaining })}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  className="tap-target"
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
                  className="tap-target"
                  disabled={busy}
                  onClick={() => endThemeTryOn()}
                  data-testid="theme-try-on-revert"
                >
                  {t("settings.thisSetting.revert")}
                </Button>
              </span>
            </div>
            {error ? (
              <p
                role="alert"
                className="try-on-error break-keep rounded-full border border-line bg-surface px-3 py-1 text-meta text-danger shadow-lg"
                data-testid="theme-try-on-error"
              >
                {error}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (undo !== null && undo.showBar) {
    const { prefix: undoPrefix, suffix: undoSuffix } = splitAppliedUndoTemplate(
      t("settings.thisSetting.tryOnAppliedUndo", { name: UNDO_NAME_SLOT })
    );
    return (
      <div className="try-on-dock" data-testid="theme-undo-bar">
        <div
          role="status"
          className="try-on-pill rounded-full border border-line bg-surface shadow-lg"
        >
          <span
            className="try-on-undo-label flex min-w-0 flex-1 items-baseline gap-1 text-meta text-ink"
            data-testid="theme-undo-bar-label"
          >
            {undoPrefix ? (
              <>
                <span className="shrink-0 whitespace-nowrap" data-testid="theme-undo-bar-status">
                  {undoPrefix}
                </span>{" "}
              </>
            ) : null}
            <strong className="try-on-undo-name font-semibold text-ink" data-testid="theme-undo-bar-name">
              {undo.appliedName}
            </strong>
            {undoSuffix ? (
              <>
                {" "}
                <span className="shrink-0 whitespace-nowrap" data-testid="theme-undo-bar-status">
                  {undoSuffix}
                </span>
              </>
            ) : null}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="tap-target"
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
              className="tap-target"
              onClick={() => clearAppliedUndo()}
              data-testid="theme-undo-bar-close"
            >
              {t("common.action.close")}
            </Button>
          </span>
        </div>
      </div>
    );
  }

  if (revertedNotice) {
    return (
      <div className="try-on-dock" data-testid="theme-reverted-bar">
        <div role="status" className="try-on-pill try-on-pill-notice rounded-full border border-line bg-surface text-meta text-ink shadow-lg">
          {t("settings.thisSetting.reverted")}
        </div>
      </div>
    );
  }

  return null;
}
