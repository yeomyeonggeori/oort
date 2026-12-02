import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { AppearanceOverrides } from "@momo/core/design/appearance";
import type { PlainMessageKey } from "@momo/core/i18n";
import { parseHex } from "@momo/core/design/color";
import { effectiveScheme, modesOf } from "@momo/core/design/themeResolve";
import { isThemeId, type Mode } from "@momo/core/design/themes";
import { userThemeIdOf, type UserTheme, type UserThemeBase } from "@momo/core/design/userTheme";
import type { RowReason } from "@momo/core/design/userThemeDerive";
import { cn } from "@/design/lib/cn";
import { updateAppearance, useAppearance, useSystemScheme } from "@/design/theme";
import { deriveUserThemeMode, firstPartyBandFor } from "@/design/themes/derived";
import { paintElement } from "@/design/themes/paint";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { getUserTheme } from "@/design/userThemes";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";
import { SIDEBAR_COLOR_ROW_TEST_ID } from "./SidebarColorRow";

// 「사이드바 색」 줄의 몸통(#6186). **지연 청크**다(`SidebarColorRow`가 싣는다). 머리말은 `SidebarColorRow.tsx`.

type Verdict = { ok: true; band: string; onBand: string } | { ok: false; reason: RowReason };

/** 지금 테마 위에 이 모드의 띠를 깔 수 있는가. 첫 파티는 정적 표 위의 띠, 그 밖은 내 테마와 같은 파생이다. */
function judge(theme: string, signal: Parameters<typeof firstPartyBandFor>[2], mode: Mode, band: string): Verdict {
  if (isThemeId(theme)) {
    const result = firstPartyBandFor(theme, mode, signal, band);
    return result.ok ? { ok: true, band: result.band, onBand: result.vars["--on-band"] } : { ok: false, reason: result.reason };
  }
  const userId = userThemeIdOf(theme as UserThemeBase);
  const mine = userId !== null ? getUserTheme(userId) : undefined;
  let source: Pick<UserTheme, "base" | "signal" | "overrides"> = mine
    ? { ...mine, signal }
    : { base: theme as UserThemeBase, signal, overrides: {} };
  // 띠를 깔기 전부터 고른 강조색이 이 테마에서 서지 못했으면(화면은 이미 테마의 기본 강조색이다) 그 강조색으로 띠를 재지 않는다:
  // 띠 탓이 아닌 거절을 띠에 돌리지 않으려고, 화면에 서 있는 강조색으로 잰다(적용기 `lookVarsFor`와 같은 물러섬).
  if (!deriveUserThemeMode(source, mode).ok) source = { ...source, signal: mine ? mine.signal : null };
  const result = deriveUserThemeMode({ ...source, overrides: { ...source.overrides, [mode]: { ...source.overrides[mode], band } } }, mode);
  const tokens = result.derived?.tokens.band;
  if (result.ok && tokens) return { ok: true, band: tokens.band, onBand: tokens["on-band"] };
  const reason = Object.values(result.rows).find((row) => row.status === "rejected")?.reason ?? "unreachable";
  return { ok: false, reason };
}

function reasonKey(reason: RowReason): PlainMessageKey {
  if (reason === "band") return "settings.myTheme.reasonBand";
  if (reason === "invalid-hex") return "settings.myTheme.reasonInvalidHex";
  return "settings.myTheme.reasonUnreachable";
}

function Swatch({ band, onBand, label }: { band: string; onBand: string; label: string }) {
  const node = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (node.current) paintElement(node.current, { "--signal": band, "--on-signal": onBand });
  }, [band, onBand]);
  return (
    <span ref={node} aria-hidden="true" className="flex h-control-sm items-center rounded-full bg-signal px-3 text-meta font-semibold text-on-signal" data-testid="sidebar-color-swatch">
      {label}
    </span>
  );
}

export default function SidebarColorBody() {
  const t = useFormatMessage();
  const appearance = useAppearance();
  const system = useSystemScheme();
  const mode: Mode = effectiveScheme(appearance.scheme, modesOf(appearance.theme)) ?? system;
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
  const verdict = useMemo<Verdict | null>(
    () => (stored ? judge(appearance.theme, appearance.signal, mode, stored) : null),
    [appearance.theme, appearance.signal, mode, stored]
  );

  const write = (next: AppearanceOverrides) =>
    updateAppearance({ overrides: next.light || next.dark ? next : undefined });

  const onChange = (value: string) => {
    setText(value);
    if (!parseHex(value)) {
      setReason(value.trim() === "" ? null : "invalid-hex");
      return;
    }
    const band = value.trim().toUpperCase();
    const result = judge(appearance.theme, appearance.signal, mode, band);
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
          <span className="block">{t(mode === "light" ? "settings.sidebarColor.nowLight" : "settings.sidebarColor.nowDark")}</span>
          <span className="block">{t("settings.sidebarColor.note")}</span>
          {reason ? (
            <span id={`${id}-note`} className="block text-danger" role="status" data-testid="sidebar-color-reason">
              {t(reasonKey(reason))}
            </span>
          ) : null}
        </>
      }
      testId={SIDEBAR_COLOR_ROW_TEST_ID}
      align="start"
      keep
    >
      {verdict?.ok ? <Swatch band={verdict.band} onBand={verdict.onBand} label={label} /> : null}
      <Input
        id={id}
        value={text}
        placeholder={t("settings.sidebarColor.none")}
        onChange={(event) => onChange(event.currentTarget.value)}
        aria-invalid={reason ? true : undefined}
        aria-describedby={reason ? `${id}-note` : undefined}
        spellCheck={false}
        autoComplete="off"
        maxLength={7}
        className={cn("w-28 font-mono")}
        data-testid="sidebar-color-input"
      />
      {stored ? (
        <Button type="button" variant="ghost" size="sm" onClick={reset} aria-label={t("settings.myTheme.resetLabel", { role: label })} data-testid="sidebar-color-reset">
          <RotateCcw aria-hidden="true" />
          {t("settings.myTheme.reset")}
        </Button>
      ) : null}
    </SettingsRow>
  );
}
