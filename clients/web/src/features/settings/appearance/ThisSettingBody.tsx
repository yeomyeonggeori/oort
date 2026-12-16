import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import type { PlainMessageKey } from "@momo/core/i18n";
import { catalogEntry } from "@momo/core/design/deriveCatalog";
import { THEME_LABELS, MODES, isThemeId, type Mode } from "@momo/core/design/themes";
import {
  THEME_FILE_DEFAULT_ID,
  THEME_FILE_MAX_BYTES,
  exportWebThemeFile,
  normalizeThemeFileName,
  themeFileItems,
  themeFileNameFor,
  themeFileOverrideCount,
  type ThemeFileApplyPlan,
  type ThemeFileLook,
} from "@momo/core/design/themeFile";
import type { ThemeFileAdjusted } from "@momo/core/design/themeFileColors";
import { judgeThemeFileText } from "@momo/core/design/themeFileVerdict";
import {
  isUserThemeBase,
  userThemeIdOf,
  type UserThemeBase,
  type UserThemeOrigin,
  type UserThemeOverrides,
  type UserThemeRole,
} from "@momo/core/design/userTheme";
import { getAppearance, useAppearance } from "@/design/theme";
import { startThemeTryOn, undoLastAppliedTheme, useAppliedUndo } from "@/design/themeTryOn";
import { Button } from "@/design/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/design/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { Input } from "@/design/ui/input";
import { useUserThemes } from "@/design/userThemes";
import { IS_TAURI } from "@/lib/env";
import { desktopDownloads } from "@/lib/tauri";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { applyThemePlan } from "./applyThemeFile";
import { ShareThisSettingDialog } from "./ShareThisSettingDialog";
import { THIS_SETTING_TEST_ID } from "./thisSettingIds";

// 「이 세팅」 카드의 몸통(#6243, 지연 청크). 줄 하나: 지금 세팅의 요약 · 「내보내기」 · ⋯ › 「가져오기」.
//
// 내보내기: 이름을 받아 지금 모양(마지막으로 적용한 모양)을 `exportWebThemeFile`로 만들어 `<이름>.oort-theme.json`으로 저장한다.
// 배경이 내 사진이면 창에 한 줄로 알리고 배경 칸을 통째로 뺀다(사진은 어떤 길로도 파일에 들어가지 않는다).
// 가져오기: 파일 크기와 값 · 색을 검사한 뒤 창을 연다. 고친 색이 있으면 새 내 테마를 저장하고, 없으면 바탕을 그대로 고른다.

const RESULT_MS = 1600;

const ROLE_KEY: Record<UserThemeRole, PlainMessageKey> = {
  signal: "settings.myTheme.roleSignal",
  canvas: "settings.myTheme.roleCanvas",
  surface: "settings.myTheme.roleSurface",
  ink: "settings.myTheme.roleInk",
  "ink-muted": "settings.myTheme.roleInkMuted",
  agent: "settings.myTheme.roleAgent",
  ok: "settings.myTheme.roleOk",
  warn: "settings.myTheme.roleWarn",
  danger: "settings.myTheme.roleDanger",
  band: "settings.myTheme.roleBand",
};

export function baseLabel(base: UserThemeBase): string {
  if (isThemeId(base)) return THEME_LABELS[base];
  return catalogEntry(base.slice("catalog:".length))?.label ?? base;
}

/** 보이는 고친 색 수: 내 테마의 고친 색 위에 지금 모양의 사이드바 띠(띠가 이긴다, 적용기와 같은 차례). */
function shownOverrideCount(theme: UserThemeOverrides | undefined, bands: { light?: { band: string }; dark?: { band: string } } | undefined): number {
  const merged: Record<string, object> = {};
  for (const mode of MODES) merged[mode] = { ...theme?.[mode], ...bands?.[mode] };
  return themeFileOverrideCount(merged as UserThemeOverrides);
}

/**
 * 파일을 내려받기 폴더에 둔다. 맥 앱은 첨부 내려받기와 같은 셸 명령(`download_save`)으로 쓰고 셸이 실제로 쓴 이름을 돌려받는다
 * (웹뷰의 `<a download>`에 기대지 않는다). 브라우저는 `<a download>`다. 쓰지 못하면 던진다.
 */
