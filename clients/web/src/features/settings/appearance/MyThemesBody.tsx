import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { MoreHorizontal, Plus, RotateCcw } from "lucide-react";
import type { SignalChoice } from "@momo/core/design/appearance";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import { parseHex } from "@momo/core/design/color";
import { effectiveScheme } from "@momo/core/design/themeResolve";
import { DEFAULT_THEME_ID, THEME_LABELS, isThemeId, type Mode } from "@momo/core/design/themes";
import {
  USER_THEME_MAX,
  USER_THEME_ROLES,
  isUserThemeBase,
  nextUserThemeId,
  normalizeUserThemeName,
  serializeUserTheme,
  userThemeIdOf,
  userThemeRef,
  type UserTheme,
  type UserThemeBase,
  type UserThemeOrigin,
  type UserThemeOverrideKey,
  type UserThemeRole,
} from "@momo/core/design/userTheme";
import type { RowOutcome, RowReason, UserModeResult } from "@momo/core/design/userThemeDerive";
import { catalogEntry } from "@momo/core/design/deriveCatalog";
import { cn } from "@/design/lib/cn";
import { releaseUserTheme, updateAppearance, useAppearance, useSystemScheme } from "@/design/theme";
import { baseModes, deriveUserThemeMode, userPaintFor } from "@/design/themes/derived";
import { clearElementPaint, paintElement } from "@/design/themes/paint";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { Input } from "@/design/ui/input";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { useUserThemes } from "@/design/userThemes";
import {
  deleteUserTheme,
  renameUserTheme,
  storeUserTheme,
  type RenameUserThemeResult,
  type StoreUserThemeRefusal,
} from "@/design/userThemesWrite";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { PreviewLayer } from "../shell/ThemePreviewCard";
import { bandNextKey } from "./bandNext";
import type { MY_THEMES_CARD_TEST_ID } from "./myThemeIds";
import { ThemeTile } from "./ThemeTile";

// 설정 화면 조각(`SettingsRoute`)에서 값을 가져오지 않는다: 하나라도 가져오면 이 지연 조각이 설정 전체의 파일 이름 예순 개를
// 함께 달고 나간다(gzip 1 KB 안팎, `gates/gate-theme-bundle.mjs`). 그래서 카드와 함께 쓰는 시험 자리 이름은 타입으로만 맞춘다.
const TEST_ID = {
  row: "my-themes-row",
  create: "my-themes-create",
  editor: "my-theme-editor",
} satisfies Partial<typeof MY_THEMES_CARD_TEST_ID>;

// 「내 테마」 카드의 몸통(꾸미기 CZ-2 #6186, 시안 4 C2). **지연 청크**다(`MyThemesCard`가 싣는다).
//
// 타일은 갤러리의 `ThemeTile`을 그대로 쓴다(같은 라디오 그룹 문법 · 같은 미니어처, 색은 `paintFor`가 내 테마를 파생해 칠한다).
// 고르면 바로 적용된다. 편집기는 카드가 그 자리에서 펼쳐지는 것이고(C2 정할 것 ④ 가), 고치는 동안의 색은 **미리보기 한 장에만**
// 보이며 「저장」을 눌러야 앱 전체가 바뀐다(정할 것 ① 가): 초안은 루트 변수도 저장소도 만지지 않는다.
//
// 색 입력은 글자(#RRGGBB)가 정본이다(색 판은 그리지 않았다, 시안의 「못 그린 것」). 그래서 키보드만으로 열 줄을 모두 고친다.
// 줄마다 엔진의 판정(그대로 · 조정 · 거절)을 문장으로 말하고, 거절된 줄이 하나라도 있으면 「저장」이 잠긴다.

type Texts = Partial<Record<Mode, Partial<Record<UserThemeOverrideKey, string>>>>;

interface Draft {
  readonly id: string;
  readonly isNew: boolean;
  readonly base: UserThemeBase;
  /** 지금 고른 강조색(편집을 시작할 때는 그 테마 · 지금 모양의 강조색, 프리셋일 수 있다). `null`이면 바탕 테마의 기본 강조색이다. */
  readonly signal: SignalChoice;
  readonly name: string;
  /** 강조색 줄에 적은 글(두 모드 공통). `undefined`면 적지 않았다(위 `signal`이 선다). */
  readonly signalText: string | undefined;
  /** 줄에 적은 글(모드별). 없는 칸은 적지 않은 줄이다. */
  readonly texts: Texts;
  /** 고치기: 편집을 시작할 때의 기록(`serializeUserTheme`). 저장할 때 그 사이 다른 탭이 고쳤는지 잰다. 새로 만들기는 없다. */
  readonly expected?: string;
  /** 이 초안 한 번의 표(편집기 열 때마다 새 수). 저장이 끝났을 때 닫을 편집기가 이 초안의 것인지 잰다. */
  readonly serial: number;
}

let draftSerial = 0;

/** 바탕 테마 그대로(고친 색 · 고른 강조색 없이)의 모드별 결과. 「처음 값」이 이것이다. */
type Bases = Partial<Record<Mode, UserModeResult>>;

const sameHex = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function formatOriginDate(locale: LocaleService, ms: number): string {
  try {
    return locale.formatDate(ms, { month: "short", day: "numeric" });
  } catch {
    return new Date(ms).toISOString().slice(5, 10);
  }
}

