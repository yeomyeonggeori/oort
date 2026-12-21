import { Suspense, lazy, useCallback, useId, useMemo, useState, type ComponentType } from "react";
import type { SchemeChoice } from "@momo/core/design/appearance";
import { themeMoveForScheme } from "@momo/core/design/themeResolve";
import { THEME_IDS, isThemeId, type ThemeId } from "@momo/core/design/themes";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { themeModes, updateAppearance, useAppearance } from "@/design/theme";
import { PreviewLayer } from "@/features/settings/shell/ThemePreviewCard";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { FIRST_PARTY_NAME_KEY, LOOK_SCHEMES, type LookNotice } from "./onboardingLook";
import { OnboardingThemeReelFrame, OnboardingThemeReelPending } from "./OnboardingThemeReelFrame";

// =============================================================================
// 모양 장(O2, #6839, 시안 12-10 O2). 큰 그림(오브제 「palette」 자리) · 제목 · 한 줄 설명 · 카드 하나:
//   1. 색 구성 카드 셋(자동 · 밝게 · 어둡게). 누르면 외양 저장소에 바로 쓰여 창 전체가 바뀐다. 지금 값이 눌린 모습이다.
//      지금 테마가 새 색 구성으로 설 수 없으면 설정의 색 모드와 같은 규칙(`themeMoveForScheme`, 규칙 2 · 3)으로 테마를
//      옮기고 한 줄로 알린다(스킴과 테마는 한 번의 쓰기로 같이 바뀐다).
//   2. 테마 줄. 목록 · 타일은 지연 청크(`OnboardingThemeReel`)다: 이 장에 닿을 때 싣는다(첫 화면 묶음에 카탈로그 ·
//      파생 엔진이 들지 않는다). 받는 동안은 같은 높이의 자리 표시, 받지 못하면 기본 테마 셋만 + 한 줄 안내다.
//      기본 셋은 늘 있어서 줄이 비는 일은 없다.
// 저장은 설정 › 모양과 같은 저장소라 건너뛰어도 그때까지 고른 값이 남는다(따로 저장 단추가 없다).
// =============================================================================

export type ReelProps = {
  firstPartyNames: Readonly<Record<ThemeId, string>>;
  onNotice: (notice: LookNotice | null) => void;
};

/** 목록 청크를 받지 못했을 때: 기본 테마 셋만(미리보기는 그리지 않는다, 파생 엔진이 청크 안에 있다) + 한 줄 안내. */
export function OnboardingThemeReelFallback({ firstPartyNames, onNotice }: ReelProps) {
  const { theme } = useAppearance();
  const groupName = `onboarding-theme-fallback-${useId()}`;
  const items = useMemo(() => THEME_IDS.map((id) => ({ ref: id, label: firstPartyNames[id] })), [firstPartyNames]);
  const pick = useCallback(
    (ref: string) => {
      if (!isThemeId(ref)) return;
      // 기본 셋은 두 밝기를 다 가져 색 구성을 맞출 일이 없다.
      updateAppearance({ theme: ref });
      onNotice(null);
    },
    [onNotice]
  );
  return (
    <OnboardingThemeReelFrame items={items} selectedRef={theme} onPick={pick} status="failed">
      {items.map((item) => (
        <label
          key={item.ref}
          className="theme-tile radio-cover press"
          data-selected={item.ref === theme ? "" : undefined}
          data-testid={`onboarding-look-fallback-${item.ref}`}
        >
          <input
            type="radio"
            name={groupName}
            value={item.ref}
            checked={item.ref === theme}
            onChange={() => pick(item.ref)}
            className="peer"
          />
          <span aria-hidden="true" className="theme-preview theme-tile-frame onboarding-look-blank-face" />
          <span className="theme-tile-name">{item.label}</span>
        </label>
      ))}
    </OnboardingThemeReelFrame>
  );
}

// 받지 못한 import는 던지는 대신 기본 셋을 낸다(장 전체가 무너지지 않고 「계속」으로 갈 수 있다).
const OnboardingThemeReel = lazy(() =>
  import("./OnboardingThemeReel").catch(() => ({ default: OnboardingThemeReelFallback }))
);

