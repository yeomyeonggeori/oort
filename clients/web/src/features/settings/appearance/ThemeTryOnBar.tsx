import { useEffect, useState } from "react";
import { formatTryOnRemaining, tryOnRemainingMs } from "@momo/core/design/themeTryOn";
import { toggleTryOnPill, tryOnReceivedFrom, useThemeTryOn } from "@/design/themeTryOn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useIsPhoneWidth } from "./tryOnSlot";
import "@/design/appearance/try-on.css";

// =============================================================================
// 세팅 입어 보기 창 빛줄기 (#6245, ADR-0186 C10-3 9 · 시안 8b C20 · 시안 20 S5 · owner 2026-12-16 Q1/Q4).
//
// - 앱 바깥(`main.tsx`)에 달려 있어 화면을 옮겨도 창 네 가장자리의 3px 빛줄기가 따라온다.
// - 알약 · 줄인 알약 · 칩 · 되돌리기 줄은 떠 있는 dock 대신 각 화면 머리의 `TryOnHeadSlot`에 선다(②).
// - 빛줄기 누름(Q4 가): 넓은 창(600px 이상)의 왼 · 오른 · 아래 세 변(4px)만 알약 ↔ 칩을 토글한다
//   (위 변은 데스크탑 창 끌기 자리라 뺀다). 폰 폭(600px 미만)에는 안 보이는 누름 면(`.try-on-beam-hit`)을
//   DOM에 두지 않는다(보이는 44×44 머리 칩이 그 몫을 맡는다).
// - 입어 보기 중이 아니면 아무것도 그리지 않는다(평소 DOM 0 · Tab 정거장 0).
// =============================================================================

export function ThemeTryOnBar() {
  const t = useFormatMessage();
  const tryOn = useThemeTryOn();
  const isPhone = useIsPhoneWidth();
  const [nowMs, setNowMs] = useState(() => Date.now());

  // 넓은 창 빛줄기 낭독 이름의 남은 시간을 1초마다 갱신한다.
  useEffect(() => {
    if (tryOn === null) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [tryOn]);

  if (tryOn === null) return null;

  const remaining = formatTryOnRemaining(tryOnRemainingMs(tryOn.expiresAtMs, nowMs)).text;
  const from = tryOnReceivedFrom(tryOn.source);
  const subject = from !== null ? t("attachments.themeCard.from", { name: from }) : tryOn.name;

  return (
    <div data-testid="theme-try-on-root">
      {/* 창 네 가장자리를 도는 빛줄기(시안 8b C20 · 시안 20 S5: 3px, 3.8초). */}
      <div aria-hidden="true" className="try-on-beam-frame" data-testid="theme-try-on-beam-frame" />
      {/* 넓은 창 세 변(왼 · 오른 · 아래 4px)만 누름 면을 둔다. 폰 폭은 DOM에 두지 않는다(Q4 가). */}
      {!isPhone ? (
        <button
          type="button"
          onClick={() => toggleTryOnPill()}
          aria-expanded={tryOn.pillOpen}
          aria-label={t("settings.thisSetting.tryOnBeamLabel", { name: subject, remaining })}
          data-testid="theme-try-on-beam"
          className="try-on-beam-hit active:bg-surface-pressed focus-visible:focus-ring"
        >
          <span aria-hidden="true" className="try-on-beam-side try-on-beam-side-right" />
          <span aria-hidden="true" className="try-on-beam-side try-on-beam-side-left" />
        </button>
      ) : null}
    </div>
  );
}