function originLine(
  origin: UserThemeOrigin | undefined,
  locale: LocaleService,
  t: ReturnType<typeof useFormatMessage>
): string | null {
  if (!origin) return null;
  if (origin.kind === "received") {
    return origin.edited
      ? t("settings.myTheme.originStartedFrom", { name: origin.from })
      : t("settings.myTheme.originReceived", { name: origin.from, date: formatOriginDate(locale, origin.receivedAtMs) });
  }
  return origin.edited ? t("settings.myTheme.originMine") : t("settings.myTheme.originFile", { file: origin.fileName });
}

const ROLE_KEYS: Readonly<Record<UserThemeRole, { label: PlainMessageKey; hint: PlainMessageKey }>> = {
  signal: { label: "settings.myTheme.roleSignal", hint: "settings.myTheme.roleSignalHint" },
  canvas: { label: "settings.myTheme.roleCanvas", hint: "settings.myTheme.roleCanvasHint" },
  surface: { label: "settings.myTheme.roleSurface", hint: "settings.myTheme.roleSurfaceHint" },
  ink: { label: "settings.myTheme.roleInk", hint: "settings.myTheme.roleInkHint" },
  "ink-muted": { label: "settings.myTheme.roleInkMuted", hint: "settings.myTheme.roleInkMutedHint" },
  agent: { label: "settings.myTheme.roleAgent", hint: "settings.myTheme.roleAgentHint" },
  ok: { label: "settings.myTheme.roleOk", hint: "settings.myTheme.roleOkHint" },
  warn: { label: "settings.myTheme.roleWarn", hint: "settings.myTheme.roleWarnHint" },
  danger: { label: "settings.myTheme.roleDanger", hint: "settings.myTheme.roleDangerHint" },
  band: { label: "settings.myTheme.roleBand", hint: "settings.myTheme.roleBandHint" },
};

function refusalKey(reason: StoreUserThemeRefusal): PlainMessageKey {
  switch (reason) {
    case "full":
      return "settings.myTheme.full";
    case "storage":
      return "settings.myTheme.storageFailed";
    case "gone":
      return "settings.myTheme.gone";
    case "conflict":
      return "settings.myTheme.conflict";
    default:
      return "settings.myTheme.reasonUnreachable";
  }
}

function reasonKey(role: UserThemeRole, reason: RowReason, mode: Mode): PlainMessageKey {
  switch (reason) {
    case "invalid-hex":
      return "settings.myTheme.reasonInvalidHex";
    case "near-agent":
      return "settings.myTheme.reasonNearAgent";
    case "near-danger":
      return "settings.myTheme.reasonNearDanger";
    case "hue":
      return role === "ok" ? "settings.myTheme.reasonHueOk" : role === "warn" ? "settings.myTheme.reasonHueWarn" : "settings.myTheme.reasonHueDanger";
    case "mode":
      return mode === "light" ? "settings.myTheme.reasonModeLight" : "settings.myTheme.reasonModeDark";
    case "hosts":
      return "settings.myTheme.reasonHosts";
    case "band":
      return "settings.myTheme.reasonBand";
    default:
      return "settings.myTheme.reasonUnreachable";
  }
}

const hexOrNull = (text: string | undefined): string | null =>
  text !== undefined && parseHex(text) ? text.trim().toUpperCase() : null;

/**
 * 초안의 글을 내 테마 값으로. 형식이 틀린 글은 값에서 빼고 `invalid`에 적는다(그 줄은 거절로 보인다). 처음 값(바탕 테마의 값)과
 * 같은 글은 고친 것이 아니다: 값에 넣지 않는다(덮어쓰기로 저장되지 않고, 바뀐 줄로 세지 않는다).
 */
function themeOf(draft: Draft, bases: Bases): { theme: UserTheme; invalid: Set<string> } {
  const invalid = new Set<string>();
  const overrides: Partial<Record<Mode, Partial<Record<UserThemeOverrideKey, string>>>> = {};
  for (const mode of ["light", "dark"] as const) {
    for (const [role, text] of Object.entries(draft.texts[mode] ?? {})) {
      const hex = hexOrNull(text);
      if (hex === null) invalid.add(`${mode}:${role}`);
      else if (!sameHex(hex, bases[mode]?.rows[role as UserThemeOverrideKey].used)) (overrides[mode] ??= {})[role as UserThemeOverrideKey] = hex;
    }
  }
  let signal = draft.signal;
  if (draft.signalText !== undefined) {
    const hex = hexOrNull(draft.signalText);
    const modes = Object.values(bases);
    if (hex === null) invalid.add("signal");
    else signal = modes.length > 0 && modes.every((result) => sameHex(hex, result?.rows.signal.used)) ? null : { custom: hex };
  }
  return {
    theme: { id: draft.id, name: draft.name, base: draft.base, signal, overrides },
    invalid,
  };
}

function baseLabel(base: UserThemeBase): string {
  if (isThemeId(base)) return THEME_LABELS[base];
  return catalogEntry(base.slice("catalog:".length))?.label ?? base;
}

