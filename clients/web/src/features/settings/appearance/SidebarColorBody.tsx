import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { AppearanceOverrides } from "@momo/core/design/appearance";
import type { PlainMessageKey } from "@momo/core/i18n";
import { parseHex } from "@momo/core/design/color";
import { effectiveScheme } from "@momo/core/design/themeResolve";
import type { Mode } from "@momo/core/design/themes";
import type { RowReason } from "@momo/core/design/userThemeDerive";
import { themeModes, updateAppearance, useAppearance, useSystemScheme } from "@/design/theme";
import { bandVerdict, type BandVerdict } from "@/design/themes/derived";
import { paintElement } from "@/design/themes/paint";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { useUserThemes } from "@/design/userThemes";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";
import { bandNextKey } from "./bandNext";
import type { SIDEBAR_COLOR_ROW_TEST_ID } from "./SidebarColorRow";

// 설정 화면 조각에서 값을 가져오지 않는다(까닭은 `MyThemesBody.tsx`의 같은 자리). 이름이 어긋나면 타입 검사가 빨개진다.
const ROW_TEST_ID: typeof SIDEBAR_COLOR_ROW_TEST_ID = "sidebar-color-row";

// 「사이드바 색」 줄의 몸통(#6186). **지연 청크**다(`SidebarColorRow`가 싣는다). 머리말은 `SidebarColorRow.tsx`.
//
// 판정은 적용기와 같은 함수(`bandVerdict` → `lookVarsFor`)가 한다: 줄이 받아들인 띠는 적용 결과에 실제로 선다. 고치는 모드도
// 루트 스탬프와 같은 조회(`themeModes`)로 정한다(다크만 있는 바탕 위의 내 테마는 다크 값만 고친다).

function reasonKey(reason: RowReason): PlainMessageKey {
  if (reason === "band") return "settings.myTheme.reasonBand";
  if (reason === "invalid-hex") return "settings.myTheme.reasonInvalidHex";
  return "settings.myTheme.reasonUnreachable";
}

/** 띠 색 견본(편집기의 색 견본과 같은 둥근 점). 누르는 것이 아니다. */
function Swatch({ band }: { band: string }) {
  const node = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (node.current) paintElement(node.current, { "--signal": band });
  }, [band]);
  return <span ref={node} aria-hidden="true" className="size-6 shrink-0 rounded-full border border-line-strong bg-signal" data-testid="sidebar-color-swatch" />;
}

export default function SidebarColorBody() {
  const t = useFormatMessage();
  const appearance = useAppearance();
  const system = useSystemScheme();
  // 내 테마의 모드 · 색은 목록에서 온다: 목록이 바뀌면 다시 잰다.
  const themes = useUserThemes();
  const modes = themeModes(appearance.theme);
  const shown: Mode = effectiveScheme(appearance.scheme, modes) ?? system;
  const [picked, setPicked] = useState<Mode | null>(null);
  const mode: Mode = modes.length === 1 ? modes[0] : (picked ?? shown);
  const stored = appearance.overrides?.[mode]?.band;
  const [text, setText] = useState<string>(stored ?? "");
  const [reason, setReason] = useState<RowReason | null>(null);
  const [seen, setSeen] = useState({ mode, stored });
  const id = useId();
  // 모드가 바뀌거나 다른 길(편집기 저장 · 초기화)이 값을 바꾸면 입력을 그 값으로 다시 맞춘다.
  if (seen.mode !== mode || seen.stored !== stored) {
    setSeen({ mode, stored });
    setText(stored ?? "");
    setReason(null);
  }
  const verdict = useMemo<BandVerdict | null>(
    () => (stored ? bandVerdict(appearance, mode, stored) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 목록이 바뀌면(내 테마를 고쳐 저장) 같은 외양이라도 다시 잰다.
    [appearance, mode, stored, themes]
  );
  // 저장한 띠가 지금은 서지 못한다(강조색 · 테마를 바꿨다): 적용기는 띠 없이 서므로 까닭을 말한다.
  const shownReason = reason ?? (verdict && !verdict.ok ? verdict.reason : null);

  const write = (next: AppearanceOverrides) =>
    updateAppearance({ overrides: next.light || next.dark ? next : undefined });

  const onChange = (value: string) => {
    setText(value);
    if (!parseHex(value)) {
      setReason(value.trim() === "" ? null : "invalid-hex");
      return;
    }
    const band = value.trim().toUpperCase();
    const result = bandVerdict(appearance, mode, band);
    if (!result.ok) {
      setReason(result.reason);
      return;
    }
    setReason(null);
    write({ ...appearance.overrides, [mode]: { band } });
  };

  const reset = () => {
    const next: AppearanceOverrides = { ...appearance.overrides };
    delete next[mode];
    setReason(null);
    setText("");
    write(next);
  };

  const label = t("settings.sidebarColor.label");
  return (
    <SettingsRow
      label={<label htmlFor={id}>{label}</label>}
      description={
        <>
          <span className="block">{t("settings.sidebarColor.hint")}</span>
          {shownReason ? (
            <span id={`${id}-note`} className="block text-danger" role="status" data-testid="sidebar-color-reason">
              {t(reasonKey(shownReason))}
              {bandNextKey(shownReason) ? ` ${t(bandNextKey(shownReason)!)}` : ""}
            </span>
          ) : null}
        </>
      }
      testId={ROW_TEST_ID}
      stack
    >
      {/* 컨트롤이 여럿이라(모드 · 견본 · 입력 · 처음 값으로) 처음부터 라벨 아래에 서고(`stack`), 좁은 카드에서는 줄을 바꾼다: 라벨이 눌리거나 어느 것도 카드 밖으로 밀리지 않는다. */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {modes.length === 2 ? (
          <SegmentedControl
            legend={t("settings.myTheme.modeLegend")}
            options={[
              { value: "light", label: t("settings.myTheme.modeLight") },
              { value: "dark", label: t("settings.myTheme.modeDark") },
            ]}
            value={mode}
            onValueChange={setPicked}
            testId="sidebar-color-mode"
          />
        ) : null}
        <div className="flex min-w-0 items-center gap-2">
          {verdict?.ok ? <Swatch band={verdict.band} /> : null}
          <Input
            id={id}
            value={text}
            placeholder={t("settings.sidebarColor.none")}
            onChange={(event) => onChange(event.currentTarget.value)}
            aria-invalid={shownReason ? true : undefined}
            aria-describedby={shownReason ? `${id}-note` : undefined}
            spellCheck={false}
            autoComplete="off"
            maxLength={7}
            className="w-hex-field font-mono aria-invalid:border-danger"
            data-testid="sidebar-color-input"
          />
        </div>
        {stored ? (
          <Button type="button" variant="ghost" size="sm" onClick={reset} aria-label={t("settings.myTheme.resetLabel", { role: label })} data-testid="sidebar-color-reset">
            <RotateCcw aria-hidden="true" />
            {t("settings.myTheme.reset")}
          </Button>
        ) : null}
      </div>
    </SettingsRow>
  );
}