export function OnboardingLookStep({
  headingId,
  Reel = OnboardingThemeReel,
}: {
  headingId: string;
  /** 테마 줄. 늘 지연 청크이고, 실제 엔진 시험만 청크를 거치지 않은 줄 · 기본 셋을 넣어 세 상태의 기하를 잰다. */
  Reel?: ComponentType<ReelProps>;
}) {
  const formatMessage = useFormatMessage();
  const { theme, scheme } = useAppearance();
  const schemeGroup = `onboarding-scheme-${useId()}`;
  const [notice, setNotice] = useState<LookNotice | null>(null);

  const firstPartyNames = useMemo<Readonly<Record<ThemeId, string>>>(
    () => ({
      dawnsky: formatMessage(FIRST_PARTY_NAME_KEY.dawnsky),
      graphite: formatMessage(FIRST_PARTY_NAME_KEY.graphite),
      noeul: formatMessage(FIRST_PARTY_NAME_KEY.noeul),
    }),
    [formatMessage]
  );

  const pickScheme = useCallback(
    (next: SchemeChoice) => {
      const move = themeMoveForScheme(theme, next, themeModes);
      updateAppearance(move ? { scheme: next, theme: move.to } : { scheme: next });
      setNotice(move ? { kind: "moved", move } : null);
    },
    [theme]
  );

  let noticeText = "";
  if (notice?.kind === "adjusted") {
    noticeText = formatMessage("onboarding.look.noticeAdjusted", { mode: notice.mode });
  } else if (notice?.kind === "moved") {
    const to = isThemeId(notice.move.to) ? firstPartyNames[notice.move.to] : notice.move.to;
    noticeText =
      notice.move.why === "needs-pair"
        ? formatMessage("onboarding.look.noticeMovedPair", { theme: to })
        : formatMessage("onboarding.look.noticeMovedMode", { mode: notice.move.mode ?? "light", theme: to });
  }

  return (
    <section className="onboarding-flow-step onboarding-look-step" data-testid="onboarding-look" aria-labelledby={headingId}>
      <div className="onboarding-flow-art" data-testid="onboarding-flow-art">
        <ObjetSlot name="palette" size="large" />
      </div>
      <h1 id={headingId} tabIndex={-1} className="onboarding-flow-title focus-visible:focus-ring">
        {formatMessage("onboarding.look.title")}
      </h1>
      <p className="onboarding-flow-sub">{formatMessage("onboarding.look.detail")}</p>
      <div className="onboarding-look-card" data-testid="onboarding-look-card">
        <fieldset className="onboarding-look-set" data-testid="onboarding-look-schemes">
          <legend className="onboarding-look-label">{formatMessage("onboarding.look.schemeLegend")}</legend>
          <div className="onboarding-look-schemes">
            {LOOK_SCHEMES.map((option) => (
              <label
                key={option.value}
                className="onboarding-look-scheme radio-cover press"
                data-selected={scheme === option.value ? "" : undefined}
                data-testid={`onboarding-look-scheme-${option.value}`}
              >
                <input
                  type="radio"
                  name={schemeGroup}
                  value={option.value}
                  checked={scheme === option.value}
                  onChange={() => pickScheme(option.value)}
                  className="peer"
                />
                <span aria-hidden="true" className="theme-preview onboarding-look-scheme-face" data-scheme-face={option.value}>
                  {option.value === "system" ? (
                    <>
                      <PreviewLayer mode="light" bare />
                      <PreviewLayer mode="dark" split bare />
                    </>
                  ) : (
                    <PreviewLayer mode={option.value} bare />
                  )}
                </span>
                <span className="onboarding-look-scheme-name">{formatMessage(option.labelKey)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <Suspense fallback={<OnboardingThemeReelPending />}>
          <Reel firstPartyNames={firstPartyNames} onNotice={setNotice} />
        </Suspense>
        {/* 읽어 주는 영역은 내용이 생기기 전에 이미 있어야 낭독이 선다. */}
        <p role="status" className="onboarding-look-notice" data-testid="onboarding-look-notice">
          {noticeText}
        </p>
      </div>
    </section>
  );
}