async function saveThemeFile(name: string, text: string): Promise<string> {
  if (IS_TAURI) return (await desktopDownloads.save(new TextEncoder().encode(text), name)).fileName;
  saveTextFile(name, text);
  return name;
}

function saveTextFile(name: string, text: string): void {
  const href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  try {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = name;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // 즉시 놓으면 Safari가 저장을 시작하기 전에 주소가 죽는다. 한 틱 뒤에.
    setTimeout(() => URL.revokeObjectURL(href), 0);
  }
}

export type ImportState =
  | { kind: "error"; fileName: string; message: PlainMessageKey }
  | {
      kind: "ready";
      fileName: string;
      bytes: number;
      /** 입어 보기 뒤 적용 시 재판정에 쓰는 원문 텍스트. */
      rawText: string;
      look: ThemeFileLook;
      nameAdjusted: boolean;
      dropped: string[];
      adjusted: ThemeFileAdjusted[];
      plan: ThemeFileApplyPlan;
      /** 견본의 사이드바 띠(판정이 낸 파생 색, 모드마다). */
      bands: Partial<Record<Mode, string>>;
    };

/**
 * 세팅 파일 텍스트를 가져오기 창의 상태로. 설정의 가져오기와 대화 안 세팅 카드가 같은 판정(`judgeThemeFileText`)을 거친다(#6244).
 * 남이 건넨 카드는 `keepFontSize`로 부른다. 던지지 않는다.
 */
export function inspectThemeText(text: string, fileName: string, bytes: number, options: { keepFontSize?: boolean } = {}): ImportState {
  const verdict = judgeThemeFileText(text, getAppearance(), options);
  if (!verdict.ok) {
    const message: PlainMessageKey =
      verdict.reason === "size" ? "settings.thisSetting.tooLarge" : verdict.reason === "signal" ? "settings.thisSetting.signalRefused" : "settings.thisSetting.unreadable";
    return { kind: "error", fileName, message };
  }
  const { look, nameAdjusted, dropped, adjusted, plan, bands } = verdict;
  return { kind: "ready", fileName, bytes, rawText: text, look, nameAdjusted, dropped, adjusted, plan, bands };
}

/** 고른 파일을 가져오기 창의 상태로. 던지지 않는다. */
async function inspect(file: File): Promise<ImportState> {
  const fileName = file.name;
  if (file.size > THEME_FILE_MAX_BYTES) return { kind: "error", fileName, message: "settings.thisSetting.tooLarge" };
  let text: string;
  try {
    text = await file.text();
  } catch {
    return { kind: "error", fileName, message: "settings.thisSetting.unreadable" };
  }
  return inspectThemeText(text, fileName, file.size);
}

