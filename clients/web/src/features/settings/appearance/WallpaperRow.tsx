import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ImageOff, ImagePlus, Image as ImageIcon, Info, Play } from "lucide-react";
import {
  ANIMATED_WALLPAPER_REJECTION_COPY_KEYS,
  UNSUPPORTED_WALLPAPER_COPY_KEY,
  type AnimatedWallpaperRejectionReason,
} from "@momo/core/design/animatedWallpaper";
import { isWallpaperAnimationEnabled } from "@momo/core/design/appearance";
import {
  IMPORT_FAILURE_COPY_KEYS,
  PRESET_IDS,
  SOLID_IDS,
  WALLPAPER_BAND_COPY_KEY,
  WALLPAPER_BLURRY_COPY_KEY,
  WALLPAPER_COPY_KEYS,
  WALLPAPER_NARROW_COPY_KEY,
  WALLPAPER_OFF_COPY_KEYS,
  WALLPAPER_PRESET_LABEL_KEYS,
  WALLPAPER_PRESETS,
  WALLPAPER_SOLID_LABEL_KEYS,
  WALLPAPER_SOLIDS,
  isKnownWallpaper,
  type PresetId,
  type SolidId,
} from "@momo/core/design/wallpaper";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { Switch } from "@/design/ui/switch";
import { ANIMATED_WALLPAPER_OPEN } from "@/design/wallpaper/animatedFlag";
import { WALLPAPER_BEHIND_CONVERSATION_ROW_OPEN } from "@/design/wallpaper/conversationRow";
import { WallpaperSurface } from "@/design/wallpaper/WallpaperSurface";
import { updateAppearance, useAppearance } from "@/design/theme";
import { useNarrowWindow, useWallpaperPlan, wallpaperRuntime } from "@/design/wallpaper/runtime";
import { usePhotoView, wallpaperStore } from "@/design/wallpaper/store";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { SettingsRow } from "../shell/SettingsRow";

// =============================================================================
// 배경화면 (AP-4 #4191, ADR-0189 증보 3 D4). 카드 「배경」의 첫 행.
//
// 사이드바 뒤와 창 가장자리에 깔 그림을 고른다: 없음 / 단색 8 / 기본 제공 6 / 내 사진, 그리고 「기본으로」.
// 컨트롤은 앱이 그 값을 **실제로 따를 때** 열린다(증보 1 「눌러도 안 바뀌는 컨트롤은 먼저 내보내지 않는다」).
// 따르는 쪽은 같은 PR의 `design/wallpaper/`(층·scrim·보정)이고, 고른 순간 사이드바가 바로 바뀐다.
//
// 선택은 외양 레코드(`wallpaper`), 사진 바이트는 IndexedDB에 산다. 사진은 이 기기를 떠나지 않는다.
// 이 행이 하는 일은 고르는 것과, 지금 배경이 왜 안 보이는지 한 줄로 말하는 것이다:
//   · 시스템 「투명도 줄이기」·「대비 높이기」가 켜져 있다 (선택은 남는다)
//   · 이 테마에서는 글자 대비 때문에 쓸 수 없다 (하한이 95%를 넘는다)
//   · 쓸 수는 있지만 사진이 많이 흐려진다 (하한 85~95%)
//   · 사이드바에 띠가 있는 테마라 가장자리에만 보인다
//   · 창이 좁아서(600px 미만) 바닥이 보이지 않는다
//   · 저장한 사진을 찾지 못했다 / 사진을 가져오지 못했다
//
// 네 상태: 빈 것은 「없음」이 고른 기본 상태, 불러오는 중은 사진을 줄이는 동안의 비활성 단추, 오류는 아래 한 줄,
// 오프라인은 모든 일이 이 기기 안이라 해당 없음(PR 본문).
// =============================================================================

/**
 * 소유 이슈가 이 행을 열 때 `true`로 바꾼다(컴포넌트를 채우는 같은 PR에서). 열린 행은 슬롯 시험의
 * 「아무것도 안 그린다」 단정에서 빠지고, 이 행을 부르는 합성 쪽 파일은 고치지 않는다.
 */
export const WALLPAPER_ROW_OPEN: boolean = true;

const GROUP_NAME = "appearance-wallpaper";