/** 칠한 칸 하나(색 견본 · 미리보기). 변수는 CSSOM으로 꽂고 바뀔 때 이전 변수를 걷는다(줄 안 `style=` 없음). */
function Painted({
  vars,
  className,
  children,
}: {
  vars: Readonly<Record<string, string | undefined>> | null;
  className: string;
  children?: React.ReactNode;
}) {
  const node = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = node.current;
    if (!el || !vars) return;
    paintElement(el, vars);
    return () => clearElementPaint(el, vars);
  }, [vars]);
  return (
    <span ref={node} aria-hidden="true" className={className}>
      {children}
    </span>
  );
}

function RoleRow({
  role,
  mode,
  value,
  edited,
  outcome,
  shiftedTo,
  invalid,
  onChange,
  onReset,
  disabled,
}: {
  role: UserThemeRole;
  mode: Mode;
  value: string;
  edited: boolean;
  outcome: RowOutcome;
  /** 고치지 않은 줄인데 다른 줄 때문에 엔진이 옮긴 색(처음 값과 다르게 선다). */
  shiftedTo: string | null;
  invalid: boolean;
  onChange: (text: string) => void;
  onReset: () => void;
  /** 저장을 기다리는 동안 잠근다. */
  disabled: boolean;
}) {
  const t = useFormatMessage();
  const id = useId();
  const label = t(ROLE_KEYS[role].label);
  // 견본은 화면에 실제로 설 색이다(조정된 줄은 맞춘 색, 틀린 글은 고치기 전 색).
  const swatch = outcome.used ?? hexOrNull(value);
  const rejected = invalid || outcome.status === "rejected";
  const next = role === "band" && outcome.status === "rejected" ? bandNextKey(outcome.reason) : null;
  const message = invalid
    ? t("settings.myTheme.reasonInvalidHex")
    : outcome.status === "rejected" && outcome.reason
      ? `${t(reasonKey(role, outcome.reason, mode))}${next ? ` ${t(next)}` : ""}`
      : outcome.status === "adjusted" && outcome.input && outcome.used
        ? t("settings.myTheme.adjusted", { input: outcome.input, used: outcome.used.toUpperCase() })
        : shiftedTo
          ? t("settings.myTheme.shifted", { used: shiftedTo.toUpperCase() })
          : null;
  return (
    <div className="flex min-w-0 flex-col gap-1 border-t border-line px-4 py-3" data-testid={`my-theme-role-${role}`} data-status={rejected ? "rejected" : outcome.status}>
      {/* 넓은 카드: 이름 칸(192px 아래로 눌리지 않는다) 옆에 컨트롤. 좁은 카드(32rem 아래): 열 줄 모두 이름 아래에 컨트롤이 서고
          (줄마다 위치가 엇갈리지 않게), 묶음 안에서도 줄을 바꾼다. */}
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <div className="flex min-w-0 grow basis-pane-sm flex-col gap-px @max-lg:basis-full">
          <label htmlFor={id} className="break-keep text-body font-semibold text-ink">
            {label}
          </label>
          <span className="break-keep text-meta text-ink-muted">{t(ROLE_KEYS[role].hint)}</span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Painted vars={swatch ? { "--signal": swatch } : null} className="size-6 shrink-0 rounded-full border border-line-strong bg-signal" />
          <Input
            id={id}
            value={value}
            onChange={(event) => onChange(event.currentTarget.value)}
            disabled={disabled}
            aria-label={t("settings.myTheme.hexLabel", { role: label })}
            aria-invalid={rejected || undefined}
            aria-describedby={message ? `${id}-note` : undefined}
            spellCheck={false}
            autoComplete="off"
            maxLength={7}
            className="w-hex-field font-mono aria-invalid:border-danger"
            data-testid={`my-theme-hex-${role}`}
          />
          {/* 고친 줄에만 선다. 넓은 카드에서 고치지 않은 줄은 자리만 지켜(보이지 않고 초점도 받지 않는다) 열 줄의 입력 칸이 한 세로줄에
              선다. 컨트롤이 아랫줄로 내려가는 좁은 카드(32rem 아래)에서는 자리를 잡지 않는다(빈 줄이 생기지 않게). */}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onReset}
            disabled={disabled}
            aria-label={t("settings.myTheme.resetLabel", { role: label })}
            aria-hidden={edited ? undefined : true}
            tabIndex={edited ? undefined : -1}
            className={cn(!edited && "invisible @max-lg:hidden")}
            data-testid={edited ? `my-theme-reset-${role}` : undefined}
          >
            <RotateCcw aria-hidden="true" />
            {t("settings.myTheme.reset")}
          </Button>
        </div>
      </div>
      {message ? (
        <p id={`${id}-note`} className={cn("break-keep text-meta", rejected ? "text-danger" : "text-ink-muted")} data-testid={`my-theme-note-${role}`}>
          {message}
        </p>
      ) : null}
    </div>
  );
}

