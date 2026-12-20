import type { LocaleService } from "@momo/core/i18n";

// 「유리 배경」 행의 문구 (AP-3 #4190, 청사진 §5.3-e 문구 표). 컴포넌트 파일이 객체를 내보내면 빠른 새로
// 고침 규칙(`react-refresh/only-export-components`)이 경고하므로 문구는 이 파일에 둔다. 행과 시험이 같은
// 문장을 읽는다.

export function createGlassCopy(formatMessage: LocaleService["formatMessage"]) {
  return {
    label: formatMessage("settings.glass.label"),
    supported: formatMessage("settings.glass.supported"),
    unsupported: formatMessage("settings.glass.unsupported"),
    unusable: formatMessage("settings.glass.unusable"),
    wallpaper: formatMessage("settings.glass.wallpaper"),
    failed: formatMessage("settings.glass.failed"),
    reducedTransparency: formatMessage("settings.glass.reducedTransparency"),
    opacityLabel: formatMessage("settings.glass.opacityLabel"),
    opacityHint: (min: number): string => formatMessage("settings.glass.opacityHint", { min: String(min) }),
    valueText: (percent: number): string => formatMessage("settings.glass.valueText", { percent: String(percent) }),
    reset: formatMessage("settings.glass.reset"),
  } as const;
}