/**
 * 칩의 색은 core 표에서 온다(색 리터럴은 core에만 둔다). 정적 CSS도 JSX `style=`도 아니라 마운트할 때 CSS 변수 두 개로
 * 넘기고, 칠하는 규칙은 `wallpaper.css`의 `.wallpaper-chip`이 쥔다(값만 동적이고 속성은 스타일시트의 것이다).
 */
function Chip({
  shape,
  fill,
  badge,
  children,
}: {
  shape: "circle" | "tile";
  fill?: { color?: string; image?: string };
  badge?: ReactNode;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const color = fill?.color ?? "";
  const image = fill?.image ?? "";
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    for (const [name, value] of [
      ["--wallpaper-chip-color", color],
      ["--wallpaper-chip-image", image],
    ] as const) {
      if (value === "") element.style.removeProperty(name);
      else element.style.setProperty(name, value);
    }
  }, [color, image]);
  return (
    <span ref={ref} className="wallpaper-chip" data-shape={shape}>
      {children}
      <span className="wallpaper-chip-check" aria-hidden="true">
        <Check className="size-4" aria-hidden="true" />
      </span>
      {badge}
    </span>
  );
}

function Choice({
  label,
  name,
  selected,
  onSelect,
  testId,
  shape,
  fill,
  icon,
  badge,
  caption,
}: {
  label: string;
  name: string;
  selected: boolean;
  onSelect: () => void;
  testId: string;
  shape: "circle" | "tile";
  fill?: { color?: string; image?: string };
  icon?: ReactNode;
  badge?: ReactNode;
  caption: string;
}) {
  return (
    <label className="wallpaper-choice press text-meta text-ink">
      <input
        type="radio"
        name={name}
        checked={selected}
        onChange={onSelect}
        aria-label={label}
        data-testid={testId}
        className="sr-only"
      />
      <Chip shape={shape} fill={fill} badge={badge}>
        {selected ? null : icon}
      </Chip>
      <span className={cn("break-keep", selected && "font-semibold")}>{caption}</span>
    </label>
  );
}

// Native radio arrows also activate the next item. Replacing a saved photo needs
// an explicit Space or click, so arrows only move focus while a photo is selected.
function navigateSavedPhoto(event: KeyboardEvent<HTMLFieldSetElement>) {
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== "radio") return;
  const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
  if (!step) return;
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
  event.preventDefault();
  radios[(radios.indexOf(event.target) + step + radios.length) % radios.length].focus();
}