function Editor({
  start,
  onClose,
  onSaved,
  onFailed,
  nameRef,
}: {
  start: Draft;
  onClose: () => void;
  /** 저장이 끝났다(이 초안의 것만 닫는다, 부르는 쪽이 초안 표로 가린다). */
  onSaved: (message: string) => void;
  /** 저장하지 못했다. 이 편집기가 이미 닫혔으면 부르는 쪽이 카드에서 까닭을 말한다. */
  onFailed: (message: string) => void;
  /** 이름 칸. 메뉴에서 「고치기」로 열면 메뉴가 닫힌 뒤 부르는 쪽이 이 칸으로 초점을 보낸다. */
  nameRef: React.RefObject<HTMLInputElement>;
}) {
  const t = useFormatMessage();
  const system = useSystemScheme();
  const { scheme } = useAppearance();
  const modes = useMemo(() => baseModes(start.base), [start.base]);
  const shown = effectiveScheme(scheme, modes) ?? system;
  const [mode, setMode] = useState<Mode>(modes.includes(shown) ? shown : modes[0]);
  const [draft, setDraft] = useState<Draft>(start);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameId = useId();
  // 편집기가 펼쳐지면 초점은 그 첫 칸(이름)으로 간다. 펼친 단추(새로 만들기 · 메뉴)는 그 자리에 남지만 일은 아래에서 이어진다.
  useEffect(() => nameRef.current?.focus(), [nameRef]);
  // 이 탭에서 이 테마의 이름을 바꿨다(부르는 쪽이 시작 판 · 이름을 옮겨 준다): 이 탭의 고침은 「다른 창의 고침」이 아니므로 판을 따라
  // 옮기고, 이름 칸을 손대지 않았으면 새 이름을 보인다.
  const startName = useRef(start.name);
  useEffect(() => {
    const before = startName.current;
    startName.current = start.name;
    setDraft((prev) =>
      prev.expected === start.expected ? prev : { ...prev, expected: start.expected, name: prev.name === before ? start.name : prev.name }
    );
  }, [start.expected, start.name]);

  const bases = useMemo<Bases>(
    () => Object.fromEntries(modes.map((m) => [m, deriveUserThemeMode({ base: draft.base, signal: null, overrides: {} }, m)])),
    [draft.base, modes]
  );
  const { theme, invalid } = useMemo(() => themeOf(draft, bases), [draft, bases]);
  const results = useMemo<Bases>(() => Object.fromEntries(modes.map((m) => [m, deriveUserThemeMode(theme, m)])), [theme, modes]);
  const result = results[mode]!;
  const paint = useMemo(() => userPaintFor(result) ?? (bases[mode] ? userPaintFor(bases[mode]!) : null), [result, bases, mode]);

  const nameOk = normalizeUserThemeName(draft.name) !== null;
  // 강조색 줄은 두 모드가 한 값이라 한 번만 센다(어느 모드에서든 거절이면 그 줄이 빨갛다).
  const signalRejected = modes.map((m) => results[m]!.rows.signal).find((row) => row.status === "rejected");
  const rejectedCount =
    invalid.size +
    (signalRejected && !invalid.has("signal") ? 1 : 0) +
    modes.reduce((sum, m) => sum + Object.values(results[m]!.rows).filter((row) => row.status === "rejected" && row.role !== "signal").length, 0);
  const otherMode = modes.find((m) => m !== mode);
  const otherBlocked =
    otherMode !== undefined &&
    (Object.values(results[otherMode]!.rows).some((row) => row.status === "rejected" && row.role !== "signal") ||
      [...invalid].some((key) => key.startsWith(`${otherMode}:`)));
  // 바뀐 줄은 글이 있는지가 아니라 **값이 처음 값과 다른지**로 센다(처음 값을 다시 적은 줄은 바뀌지 않았다).
  const isEdited = (role: UserThemeRole, m: Mode) =>
    role === "signal"
      ? theme.signal !== null || invalid.has("signal")
      : theme.overrides[m]?.[role] !== undefined || invalid.has(`${m}:${role}`);
  const changedCount =
    (isEdited("signal", mode) ? 1 : 0) +
    modes.reduce((sum, m) => sum + USER_THEME_ROLES.filter((role) => role !== "signal" && isEdited(role, m)).length, 0);
  const canSave = nameOk && rejectedCount === 0 && modes.every((m) => results[m]!.ok);

  const setText = (role: UserThemeRole, text: string | undefined) => {
    setError(null);
    setDraft((prev) => {
      // 강조색의 「처음 값으로」는 바탕 테마의 기본 강조색이다(고른 프리셋 · 저장한 강조색도 걷는다).
      if (role === "signal") return text === undefined ? { ...prev, signal: null, signalText: undefined } : { ...prev, signalText: text };
      const row = { ...prev.texts[mode] };
      if (text === undefined) delete row[role];
      else row[role] = text;
      return { ...prev, texts: { ...prev.texts, [mode]: row } };
    });
  };

  const save = async () => {
    const name = normalizeUserThemeName(draft.name);
    if (name === null || !canSave || saving) return;
    setSaving(true);
    const saved = await storeUserTheme({ ...theme, name }, { create: draft.isNew, expected: draft.expected });
    setSaving(false);
    if (!saved.ok) {
      // 저장하지 못하면 편집기와 초안을 그대로 둔다(다시 저장하거나 취소할 수 있다).
      setError(t(refusalKey(saved.reason)));
      onFailed(t(refusalKey(saved.reason)));
      return;
    }
    // 설정의 사이드바 띠는 이 테마에 접혀 들어갔다(편집기가 지금 보이는 값에서 시작했다): 지금 모양의 덮어쓰기는 걷는다.
    // 새로 만들면 저장소가 새 id를 준다(`saved.id`).
    updateAppearance({ theme: userThemeRef(saved.id), signal: theme.signal, overrides: undefined });
    onSaved(t(saved.persisted ? "settings.myTheme.saved" : "settings.myTheme.tabOnly"));
  };

  return (
    <div className="flex min-w-0 flex-col border-t border-line" data-testid={TEST_ID.editor}>
      <div className="flex min-w-0 flex-col gap-3 px-4 py-3">
        <h3 className="break-keep text-body font-semibold text-ink">
          {t(draft.isNew ? "settings.myTheme.editorNew" : "settings.myTheme.editorEdit")}
        </h3>
        {/* 넓은 카드: 이름 칸 옆에 라이트 · 다크 고르개. 좁은 카드(32rem 아래): 고르개가 이름 아래로 내려가 이름 칸이 눌리지 않는다. */}
        <div className="flex min-w-0 flex-wrap items-end gap-3">
          <div className="flex min-w-0 grow basis-pane-sm flex-col gap-1 @max-lg:basis-full">
            <label htmlFor={nameId} className="text-meta font-semibold text-ink-muted">
              {t("settings.myTheme.name")}
            </label>
            <Input
              ref={nameRef}
              id={nameId}
              value={draft.name}
              disabled={saving}
              onChange={(event) => {
                const name = event.currentTarget.value;
                setDraft((prev) => ({ ...prev, name }));
              }}
              aria-invalid={!nameOk || undefined}
              aria-describedby={!nameOk ? `${nameId}-note` : undefined}
              maxLength={60}
              data-testid="my-theme-name"
            />
          </div>
          {modes.length === 2 ? (
            <SegmentedControl
              legend={t("settings.myTheme.modeLegend")}
              options={[
                { value: "light", label: t("settings.myTheme.modeLight") },
                { value: "dark", label: t("settings.myTheme.modeDark") },
              ]}
              value={mode}
              onValueChange={setMode}
              testId="my-theme-mode"
            />
          ) : null}
        </div>
        {!nameOk ? (
          <p id={`${nameId}-note`} className="break-keep text-meta text-danger">
            {t("settings.myTheme.nameInvalid")}
          </p>
        ) : null}
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-meta font-semibold text-ink-muted">{t("settings.myTheme.preview")}</span>
          <Painted vars={paint} className="theme-tile-paint">
            <span className="theme-preview" data-testid="my-theme-preview">
              <PreviewLayer mode={mode} />
            </span>
          </Painted>
          <span className="break-keep text-meta text-ink-muted">
            {t("settings.myTheme.previewHint", { base: baseLabel(draft.base) })}
          </span>
        </div>
      </div>
      {USER_THEME_ROLES.map((role) => {
        const text = role === "signal" ? draft.signalText : draft.texts[mode]?.[role];
        // 적지 않은 줄의 글 칸은 **화면에 실제로 설 값**이다(다른 줄 때문에 엔진이 옮겼으면 옮긴 값). 그 모드를 세울 수 없을 때만 처음 값.
        const start = bases[mode]?.rows[role].used ?? null;
        const shown = result.rows[role].used ?? start ?? "";
        const edited = isEdited(role, mode);
        const shiftedTo = !edited && text === undefined && start !== null && result.rows[role].used && !sameHex(result.rows[role].used, start) ? result.rows[role].used : null;
        return (
          <RoleRow
            key={role}
            role={role}
            mode={mode}
            value={text ?? shown.toUpperCase()}
            edited={edited}
            shiftedTo={shiftedTo}
            outcome={role === "signal" ? (signalRejected ?? result.rows.signal) : result.rows[role]}
            invalid={invalid.has(role === "signal" ? "signal" : `${mode}:${role}`)}
            onChange={(next) => setText(role, next)}
            onReset={() => setText(role, undefined)}
            disabled={saving}
          />
        );
      })}
      <div className="flex min-w-0 flex-wrap items-center gap-3 border-t border-line px-4 py-3">
        <p
          role="status"
          className={cn("min-w-0 flex-1 break-keep text-meta", rejectedCount > 0 || error ? "text-danger" : "text-ink-muted")}
          data-testid="my-theme-footer"
        >
          {/* 저장을 기다리는 동안은 이 초안이 잠겨 있다는 것을 먼저 말한다(칸 · 취소도 잠긴다). */}
          {saving
            ? t("common.state.saving")
            : error ??
            (rejectedCount > 0
              ? `${t("settings.myTheme.blocked", { count: rejectedCount })}${
                  otherBlocked && otherMode ? ` ${t("settings.myTheme.blockedOther", { mode: t(otherMode === "light" ? "settings.myTheme.modeLight" : "settings.myTheme.modeDark") })}` : ""
                }`
              : changedCount > 0
                ? t("settings.myTheme.changed", { count: changedCount })
                : t("settings.myTheme.unchanged"))}
        </p>
        <Button type="button" variant="secondary" onClick={onClose} disabled={saving} data-testid="my-theme-discard">
          {t("settings.myTheme.cancel")}
        </Button>
        <Button type="button" disabled={!canSave || saving} aria-busy={saving || undefined} onClick={() => void save()} data-testid="my-theme-save">
          {t("settings.myTheme.save")}
        </Button>
      </div>
    </div>
  );
}

