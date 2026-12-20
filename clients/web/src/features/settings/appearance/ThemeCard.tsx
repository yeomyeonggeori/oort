import { Suspense, lazy, useState } from "react";
import { Moon, Sun, SunMoon } from "lucide-react";
import { moveNotice, themeMoveForScheme, type ThemeMove } from "@momo/core/design/themeResolve";
import {
  ACCENT_THEMES,
  setAccent,
  themeModes,
  updateAppearance,
  useAccentId,
  useFollowingWorkspaceDefault,
  useSystemScheme,
  useThemeChoice,
  useThemeRef,
  type AccentId,
  type ThemeChoice,
} from "@/design/theme";
import { SegmentedControl, type SegmentOption } from "@/design/ui/segmented-control";
import { SettingsRow } from "../shell/SettingsRow";
import { SettingsSection } from "../shell/SettingsSection";
import { conversationWallpaperPaint } from "@/design/wallpaper/plan";
import { useNarrowWindow, useWallpaperPlan } from "@/design/wallpaper/runtime";
import { WallpaperSurface } from "@/design/wallpaper/WallpaperSurface";
import { useFormatMessage } from "../../../i18n/useFormatMessage";
import { ThemePreviewCard } from "../shell/ThemePreviewCard";
import { AccentSwatch } from "./AccentSwatch";
import { GlassRows } from "./GlassRows";
import { ProminentRow } from "./ProminentRow";
import { ThemeStyleRow } from "./ThemeStyleRow";
import { APPEARANCE_SECTION_ID, APPEARANCE_SECTION_TITLE_KEY } from "./appearanceSections";

// 카드 「색상」 (#3578 S3a에서 옮김, AP-1a #4186; 테마 스타일·강조색의 테마 인식은 AP-1b #4188). 색 모드와 강조색은
// 의미 토큰(`--signal`)의 바인딩만 바꾸고, 컴포넌트는 계속 토큰만 소비한다. 저장 버튼이 없다: 값이 하나이고, 그 결과가
// 누르는 즉시 화면 전체로 보이므로 확인 절차를 하나 더 두면 사람이 이미 본 것을 다시 승인하게 된다. 저장은 전부 이
// 기기(`localStorage`)이고 페이지 머리의 범위 칩이 그것을 말한다.
//
// 슬롯(`ThemeStyleRow`·`GlassRows`·`ProminentRow`)은 소유 이슈가 열기 전까지 아무것도 그리지 않는다. 자리는 청사진
// §5.3-a의 순서다: 색 모드 → 테마 스타일 → 강조색 → 유리 → 선택한 항목 강조.
//
// 색 모드를 바꿀 때 지금 테마가 그 모드로 설 수 없으면(다크 단독 테마를 라이트로, 짝 없는 테마를 시스템으로) 테마를
// 옮기고 한 줄로 알린다(단일 모드 규칙 2·3, 테마 토큰 표 §8.6). 스킴과 테마는 한 번의 쓰기로 같이 바뀐다.

// 강조색 칩의 색(그 테마·모드에서 푼 값)과 쓸 수 있는지는 지연 청크가 안다(`AccentGroup`, 보정 산수가 메인 번들에
// 들어가지 않게). 받는 동안과 받지 못했을 때는 아래 정적 칩이 선다: 새벽하늘 값에 묶인 기존 바인딩 그대로다.
const AccentGroup = lazy(() =>
  import("./AccentGroup").catch(() => ({ default: StaticAccentGroup }))
);

function StaticAccentGroup({ isDawnsky }: { isDawnsky: boolean }) {
  const formatMessage = useFormatMessage();
  const accent = useAccentId();
  return (
    <fieldset data-testid="accent-choice" className="m-0 min-w-0 border-0 p-0">
      <legend className="sr-only">{formatMessage("settings.themeCard.accentLabel")}</legend>
      {/* 지연 청크의 칩 줄과 같은 부품·같은 줄이다(#5783): 청크가 와도 크기와 자리가 그대로다. */}
      <div className="flex flex-wrap" data-testid="accent-chip-row">
        {ACCENT_THEMES.map((theme) => (
          <AccentSwatch
            key={theme.id}
            id={theme.id}
            label={
              theme.id === ACCENT_THEMES[0].id && !isDawnsky
                ? formatMessage("settings.themeCard.accentDefault")
                : theme.label
            }
            checked={accent === theme.id}
            onSelect={() => setAccent(theme.id as AccentId)}
          />
        ))}
      </div>
    </fieldset>
  );
}