export function WallpaperRow() {
  const t = useFormatMessage();
  const appearance = useAppearance();
  const plan = useWallpaperPlan();
  const narrow = useNarrowWindow();
  const prefersReducedMotion = usePrefersReducedMotion();
  const photo = usePhotoView();
  const store = wallpaperStore();
  const fileInput = useRef<HTMLInputElement>(null);
  const labelId = useId();
  const descriptionId = useId();
  const statusId = useId();
  const motionLabelId = useId();
  const motionDescriptionId = useId();
  const [busy, setBusy] = useState(false);
  // 사진을 가져오지 못한 이유. 다음 선택에서 지운다.
  const [notice, setNotice] = useState<string | null>(null);
  // 움직이는 그림 거절 시 「멈춘 사진으로 쓰기」를 제공하기 위해 잠시 붙잡는 파일 참조.
  const [rejectedAnimated, setRejectedAnimated] = useState<{
    file: File;
    reason: AnimatedWallpaperRejectionReason;
  } | null>(null);

  const chosen = isKnownWallpaper(appearance.wallpaper) ? appearance.wallpaper : undefined;
  const unavailable = plan.treatment?.verdict === "unavailable";
  const photoChosen = chosen?.kind === "image";
  const isAnimatedPhoto =
    ANIMATED_WALLPAPER_OPEN &&
    photoChosen &&
    (plan.isAnimatedPhoto || (photo.status === "ready" && Boolean(photo.animatedDataUrl)));
  const animateWallpaper = isWallpaperAnimationEnabled(appearance);
  const reducedMotion = plan.reduceMotion || prefersReducedMotion;
  const lowPower = plan.lowPower;
  const crashGuardTripped = ANIMATED_WALLPAPER_OPEN && plan.crashGuardTripped;

  // 지금 배경이 왜 안 보이는지, 또는 어떤 모습인지 한 줄. 위가 아래보다 먼저다.
  const status = (() => {
    if (notice !== null) return { text: notice, tone: "danger" as const };
    if (photo.status === "missing") return { text: t(WALLPAPER_OFF_COPY_KEYS["no-photo"]), tone: "muted" as const };
    // 창 폭과 무관하게 참인 이유가 먼저다: 좁은 창에서 「대비 높이기」가 켜져 있는데 「넓은 창에서는 보여요」라고 하면, 창을 넓혀도
    // 안 보여서 거짓말이 된다(design-review 최종 L-2).
    const reason = plan.decision.reason;
    if (reason !== null) return { text: t(WALLPAPER_OFF_COPY_KEYS[reason]), tone: "muted" as const };
    if (unavailable) return { text: t(WALLPAPER_OFF_COPY_KEYS.unavailable), tone: "muted" as const };
    // 아무것도 고르지 않았으면 안 보이는 것이 정상이다: 좁은 창을 말할 일이 없다.
    if (narrow && chosen !== undefined) return { text: t(WALLPAPER_NARROW_COPY_KEY), tone: "muted" as const };
    if (plan.decision.live && !plan.behindConversation && plan.hasBand) return { text: t(WALLPAPER_BAND_COPY_KEY), tone: "muted" as const };
    if (plan.treatment?.verdict === "blurry") return { text: t(WALLPAPER_BLURRY_COPY_KEY), tone: "muted" as const };
    return null;
  })();

  function pick(action: () => void) {
    setNotice(null);
    setRejectedAnimated(null);
    action();
  }

  async function onFile(file: File | undefined) {
    if (file === undefined || busy) return;
    setBusy(true);
    setNotice(null);
    setRejectedAnimated(null);
    try {
      const result = await store.importPhoto(file, file.size);
      if (!result.ok) {
        if (result.reason === "unsupported-format") {
          setNotice(t(UNSUPPORTED_WALLPAPER_COPY_KEY));
        } else if (result.reason === "animated-rejected") {
          setNotice(t(ANIMATED_WALLPAPER_REJECTION_COPY_KEYS[result.rejection]));
          setRejectedAnimated({ file, reason: result.rejection });
        } else {
          setNotice(t(IMPORT_FAILURE_COPY_KEYS[result.reason]));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function onUseRejectedAsStill() {
    const target = rejectedAnimated;
    if (target === null || busy) return;
    setBusy(true);
    setNotice(null);
    setRejectedAnimated(null);
    try {
      const result = await store.importStillPhoto(target.file, target.file.size);
      if (!result.ok) {
        if (result.reason === "unsupported-format") setNotice(t(UNSUPPORTED_WALLPAPER_COPY_KEY));
        else if (result.reason === "animated-rejected") setNotice(t(ANIMATED_WALLPAPER_REJECTION_COPY_KEYS[result.rejection]));
        else setNotice(t(IMPORT_FAILURE_COPY_KEYS[result.reason]));
      }
    } finally {
      setBusy(false);
    }
  }

  function onTurnOffMotionAfterCrash() {
    updateAppearance({ animateWallpaper: false });
    wallpaperRuntime().clearCrashGuard();
  }

  const pane = plan.paneTreatment;
  const paneDisabled = narrow || plan.paneLockedOnMac || !plan.decision.live || !pane || pane.verdict === "unavailable";
  function paneNotice() {
    if (!chosen) return null;
    const reason = plan.decision.reason;
    if (reason === "reduce-transparency" || reason === "increase-contrast") return t("settings.appearance.behindSystem");
    if (plan.paneLockedOnMac) return t("settings.appearance.behindMac");
    if (reason === "no-photo") return t("settings.appearance.behindPhoto");
    if (!pane || reason === "unresolved") return t("settings.appearance.behindUnresolved");
    if (reason === "unavailable") return null; // The wallpaper status already explains the window-wide lock.
    if (narrow) return t("settings.appearance.behindNarrow");
    if (pane.verdict === "unavailable") return t("settings.appearance.behindUnavailable");
    if (plan.behindConversation && pane.verdict === "blurry") return t("settings.appearance.behindBlurry");
    return null;
  }
  const hint = paneNotice();

  const thumb = photo.status === "ready" ? photo.thumb : null;
  const mediaGroupTitle = ANIMATED_WALLPAPER_OPEN
    ? t("settings.appearance.wallpaperMediaGroup")
    : t(WALLPAPER_COPY_KEYS.photo);
  const pickMediaLabel = ANIMATED_WALLPAPER_OPEN
    ? photoChosen
      ? t("settings.appearance.wallpaperPickAnotherMedia")
      : t("settings.appearance.wallpaperPickMedia")
    : photoChosen
      ? t(WALLPAPER_COPY_KEYS.pickAnotherPhoto)
      : t(WALLPAPER_COPY_KEYS.pickPhoto);
  const tileLabel = isAnimatedPhoto
    ? t("settings.appearance.wallpaperAnimatedTileLabel")
    : t(WALLPAPER_COPY_KEYS.photo);
  const previewConversationPaint = plan.stillPaint ?? plan.paint;
  const wallpaperLabelText = t(WALLPAPER_COPY_KEYS.label);
  const wallpaperNoneText = t(WALLPAPER_COPY_KEYS.none);
  const wallpaperSolidText = t(WALLPAPER_COPY_KEYS.solid);
  const wallpaperPresetText = t(WALLPAPER_COPY_KEYS.preset);

  return (
    <>
      <SettingsRow
        label={wallpaperLabelText}
        description={t(WALLPAPER_COPY_KEYS.description)}
        labelId={labelId}
        descriptionId={descriptionId}
        testId="wallpaper-row"
      >
        {/* 늘 그려 둔다(고른 것이 없으면 잠긴다): 처음 고르는 순간 단추가 생겨 좁은 폭에서 칩이 아래로 밀리지 않게. */}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="tap-target"
          disabled={chosen === undefined}
          onClick={() => pick(() => store.reset())}
          data-testid="wallpaper-reset"
        >
          {t(WALLPAPER_COPY_KEYS.reset)}
        </Button>
      </SettingsRow>
      <div className="settings-row" data-stack="" data-align="start" data-testid="wallpaper-choices">
        <fieldset
          data-testid="wallpaper-choice"
          disabled={unavailable}
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          onKeyDown={photoChosen ? navigateSavedPhoto : undefined}
          aria-busy={busy}
          className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
        >
          <legend className="sr-only">{wallpaperLabelText}</legend>
          {/* 「기본」은 단색이 아니다: 폰처럼 자기 줄로 맨 위에 둔다(패리티). */}
          <div className="flex min-w-0 flex-wrap items-start gap-4">
            <Choice
              label={`${wallpaperLabelText} ${wallpaperNoneText}`}
              name={GROUP_NAME}
              selected={chosen === undefined}
              onSelect={() => pick(() => store.reset())}
              testId="wallpaper-none"
              shape="circle"
              icon={<ImageOff className="size-4 text-ink-muted" aria-hidden="true" />}
              caption={wallpaperNoneText}
            />
            <div className="flex min-h-control-lg items-center">
              <p className="break-keep text-meta text-ink-muted">{t(WALLPAPER_COPY_KEYS.noneDetail)}</p>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-meta font-semibold text-ink-muted">{wallpaperSolidText}</p>
            <div className="flex flex-wrap gap-4">
              {SOLID_IDS.map((id: SolidId) => {
                const solidLabel = t(WALLPAPER_SOLID_LABEL_KEYS[id]);
                return (
                  <Choice
                    key={id}
                    label={`${wallpaperSolidText} ${solidLabel}`}
                    name={GROUP_NAME}
                    selected={chosen?.kind === "solid" && chosen.id === id}
                    onSelect={() => pick(() => store.choose({ kind: "solid", id }))}
                    testId={`wallpaper-solid-${id}`}
                    shape="circle"
                    fill={{ color: WALLPAPER_SOLIDS[id].hex }}
                    caption={solidLabel}
                  />
                );
              })}
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-meta font-semibold text-ink-muted">{wallpaperPresetText}</p>
            <div className="flex flex-wrap gap-4">
              {PRESET_IDS.map((id: PresetId) => {
                const presetLabel = t(WALLPAPER_PRESET_LABEL_KEYS[id]);
                return (
                  <Choice
                    key={id}
                    label={`${wallpaperPresetText} ${presetLabel}`}
                    name={GROUP_NAME}
                    selected={chosen?.kind === "preset" && chosen.id === id}
                    onSelect={() => pick(() => store.choose({ kind: "preset", id }))}
                    testId={`wallpaper-preset-${id}`}
                    shape="tile"
                    fill={{ color: WALLPAPER_PRESETS[id].fallback, image: WALLPAPER_PRESETS[id].gradient }}
                    caption={presetLabel}
                  />
                );
              })}
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-meta font-semibold text-ink-muted">{mediaGroupTitle}</p>
            <div className="flex flex-wrap items-start gap-4">
              {photoChosen ? (
                <Choice
                  label={tileLabel}
                  name={GROUP_NAME}
                  selected
                  onSelect={() => undefined}
                  testId="wallpaper-photo"
                  shape="tile"
                  fill={thumb !== null ? { image: `url("${thumb}")` } : undefined}
                  icon={<ImageIcon className="size-4 text-ink-muted" aria-hidden="true" />}
                  badge={
                    isAnimatedPhoto ? (
                      <span
                        role="img"
                        aria-label={t("settings.appearance.wallpaperAnimatedBadgeLabel")}
                        data-testid="wallpaper-motion-badge"
                        className="wallpaper-chip-motion"
                      >
                        <Play className="size-2 fill-current" aria-hidden="true" />
                      </span>
                    ) : null
                  }
                  caption={tileLabel}
                />
              ) : null}
              <div className="flex min-h-control-lg items-center">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="tap-target"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={() => fileInput.current?.click()}
                  data-testid="wallpaper-pick-photo"
                >
                  <ImagePlus aria-hidden="true" />
                  {busy ? t(WALLPAPER_COPY_KEYS.busyPhoto) : pickMediaLabel}
                </Button>
              </div>
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                tabIndex={-1}
                className="sr-only"
                aria-hidden="true"
                data-testid="wallpaper-file-input"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  // 같은 사진을 다시 골라도 변경 이벤트가 오도록 비운다.
                  event.currentTarget.value = "";
                  void onFile(file);
                }}
              />
            </div>
            <p className="break-keep text-meta text-ink-muted">
              {ANIMATED_WALLPAPER_OPEN
                ? photoChosen
                  ? t("settings.appearance.wallpaperMediaPrivacyWithReplace")
                  : t("settings.appearance.wallpaperMediaPrivacy")
                : `${t(WALLPAPER_COPY_KEYS.privacy)}${photoChosen ? ` ${t(WALLPAPER_COPY_KEYS.replaceNote)}` : ""}`}
            </p>
          </div>
        </fieldset>
        {/* 지금 배경이 왜 안 보이는지·어떤 모습인지 한 줄. 같은 행의 맨 아래에 서서 위의 안내 문장들과 한 덩어리로 읽힌다.
            알림 영역은 내용이 없을 때도 DOM에 있어야 한다(없던 영역이 내용과 함께 생기면 보조기기가 읽지 않는 일이 잦다).
            비었을 때는 `empty:hidden`이라 자리를 차지하지 않는다. */}
        <p
          role="status"
          id={statusId}
          data-testid="wallpaper-status"
          className={cn(
            "flex items-start gap-2 break-keep text-meta empty:hidden",
            status !== null && status.tone === "danger" ? "text-danger" : "text-ink"
          )}
        >
          {status !== null ? (
            <>
              <Info className="mt-px size-4 shrink-0" aria-hidden="true" />
              <span>{status.text}</span>
            </>
          ) : null}
        </p>
        {rejectedAnimated !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="tap-target"
              disabled={busy}
              onClick={() => void onUseRejectedAsStill()}
              data-testid="wallpaper-use-as-still"
            >
              {t("settings.appearance.wallpaperUseAsStill")}
            </Button>
          </div>
        ) : null}
      </div>
      {ANIMATED_WALLPAPER_OPEN ? (
        <SettingsRow
          label={t("settings.appearance.wallpaperMotionLabel")}
          description={
            <>
              {t("settings.appearance.wallpaperMotionDescription")}
              {reducedMotion ? (
                <span className="mt-1 flex items-start gap-1 text-ink" data-testid="wallpaper-motion-reason">
                  <Info className="mt-px size-4 shrink-0" aria-hidden="true" />
                  <span>{t("settings.appearance.wallpaperMotionReducedMotion")}</span>
                </span>
              ) : null}
              {!reducedMotion && lowPower ? (
                <span className="mt-1 flex items-start gap-1 text-ink" data-testid="wallpaper-motion-reason">
                  <Info className="mt-px size-4 shrink-0" aria-hidden="true" />
                  <span>{t("settings.appearance.wallpaperMotionLowPower")}</span>
                </span>
              ) : null}
              {crashGuardTripped ? (
                <span className="mt-1 flex flex-wrap items-center gap-2 text-danger" data-testid="wallpaper-crash-guard-reason">
                  <span className="flex items-start gap-1">
                    <Info className="mt-px size-4 shrink-0" aria-hidden="true" />
                    <span>{t("settings.appearance.wallpaperMotionCrashGuard")}</span>
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="tap-target"
                    onClick={onTurnOffMotionAfterCrash}
                    data-testid="wallpaper-crash-guard-turn-off"
                  >
                    {t("settings.appearance.wallpaperMotionTurnOff")}
                  </Button>
                </span>
              ) : null}
            </>
          }
          labelId={motionLabelId}
          descriptionId={motionDescriptionId}
          testId="wallpaper-motion-row"
          keep
        >
          <Switch
            checked={animateWallpaper}
            disabled={reducedMotion}
            labelledBy={motionLabelId}
            describedBy={motionDescriptionId}
            testId="wallpaper-motion-toggle"
            onCheckedChange={(on) => {
              updateAppearance({ animateWallpaper: on });
              if (!on && crashGuardTripped) wallpaperRuntime().clearCrashGuard();
            }}
          />
        </SettingsRow>
      ) : null}
      {WALLPAPER_BEHIND_CONVERSATION_ROW_OPEN && (
        <SettingsRow
          label={t("settings.appearance.behindConversation")}
          description={
            <>
              {!chosen ? t("settings.appearance.behindChoose") : !paneDisabled && t("settings.appearance.behindHint")}
              {hint && <span className="flex items-start gap-1">
                <Info className="mt-px size-4 shrink-0" aria-hidden="true" />
                {hint}
              </span>}
            </>
          }
          labelId="behind-label"
          descriptionId="behind-hint"
          testId="conversation-backdrop-row"
          keep
        >
          <Switch
            checked={plan.behindConversation && !narrow}
            disabled={paneDisabled}
            labelledBy="behind-label"
            describedBy={chosen && plan.decision.reason === "unavailable" && !hint ? statusId : "behind-hint"}
            testId="conversation-backdrop-toggle"
            onCheckedChange={(on) => {
              if (chosen) updateAppearance({ wallpaper: { ...chosen, behindConversation: on ? true : undefined } });
            }}
          />
        </SettingsRow>
      )}
      {chosen && (
        <SettingsRow
          label={t("settings.appearance.wallpaperPreview")}
          description={t("settings.appearance.wallpaperPreviewHint")}
          testId="wallpaper-preview-row"
          stack
        >
          <div aria-hidden="true" className="wallpaper-mini canvas-gradient">
            {plan.paint && !narrow && <WallpaperSurface paint={plan.paint} scrim="canvas" />}
            <div className="wallpaper-mini-sidebar flex flex-col gap-2 p-2">
              <span className="h-2 w-full rounded-full bg-ink" />
              <span className="h-1 w-3/4 rounded-full bg-icon" />
              <span className="h-1 w-1/2 rounded-full bg-icon" />
            </div>
            <div className="flex flex-col overflow-hidden rounded-md bg-pane">
              <div className="bg-pane p-2"><div className="h-2 w-1/2 rounded-full bg-ink" /></div>
              <div className="relative isolate flex flex-1 flex-col justify-center gap-2 p-2">
                {plan.behindConversation && previewConversationPaint && !narrow && (
                  <WallpaperSurface paint={previewConversationPaint} scrim="pane" />
                )}
                <span className="h-2 w-1/2 rounded-full bg-ink" />
                <span className="h-1 w-3/4 rounded-full bg-ink-muted" />
                <span className="h-2 w-1/3 rounded-full bg-ink" />
                <span className="h-1 w-2/3 rounded-full bg-ink-muted" />
              </div>
              <div className="m-2 h-4 rounded-full border border-line-strong bg-surface" />
            </div>
          </div>
        </SettingsRow>
      )}
    </>
  );
}