function RenameDialog({
  theme,
  opener,
  onClose,
  onRenamed,
}: {
  theme: UserTheme | null;
  opener: HTMLElement | null;
  onClose: () => void;
  onRenamed: (result: Extract<RenameUserThemeResult, { ok: true }>) => void;
}) {
  const t = useFormatMessage();
  const [name, setName] = useState(theme?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const inputId = useId();
  const ok = normalizeUserThemeName(name) !== null;
  const submit = async () => {
    const next = normalizeUserThemeName(name);
    if (!theme || next === null || busy) return;
    setBusy(true);
    // 이름만 바꾼다: 연 뒤에 다른 탭이 색을 고쳤어도 그 색을 덮지 않게 저장소의 최신 기록에 이름을 얹는다.
    const result = await renameUserTheme(theme.id, next);
    setBusy(false);
    // 저장하지 못하면 창을 닫지 않고 까닭을 말한다(다시 저장하거나 취소할 수 있다).
    if (!result.ok) return setError(t(result.reason === "gone" ? "settings.myTheme.gone" : "settings.myTheme.storageFailed"));
    onRenamed(result);
    onClose();
  };
  return (
    // 이름을 저장하는 동안(`busy`)에는 Esc · 바깥 누름 · 취소가 닫지 않는다(확인 창 `ConfirmDialog`와 같은 규칙): 닫은 뒤 늦게 끝난
    // 저장이 그 사이 연 다른 창을 닫지 않게.
    <Dialog open={theme !== null} onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}>
      {theme ? (
        <DialogContent opener={opener} data-testid="my-theme-rename">
          <DialogHeader title={t("settings.myTheme.rename")} />
          <DialogBody>
            <form
              id={formId}
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <label htmlFor={inputId} className="text-meta font-semibold text-ink-muted">
                {t("settings.myTheme.name")}
              </label>
              <Input
                id={inputId}
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setError(null);
                }}
                maxLength={60}
                aria-invalid={!ok || undefined}
              />
              {!ok ? <p className="break-keep text-meta text-danger">{t("settings.myTheme.nameInvalid")}</p> : null}
              {error ? (
                <p className="break-keep text-meta text-danger" role="alert" data-testid="my-theme-rename-error">
                  {error}
                </p>
              ) : null}
            </form>
          </DialogBody>
          <DialogFooter
            cancelLabel={t("settings.myTheme.cancel")}
            cancelDisabled={busy}
            onCancel={onClose}
          >
            <Button type="submit" form={formId} disabled={!ok || busy} aria-busy={busy || undefined} data-testid="my-theme-rename-save">
              {t("settings.myTheme.renameSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

export default function MyThemesBody() {
  const t = useFormatMessage();
  const locale = useLocaleService();
  const themes = useUserThemes();
  const appearance = useAppearance();
  const groupName = useId();
  const [editing, setEditing] = useState<Draft | null>(null);
  const [renaming, setRenaming] = useState<UserTheme | null>(null);
  const [deleting, setDeleting] = useState<UserTheme | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: "danger" | "plain" } | null>(null);
  const activeId = userThemeIdOf(appearance.theme);
  const createRef = useRef<HTMLButtonElement>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** 타일마다의 ⋯ 단추(id → 단추). 대화 상자를 닫으면 초점이 연 자리로 돌아간다. */
  const menuTriggers = useRef(new Map<string, HTMLButtonElement>());
  /** 메뉴에서 「고치기」를 골랐다: 메뉴가 닫히며 초점을 ⋯로 돌려주지 않고 편집기의 이름 칸으로 보낸다. */
  const editPicked = useRef(false);
  const editorName = useRef<HTMLInputElement>(null);
  /** 지금 열린 초안. 늦게 끝난 저장이 그 사이 연 다음 초안의 편집기를 닫지 않게 저장을 낸 초안의 표와 견준다. */
  const editingNow = useRef<Draft | null>(null);
  // 화면에 그려지는 그 순간 옮긴다(늦게 끝난 저장의 약속이 그리기와 효과 사이에 끼어도 지금 초안을 본다).
  useLayoutEffect(() => {
    editingNow.current = editing;
  }, [editing]);
  /** 편집기가 닫혀 초점을 잃은 자리(누른 단추가 사라졌다)에서는 「새로 만들기」로 돌아온다. */
  const returnFocus = () => requestAnimationFrame(() => {
    if (!document.activeElement || document.activeElement === document.body) createRef.current?.focus();
  });
  // 메뉴 항목은 메뉴와 함께 사라지므로 초점을 돌려줄 자리는 그 타일의 ⋯ 단추다(`document.activeElement`로 짐작하지 않는다).
  const openFrom = (id: string) => setOpener(menuTriggers.current.get(id) ?? createRef.current);
  const scheme = appearance.scheme;

  /** 지금 보이는 모양에서 시작한다: 내 테마를 쓰는 중이면 그 테마, 아니면 지금 테마 + 강조색. 설정의 사이드바 띠도 얹는다. */
  const startFrom = (source: UserTheme | null, isNew: boolean): Draft => {
    const active = activeId !== null ? themes.find((item) => item.id === activeId) ?? null : null;
    const from = source ?? active;
    // 지금 참조가 없어진 내 테마(`user:` 대상이 목록에 없음)면 바탕이 될 수 없다: 기본 테마에서 시작한다(모드 0개로 열지 않는다).
    const base: UserThemeBase = from ? from.base : isUserThemeBase(appearance.theme) ? appearance.theme : DEFAULT_THEME_ID;
    const texts: Texts = {};
    for (const mode of ["light", "dark"] as const) {
      const row = { ...from?.overrides[mode] };
      // 설정의 사이드바 띠가 지금 화면에 서 있는 테마에만 얹힌다(남의 테마를 고칠 때는 그 테마의 값에서 시작한다).
      const band = appearance.overrides?.[mode]?.band;
      if (band && (source === null || source.id === activeId)) row.band = band;
      if (Object.keys(row).length > 0) texts[mode] = row;
    }
    // 시작 강조색이 이 바탕에서 서지 못하면(화면은 이미 테마의 기본 강조색이다) 기본에서 시작한다: 고칠 수 없는 빨간 줄로 열지 않는다.
    // 목록의 테마를 고칠 때는 그 테마의 강조색, 지금 모양을 옮겨 올 때(새로 만들기)는 화면에 실제로 선 강조색이다: 색상 카드에서 고른
    // 강조색이 이 바탕에서 서면 그것, 아니면 쓰는 테마의 강조색(적용기가 물러서는 차례), 그것도 안 되면 바탕의 기본.
    const candidates: SignalChoice[] = source ? [source.signal] : from ? [appearance.signal, from.signal] : [appearance.signal];
    // 서는지는 적용기가 세우는 조합(그 테마의 고친 색 + 설정의 띠)으로 잰다: 빈 값으로 재면 띠 위에서 서지 못하는 강조색으로 열린다.
    const stands = (signal: SignalChoice) =>
      baseModes(base).every((mode) => deriveUserThemeMode({ base, signal, overrides: texts }, mode).rows.signal.status !== "rejected");
    return {
      id: isNew ? nextUserThemeId(themes) : (source?.id ?? nextUserThemeId(themes)),
      isNew,
      base,
      signal: candidates.find(stands) ?? null,
      name: isNew ? t("settings.myTheme.defaultName", { n: themes.length + 1 }) : (source?.name ?? ""),
      signalText: undefined,
      texts,
      ...(!isNew && source ? { expected: serializeUserTheme(source) } : {}),
      serial: ++draftSerial,
    };
  };

  const create = () => {
    if (themes.length >= USER_THEME_MAX) {
      setNotice({ text: t("settings.myTheme.full"), tone: "danger" });
      return;
    }
    setNotice(null);
    setEditing(startFrom(null, true));
  };

  const remove = async (theme: UserTheme) => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const index = themes.findIndex((item) => item.id === theme.id);
    // 목록에서 먼저 지운다: 지우지 못하면 외양도 그대로이고 창이 까닭을 말한다(다시 시도하거나 취소할 수 있다).
    const result = await deleteUserTheme(theme.id);
    if (!result.ok) {
      setDeleteBusy(false);
      return setDeleteError(t("settings.myTheme.deleteFailed"));
    }
    // 쓰는 중인 테마였으면 바탕 테마로 물러서고, 그 테마에서 가져온 강조색도 걷는다(색상 카드에서 따로 고른 강조색은 남긴다).
    // 다른 탭에서 지운 것을 알아챈 적용기와 같은 규칙이다(`releaseUserTheme`).
    await releaseUserTheme(theme.id, theme);
    setDeleteBusy(false);
    if (!result.persisted) setNotice({ text: t("settings.myTheme.tabOnly"), tone: "plain" });
    if (editing?.id === theme.id) setEditing(null);
    // 창이 닫히면 초점은 옆 타일(다음, 없으면 앞)의 ⋯로, 남은 타일이 없으면 「새로 만들기」로 간다. 창은 닫히는 그 렌더의 `opener`를
    // 읽으므로 돌려줄 자리를 먼저 그려 둔다.
    const neighbor = themes[index + 1] ?? themes[index - 1];
    flushSync(() => setOpener((neighbor ? menuTriggers.current.get(neighbor.id) : undefined) ?? createRef.current));
    setDeleting((current) => (current?.id === theme.id ? null : current));
  };

  const tileKind = (theme: UserTheme) => {
    const modes = baseModes(theme.base);
    if (modes.length === 1) return modes[0];
    return scheme === "system" ? ("split" as const) : scheme;
  };

  return (
    <>
      <div className="settings-row" data-stack="" data-testid={TEST_ID.row}>
        <div className="theme-gallery-region">
          <fieldset className="m-0 min-w-0 border-0 p-0" data-testid="my-themes-group">
            <legend className="sr-only">{t("settings.myTheme.title")}</legend>
            <div className="theme-gallery-grid" data-count={themes.length + 1} data-tile-names="two-lines">
              {themes.map((theme) => {
                const origin = originLine(theme.origin, locale, t);
                return (
                <div key={theme.id} className="flex min-w-0 flex-col gap-1">
                  {/* 메뉴 단추는 타일 옆, 이름 줄 높이에 선다(미리보기의 강조색 칩을 가리지 않는다). */}
                  <div className="flex min-w-0 items-end gap-1">
                    <div className="min-w-0 flex-1">
                      <ThemeTile
                        // 같은 id를 고쳐 저장하면 타일이 새 색으로 다시 칠해진다(미리보기 계산이 참조 · 강조색만 보기 때문).
                        key={serializeUserTheme(theme)}
                        tile={{ ref: userThemeRef(theme.id), label: theme.name, kind: tileKind(theme) }}
                        selected={activeId === theme.id}
                        signal={theme.signal}
                        name={groupName}
                        onSelect={() => updateAppearance({ theme: userThemeRef(theme.id), signal: theme.signal })}
                      />
                    </div>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          ref={(node) => {
                            if (node) menuTriggers.current.set(theme.id, node);
                            else menuTriggers.current.delete(theme.id);
                          }}
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="shrink-0"
                          aria-label={t("settings.myTheme.menu", { name: theme.name })}
                          data-testid={`my-theme-menu-${theme.id}`}
                        >
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        onCloseAutoFocus={(event) => {
                          if (!editPicked.current) return;
                          editPicked.current = false;
                          // 메뉴는 닫힌 뒤(편집기가 선 뒤) 초점을 돌려준다: 그 자리를 이름 칸으로 바꾼다(메뉴 항목은 사라졌다).
                          event.preventDefault();
                          editorName.current?.focus();
                        }}
                      >
                        <DropdownMenuItem
                          onSelect={() => {
                            editPicked.current = true;
                            setEditing(startFrom(theme, false));
                          }}
                        >
                          {t("settings.myTheme.edit")}
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => { openFrom(theme.id); setRenaming(theme); }}>{t("settings.myTheme.rename")}</DropdownMenuItem>
                        <DropdownMenuItem tone="danger" onSelect={() => { openFrom(theme.id); setDeleteError(null); setDeleting(theme); }}>
                          {t("settings.myTheme.delete")}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  {origin ? (
                    <p className="break-keep break-words text-meta text-ink-muted" data-testid={`my-theme-origin-${theme.id}`}>
                      {origin}
                    </p>
                  ) : null}
                </div>
                );
              })}
              <div className="flex min-h-control-lg items-start">
                <Button ref={createRef} type="button" variant="secondary" onClick={create} data-testid={TEST_ID.create}>
                  <Plus aria-hidden="true" />
                  {t("settings.myTheme.create")}
                </Button>
              </div>
            </div>
          </fieldset>
          <p className="mt-2 break-keep text-meta text-ink-muted">
            {themes.length === 0 ? t("settings.myTheme.empty") : t("settings.myTheme.applyHint")}
          </p>
          <p
            role="status"
            className={cn("break-keep text-meta empty:hidden", notice?.tone === "danger" ? "text-danger" : "text-ink")}
            data-testid="my-themes-notice"
          >
            {notice?.text ?? ""}
          </p>
        </div>
      </div>
      {editing ? (
        <Editor
          key={editing.serial}
          start={editing}
          nameRef={editorName}
          onClose={() => {
            setEditing(null);
            returnFocus();
          }}
          onSaved={(text) => {
            setNotice({ text, tone: "plain" });
            // 저장을 기다리는 사이 다른 초안을 열었으면 그 편집기는 그대로 둔다(이 콜백은 저장을 낸 초안의 것이다).
            if (editingNow.current?.serial !== editing.serial) return;
            setEditing(null);
            returnFocus();
          }}
          onFailed={(text) => {
            if (editingNow.current?.serial !== editing.serial) setNotice({ text, tone: "danger" });
          }}
        />
      ) : null}
      <RenameDialog
        key={renaming?.id ?? "none"}
        theme={renaming}
        opener={opener}
        onClose={() => {
          // 이 창이 연 테마의 것만 닫는다(늦게 끝난 저장이 그 사이 연 다른 테마의 창을 닫지 않게).
          const closing = renaming?.id;
          setRenaming((current) => (current?.id === closing ? null : current));
        }}
        onRenamed={(result) => {
          if (!result.persisted) setNotice({ text: t("settings.myTheme.tabOnly"), tone: "plain" });
          // 이 탭의 편집기가 같은 테마를 그 이름 바꾸기 바로 앞의 판에서 고치는 중이면 시작 판과 이름을 함께 옮긴다(이 탭의 이름
          // 바꾸기는 「다른 창의 고침」이 아니다). 다른 탭이 그 사이 고쳤다면 판이 달라 그대로 둔다(저장할 때 충돌을 말한다).
          setEditing((current) =>
            current && !current.isNew && current.id === result.theme.id && current.expected === serializeUserTheme(result.previous)
              ? { ...current, name: result.theme.name, expected: serializeUserTheme(result.theme) }
              : current
          );
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => (!open ? setDeleting(null) : undefined)}
        busy={deleteBusy}
        error={deleteError}
        opener={opener}
        title={t("settings.myTheme.deleteTitle", { name: deleting?.name ?? "" })}
        description={t("settings.myTheme.deleteBody")}
        confirmLabel={t("settings.myTheme.delete")}
        busyLabel={t("settings.myTheme.deleteBusy")}
        cancelLabel={t("settings.myTheme.cancel")}
        tone="destructive"
        onConfirm={() => (deleting ? void remove(deleting) : undefined)}
        testId="my-theme-delete"
      />
    </>
  );
}