export function ThemeCard() {
  const plan = useWallpaperPlan();
  const narrow = useNarrowWindow();
  const paint = conversationWallpaperPaint(plan, narrow);
  const formatMessage = useFormatMessage();
  const choice = useThemeChoice();
  const system = useSystemScheme();
  const themeRef = useThemeRef();
  const followingWorkspaceDefault = useFollowingWorkspaceDefault();
  const [notice, setNotice] = useState<string | null>(null);

  const modeOptions: readonly SegmentOption<ThemeChoice>[] = [
    { value: "system", label: formatMessage("settings.themeCard.modeSystem"), Icon: SunMoon },
    { value: "light", label: formatMessage("settings.themeCard.modeLight"), Icon: Sun },
    { value: "dark", label: formatMessage("settings.themeCard.modeDark"), Icon: Moon },
  ];

  // 고른 것이 지금 무엇을 뜻하는지 한 줄로 답한다. 「시스템」은 그 자체로는 결과를 말해
  // 주지 않는 이름이라, 지금 이 기기가 어느 쪽인지까지 말해야 사람이 자기가 보게 될
  // 화면을 안다.
  const modeHint =
    choice === "system"
      ? system === "dark"
        ? formatMessage("settings.themeCard.modeHintSystemDark")
        : formatMessage("settings.themeCard.modeHintSystemLight")
      : choice === "light"
        ? formatMessage("settings.themeCard.modeHintLight")
        : formatMessage("settings.themeCard.modeHintDark");

  function changeMode(next: ThemeChoice) {
    // 내 테마(`user:`)의 모드는 그 바탕의 모드다: 루트 스탬프와 같은 조회로 재야 다크만 있는 바탕에서 「라이트」가 테마를 옮긴다.
    const move: ThemeMove | null = themeMoveForScheme(themeRef, next, themeModes);
    updateAppearance(move ? { scheme: next, theme: move.to } : { scheme: next });
    setNotice(move ? moveNotice(move) : null);
  }

  // 「기본」 칩은 그 테마가 스스로 쓰는 신호다. 새벽하늘의 기본이 「새벽」이고, 다른 테마의 기본은 그 테마의 색이다.
  const isDawnsky = themeRef === "dawnsky";

  return (
    <SettingsSection id={APPEARANCE_SECTION_ID.color} title={formatMessage(APPEARANCE_SECTION_TITLE_KEY.color)}>
      {followingWorkspaceDefault && (
        <p
          role="status"
          data-testid="workspace-default-following-notice"
          className="border-b border-line px-4 py-2.5 text-meta text-ink-muted"
        >
          {formatMessage("settings.appearance.followingWorkspaceDefault")}
        </p>
      )}
      <SettingsRow
        label={formatMessage("settings.themeCard.modeLabel")}
        description={
          <>
            {modeHint}
            {/* 읽어 주는 영역은 내용이 생기기 전에 이미 있어야 낭독이 선다(비어 있으면 높이가 없다). */}
            <span role="status" data-testid="theme-mode-notice" className="block text-ink">
              {notice}
            </span>
          </>
        }
        labelId="appearance-mode-label"
        descriptionId="appearance-mode-hint"
      >
        <SegmentedControl
          legend={formatMessage("settings.themeCard.modeLabel")}
          name="theme"
          options={modeOptions}
          value={choice}
          onValueChange={changeMode}
          testId="theme-choice"
        />
      </SettingsRow>
      <ThemeStyleRow />
      <SettingsRow
        label={formatMessage("settings.themeCard.accentLabel")}
        description={
          isDawnsky
            ? formatMessage("settings.themeCard.accentDescriptionDawnsky")
            : formatMessage("settings.themeCard.accentDescriptionOther")
        }
        align="start"
        stack
      >
        <Suspense fallback={<StaticAccentGroup isDawnsky={isDawnsky} />}>
          <AccentGroup isDawnsky={isDawnsky} />
        </Suspense>
      </SettingsRow>
      <GlassRows />
      <ProminentRow />
      <SettingsRow
        label={formatMessage("settings.themeCard.previewLabel")}
        description={formatMessage("settings.themeCard.previewDescription")}
        stack
      >
        {paint ? (
          <div aria-hidden="true" data-testid="theme-preview" className="wallpaper-color-preview">
            <WallpaperSurface paint={paint} scrim="pane" />
            <span className="self-start rounded-xl bg-surface-pressed px-3 py-2 text-body text-ink">{formatMessage("settings.appearance.colorPreviewIncoming")}</span>
            <span className="self-end rounded-xl bg-signal px-3 py-2 text-body text-on-signal">{formatMessage("settings.appearance.colorPreviewOutgoing")}</span>
          </div>
        ) : <ThemePreviewCard mode={choice} theme={themeRef} />}
      </SettingsRow>
    </SettingsSection>
  );
}