function Facts({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-meta">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="whitespace-nowrap font-semibold text-ink-muted">{row.label}</dt>
          <dd className="min-w-0 break-keep text-ink">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ExportDialog({
  open,
  defaultName,
  opener,
  onClose,
  onSaved,
}: {
  open: boolean;
  defaultName: string;
  opener: HTMLElement | null;
  onClose: () => void;
  onSaved: (fileName: string) => void;
}) {
  const t = useFormatMessage();
  const appearance = useAppearance();
  const themes = useUserThemes();
  const [name, setName] = useState(defaultName);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const photo = appearance.wallpaper?.kind === "image";
  const valid = normalizeThemeFileName(name) !== null;
  const nameError = !valid && name.length > 0 ? t("settings.thisSetting.nameInvalid") : null;
  useEffect(() => {
    if (open) {
      setName(defaultName);
      setError(null);
    }
  }, [open, defaultName]);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy || !valid) return;
    const userId = userThemeIdOf(appearance.theme);
    const out = exportWebThemeFile(appearance, userId === null ? null : (themes.find((item) => item.id === userId) ?? null), name);
    if (!out.ok) return setError(t(out.reason === "name" ? "settings.thisSetting.nameInvalid" : "settings.thisSetting.exportFailed"));
    setBusy(true);
    try {
      // 「저장했어요」는 실제로 쓴 뒤에만 말한다(쓰지 못하면 창에 남아 까닭을 말한다).
      onSaved(await saveThemeFile(themeFileNameFor(name), out.text));
      onClose();
    } catch {
      setError(t("settings.thisSetting.exportFailed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (!next && !busy ? onClose() : undefined)}>
      {open ? (
        <DialogContent opener={opener} data-testid={THIS_SETTING_TEST_ID.exportDialog} aria-describedby={undefined}>
          <DialogTitle className="px-4 pt-4">{t("settings.thisSetting.exportTitle")}</DialogTitle>
          <form
            className="flex flex-col gap-3 px-4 pb-4 pt-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <p className="break-keep text-meta text-ink-muted">{t("settings.thisSetting.exportBody")}</p>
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
              aria-invalid={!valid || undefined}
              aria-describedby={nameError || error ? `${inputId}-error` : undefined}
              data-testid={THIS_SETTING_TEST_ID.exportName}
            />
            <Facts
              rows={[
                { label: t("settings.thisSetting.includes"), value: t("settings.thisSetting.includesValue") },
                { label: t("settings.thisSetting.excludes"), value: t("settings.thisSetting.excludesValue") },
              ]}
            />
            {photo ? (
              <p className="break-keep text-meta text-ink" data-testid={THIS_SETTING_TEST_ID.photoLeftOut}>
                {t("settings.thisSetting.photoLeftOut")}
              </p>
            ) : null}
            {nameError || error ? (
              <p id={`${inputId}-error`} className="break-keep text-meta text-danger" role="alert">
                {nameError ?? error}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={onClose}>
                {t("settings.myTheme.cancel")}
              </Button>
              <Button type="submit" disabled={!valid || busy} aria-busy={busy || undefined} data-testid={THIS_SETTING_TEST_ID.exportSave}>
                {t("settings.myTheme.save")}
              </Button>
            </div>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

export function ImportDialog({
  state,
  opener,
  onClose,
  onApplied,
  mode = "apply",
  origin,
  sourceKey,
  keepFontSize = false,
}: {
  state: ImportState | null;
  opener: HTMLElement | null;
  onClose: () => void;
  onApplied: () => void;
  /**
   * `apply`: 내 테마에 저장하고 고른다(고친 색이 없으면 바탕을 고른다). `save`: 대화 안 세팅 카드의 ⋯ › 「내 테마에 저장」 — 목록에만
   * 넣고 지금 모양은 그대로다(#6244, C10-22 4).
   */
  mode?: "apply" | "save";
  /** 내 테마에 남길 출처(이 기기에만 저장). 생략하면 파일 출처(`fileName`)다. */
  origin?: UserThemeOrigin;
  /** 적용 뒤 되돌리기 자리를 식별하는 열쇠. */
  sourceKey?: string;
  /** 남이 건넨 카드에서 열었으면 `true`(글자 크기 지킴). */
  keepFontSize?: boolean;
}) {
  const t = useFormatMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [state]);
  const resolvedOrigin = (ready: Extract<ImportState, { kind: "ready" }>): UserThemeOrigin =>
    origin ?? { kind: "file", fileName: ready.fileName };
  const resolvedKey = (ready: Extract<ImportState, { kind: "ready" }>): string =>
    sourceKey ?? `file:${ready.fileName}`;
  const apply = async () => {
    if (state?.kind !== "ready" || busy) return;
    setBusy(true);
    const result = await applyThemePlan({
      plan: state.plan,
      name: state.look.name,
      mode,
      origin: resolvedOrigin(state),
      sourceKey: resolvedKey(state),
      showBar: false,
    });
    setBusy(false);
    if (!result.ok) return setError(t(result.messageKey));
    onApplied();
    onClose();
  };
  const tryOn = () => {
    if (state?.kind !== "ready" || busy) return;
    startThemeTryOn(state.plan, state.look.name, {
      key: resolvedKey(state),
      text: state.rawText,
      fileName: state.fileName,
      bytes: state.bytes,
      keepFontSize,
      origin: resolvedOrigin(state),
    });
    onClose();
  };
  const received = (look: ThemeFileLook): string => {
    const items = themeFileItems(look);
    const names: string[] = [];
    const bands = MODES.filter((mode) => look.overrides?.[mode]?.band !== undefined).length;
    for (const item of items) {
      if (item === "theme") names.push(t("settings.thisSetting.itemTheme"));
      else if (item === "scheme") names.push(t("settings.thisSetting.itemScheme"));
      else if (item === "accent") names.push(t("settings.thisSetting.itemAccent"));
      else if (item === "myThemes") names.push(t("settings.thisSetting.itemOverrides", { count: themeFileOverrideCount(look.overrides) - bands }));
      else if (item === "sidebarColor") names.push(t("settings.sidebarColor.label"));
      else if (item === "wallpaper") names.push(t("settings.thisSetting.itemWallpaper"));
      else if (item === "fontSize") names.push(t("settings.thisSetting.itemFontSize"));
      else if (item === "density") names.push(t("settings.thisSetting.itemDensity"));
      else if ((item === "fontSans" || item === "fontMono") && !names.includes(t("settings.thisSetting.itemFont"))) names.push(t("settings.thisSetting.itemFont"));
    }
    return names.join(" · ");
  };
  const adjustedLines = (adjusted: ThemeFileAdjusted[]): string[] => {
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const row of adjusted) {
      const key = `${row.role}|${row.input}|${row.used}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(t("settings.thisSetting.adjustedLine", { role: t(ROLE_KEY[row.role]), input: row.input.toUpperCase(), used: row.used.toUpperCase() }));
    }
    return lines;
  };
  return (
    <Dialog open={state !== null} onOpenChange={(next) => (!next && !busy ? onClose() : undefined)}>
      {state ? (
        <DialogContent opener={opener} data-testid={THIS_SETTING_TEST_ID.importDialog} aria-describedby={undefined}>
          <DialogTitle className="px-4 pt-4">{t("settings.thisSetting.importTitle")}</DialogTitle>
          <div className="flex flex-col gap-3 px-4 pb-4 pt-3">
            {state.kind === "error" ? (
              <>
                <p className="break-all text-meta text-ink-muted">{state.fileName}</p>
                <p className="break-keep text-body text-danger" role="alert" data-testid={THIS_SETTING_TEST_ID.importError}>
                  {t(state.message)}
                </p>
                <div className="flex justify-end">
                  <Button type="button" variant="secondary" onClick={onClose}>
                    {t("common.action.close")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p className="break-all text-meta text-ink-muted" data-numeric="">
                  {t("settings.thisSetting.importMeta", { file: state.fileName, kb: Math.max(0.1, Math.round(state.bytes / 102.4) / 10) })}
                </p>
                <p className="break-keep text-body font-semibold text-ink">{state.look.name}</p>
                <Facts
                  rows={[
                    { label: t("settings.thisSetting.received"), value: received(state.look) },
                    ...(state.nameAdjusted || state.adjusted.length > 0
                      ? [{ label: t("settings.thisSetting.adjustedLabel"), value: [
                          ...(state.nameAdjusted ? [`${t("settings.myTheme.name")} → ${state.look.name}`] : []),
                          ...adjustedLines(state.adjusted),
                        ].map((line) => <span key={line} className="block">{line}</span>) }]
                      : []),
                    ...(state.dropped.length > 0
                      ? [{ label: t("settings.thisSetting.droppedLabel"), value: t("settings.thisSetting.droppedLine", { count: state.dropped.length, names: state.dropped.join(" · ") }) }]
                      : []),
                  ]}
                />
                {state.plan.keptPhoto ? <p className="break-keep text-meta text-ink">{t("settings.thisSetting.keptPhoto")}</p> : null}
                {error ? (
                  <p className="break-keep text-meta text-danger" role="alert" data-testid={THIS_SETTING_TEST_ID.importError}>
                    {error}
                  </p>
                ) : null}
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
                    {t("settings.myTheme.cancel")}
                  </Button>
                  {mode === "apply" ? (
                    <Button type="button" variant="secondary" onClick={tryOn} disabled={busy} data-testid="this-setting-import-try-on">
                      {t("settings.thisSetting.tryOn")}
                    </Button>
                  ) : null}
                  <Button type="button" onClick={() => void apply()} disabled={busy} aria-busy={busy || undefined} data-testid={THIS_SETTING_TEST_ID.importApply}>
                    {t(mode === "save" ? "settings.thisSetting.saveToMine" : "settings.thisSetting.apply")}
                  </Button>
                </div>
              </>
            )}
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

export default function ThisSettingBody() {
  const t = useFormatMessage();
  const appearance = useAppearance();
  const themes = useUserThemes();
  const userId = userThemeIdOf(appearance.theme);
  const userTheme = userId === null ? null : (themes.find((item) => item.id === userId) ?? null);
  const base: UserThemeBase | null = userTheme ? userTheme.base : isUserThemeBase(appearance.theme) ? appearance.theme : null;
  const count = shownOverrideCount(userTheme?.overrides, appearance.overrides);
  const label = base === null ? "" : baseLabel(base);
  const fileBaseName = normalizeThemeFileName(userTheme?.name ?? label) ?? THEME_FILE_DEFAULT_ID;
  const summary = count > 0 ? t("settings.thisSetting.summaryEdited", { base: label, count }) : t("settings.thisSetting.summaryPlain", { base: label });

  const shareRef = useRef<HTMLButtonElement>(null);
  const exportRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [exporting, setExporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [importing, setImporting] = useState<ImportState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const appliedUndo = useAppliedUndo();
  const canUndoImport = appliedUndo !== null && appliedUndo.sourceKey.startsWith("file:");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const say = (text: string) => {
    setNotice(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setNotice(null), RESULT_MS);
  };

  return (
    <div className="settings-row" data-testid={THIS_SETTING_TEST_ID.row}>
      <div className="flex min-w-0 flex-col gap-px">
        <div className="break-keep text-body font-semibold text-ink">{t("settings.thisSetting.current")}</div>
        <div className="break-keep text-meta text-ink-muted" data-testid={THIS_SETTING_TEST_ID.gist}>
          {summary}
        </div>
        <div className="flex flex-wrap items-center gap-2 empty:hidden">
          <p role="status" className="break-keep text-meta text-ink empty:hidden" data-testid={THIS_SETTING_TEST_ID.notice}>
            {notice ?? (canUndoImport ? t("settings.thisSetting.applied") : "")}
          </p>
          {canUndoImport ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                if (undoLastAppliedTheme()) say(t("settings.thisSetting.reverted"));
              }}
              data-testid="this-setting-undo"
            >
              {t("settings.thisSetting.revert")}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button ref={shareRef} type="button" variant="secondary" size="sm" onClick={() => setSharing(true)} data-testid={THIS_SETTING_TEST_ID.share}>
          {t("settings.thisSetting.share")}
        </Button>
        <Button ref={exportRef} type="button" variant="secondary" size="sm" onClick={() => setExporting(true)} data-testid={THIS_SETTING_TEST_ID.export}>
          {t("settings.thisSetting.export")}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button ref={moreRef} type="button" variant="ghost" size="icon" aria-label={t("settings.thisSetting.more")} data-testid={THIS_SETTING_TEST_ID.more}>
              <MoreHorizontal aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => fileRef.current?.click()}>{t("settings.thisSetting.import")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          data-testid={THIS_SETTING_TEST_ID.file}
          onChange={(event) => {
            const picked = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (picked) void inspect(picked).then(setImporting);
          }}
        />
      </div>
      <ShareThisSettingDialog
        open={sharing}
        name={fileBaseName}
        opener={shareRef.current}
        onClose={() => setSharing(false)}
        onSent={(place) => say(t("settings.thisSetting.shareSent", { place }))}
      />
      <ExportDialog
        open={exporting}
        defaultName={fileBaseName}
        opener={exportRef.current}
        onClose={() => setExporting(false)}
        onSaved={(fileName) => say(t("settings.thisSetting.saved", { file: fileName }))}
      />
      <ImportDialog
        state={importing}
        opener={moreRef.current}
        onClose={() => setImporting(null)}
        onApplied={() => say(t("settings.thisSetting.applied"))}
      />
    </div>
  );
}
