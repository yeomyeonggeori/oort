import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { resetUserFonts, setUserFonts, useFontMono, useFontSans } from "@/design/theme";
import {
  applyUserFonts,
  buildFontPickerGroups,
  effectiveUserFonts,
  installedFontsSource,
  loadAvailableFontFamilies,
  parseFontName,
  probeFontInstalled,
  resolveFontAvailability,
  setMissingUserFontNames,
  type FontKind,
  type FontLanguageGroup,
  type FontProbe,
  type InstalledFontRecord,
  type InstalledFontsResult,
  type InstalledFontsSource,
} from "@/design/userFont";
import { Button } from "@/design/ui/button";
import { useLocaleService } from "@/i18n/useLocaleService";
import { FontPicker, type FontPickerListStatus } from "./FontPicker";
import { SettingsRow } from "./shell/SettingsRow";

// =============================================================================
// 설정 > 모양 > 글꼴 (#3774 단계 2, #6603 시안 8 C9 ④, #6703 시안 12-10 F1~F4).
//
// 기본은 시스템 서체다. 본문·코드 두 줄에서 목록(글꼴 파일 0개, 바깥 요청 0건)으로만 고른다.
// 묶음 차례는 앱 언어에 맞춘다:
//   - 한국어 · 일본어 · 중국어 간체 · 중국어 번체: 「시스템 서체」 아래 해당 언어 글꼴 묶음
//     (맥 앱은 시스템 지원 언어 감지 · 브라우저는 정해 둔 목록) → 이 기기에 설치된 글꼴 묶음(F1).
//   - 영어 · 스페인어 · 프랑스어 등: 언어 묶음 없이 「시스템 서체」 다음에 설치된 글꼴 한 묶음(F4).
//   - 묶음 머리의 글꼴 수는 오른쪽 끝에 옅게 서고, 목록 맨 위 찾기 칸으로 한 · 영 이름 검색(F2 · F3).
//
// 설치된 글꼴 목록:
//   - 맥 데스크탑 앱: 옛 「설치된 글꼴」 줄은 없애고, 0-인자 `installed_fonts_list` 명령으로
//     진입·목록 열림 때 스스로 이름만 조회한다.
//   - 브라우저: `queryLocalFonts`가 있는 곳에서는 권한 몸짓이 필요하므로 「설치된 글꼴 불러오기」
//     단추를 남기고, 목록을 읽을 수 없는 브라우저에서는 선택 가능한 범위를 한 줄 안내로 말한다.
//   - 예전에 저장해 둔 글꼴이 이 기기에 없으면 시스템 서체로 그리고 그 줄에 한 줄 알림과 목록 안
//     「이 기기에 없음」 줄을 세우며, 「기본으로 되돌리기」로 지울 수 있다.
// =============================================================================

const LANGUAGE_GROUP_HEADING_KEY: Record<
  FontLanguageGroup,
  | "settings.font.groupKorean"
  | "settings.font.groupJapanese"
  | "settings.font.groupChineseSimplified"
  | "settings.font.groupChineseTraditional"
> = {
  ko: "settings.font.groupKorean",
  ja: "settings.font.groupJapanese",
  "zh-Hans": "settings.font.groupChineseSimplified",
  "zh-Hant": "settings.font.groupChineseTraditional",
};

type ListState = { status: "idle" } | { status: "loading" } | InstalledFontsResult;

export interface FontFamilyRowsProps {
  /** 시험에서 로컬 글꼴 설치 여부 판정을 주입할 때만 쓴다. 기본은 브라우저 캔버스 측정. */
  probeFont?: FontProbe;
  /** 시험에서 맥 데스크탑/브라우저 출처를 주입할 때만 쓴다. */
  installedSourceOverride?: InstalledFontsSource;
  /** 시험에서 설치된 글꼴 로더를 주입할 때만 쓴다. */
  loadFontsOverride?: () => Promise<InstalledFontsResult>;
}

export function FontFamilyRows({
  probeFont = probeFontInstalled,
  installedSourceOverride,
  loadFontsOverride,
}: FontFamilyRowsProps = {}) {
  const localeService = useLocaleService();
  const formatMessage = localeService.formatMessage;
  const appLocale = localeService.context.messageLocale;
  const fontSans = useFontSans();
  const fontMono = useFontMono();
  const source: InstalledFontsSource = installedSourceOverride ?? installedFontsSource();
  const fetchFonts = loadFontsOverride ?? loadAvailableFontFamilies;
  const [families, setFamilies] = useState<string[]>([]);
  const [installedFonts, setInstalledFonts] = useState<InstalledFontRecord[] | null>(null);
  const [list, setList] = useState<ListState>(() =>
    source === "desktop"
      ? { status: "loading" }
      : source === "browser"
        ? { status: "idle" }
        : { status: "unsupported" }
  );

  const loadList = useCallback(async () => {
    setList({ status: "loading" });
    const result = await fetchFonts();
    if (result.status === "ok") {
      setFamilies(result.families);
      setInstalledFonts(result.fonts ?? null);
    }
    setList(result);
  }, [fetchFonts]);

  // 맥 데스크탑 앱에서는 권한 팝업 없이 CoreText 이름·지원 언어 목록을 바로 읽을 수 있으므로 처음 한 번 채운다.
  useEffect(() => {
    if (source !== "desktop") return;
    let cancelled = false;
    void fetchFonts().then((result) => {
      if (cancelled) return;
      if (result.status === "ok") {
        setFamilies(result.families);
        setInstalledFonts(result.fonts ?? null);
      }
      setList(result);
    });
    return () => {
      cancelled = true;
    };
  }, [source, fetchFonts]);

  const onPickerOpen = useCallback(() => {
    if (source === "desktop" && (list.status === "idle" || list.status === "error")) {
      void loadList();
    }
  }, [source, list.status, loadList]);

  const authoritativeFamilies = list.status === "ok" ? families : null;
  const authoritativeFonts = list.status === "ok" ? installedFonts : null;

  const sansAvailability = useMemo(
    () => resolveFontAvailability(fontSans, authoritativeFamilies, probeFont),
    [fontSans, authoritativeFamilies, probeFont]
  );
  const monoAvailability = useMemo(
    () => resolveFontAvailability(fontMono, authoritativeFamilies, probeFont),
    [fontMono, authoritativeFamilies, probeFont]
  );

  const sansMissing = fontSans !== undefined && sansAvailability === "missing";
  const monoMissing = fontMono !== undefined && monoAvailability === "missing";

  // 저장된 이름이 이 기기에 없다고 판정되면 저장값은 유지하되 문서 적용은 시스템 서체로 돌린다.
  useEffect(() => {
    setMissingUserFontNames({
      sans: sansMissing && fontSans !== undefined ? fontSans : null,
      mono: monoMissing && fontMono !== undefined ? fontMono : null,
    });
    const effective = effectiveUserFonts(
      { fontSans, fontMono },
      { sans: sansAvailability, mono: monoAvailability }
    );
    applyUserFonts(effective);
  }, [fontSans, fontMono, sansAvailability, monoAvailability, sansMissing, monoMissing]);

  const sansGroups = useMemo(
    () =>
      buildFontPickerGroups({
        kind: "sans",
        locale: appLocale,
        installedFamilies: authoritativeFamilies,
        installedFonts: authoritativeFonts,
        probe: probeFont,
      }),
    [appLocale, authoritativeFamilies, authoritativeFonts, probeFont]
  );
  const monoGroups = useMemo(
    () =>
      buildFontPickerGroups({
        kind: "mono",
        locale: appLocale,
        installedFamilies: authoritativeFamilies,
        installedFonts: authoritativeFonts,
        probe: probeFont,
      }),
    [appLocale, authoritativeFamilies, authoritativeFonts, probeFont]
  );

  // 줄 밖 안내와 목록 안 상태 문구는 같은 사전 키(같은 낱말)를 쓴다.
  const listStatusMessage = useMemo(() => {
    switch (list.status) {
      case "idle":
        return undefined;
      case "loading":
        return formatMessage("settings.font.listLoading");
      case "ok":
        return families.length === 0 ? formatMessage("settings.font.listEmpty") : undefined;
      case "denied":
        return formatMessage("settings.font.listDenied");
      case "error":
        return formatMessage("settings.font.listError");
      case "unsupported":
        return formatMessage("settings.font.listUnsupported");
    }
  }, [list.status, families.length, formatMessage]);

  const listHint = useMemo(() => {
    switch (list.status) {
      case "idle":
        return formatMessage("settings.font.listIdleBrowser");
      case "loading":
        return formatMessage("settings.font.listLoading");
      case "ok":
        return families.length > 0
          ? formatMessage("settings.font.listReadyBrowser", { count: families.length })
          : formatMessage("settings.font.listEmpty");
      case "denied":
        return formatMessage("settings.font.listDenied");
      case "error":
        return formatMessage("settings.font.listError");
      case "unsupported":
        return formatMessage("settings.font.listUnsupported");
    }
  }, [list.status, families.length, formatMessage]);

  const installedGroupInfo = (installedCount: number) => {
    // 브라우저 불러오기 전(idle)과 API 없음(unsupported)은 설치 글꼴 묶음 헤더를 그리지 않는다.
    const showGroup =
      source === "desktop"
        ? installedCount > 0 || list.status !== "ok" || families.length === 0
        : source === "browser"
          ? list.status !== "idle" &&
            (installedCount > 0 || list.status !== "ok" || families.length === 0)
          : false;
    const label =
      source === "desktop"
        ? formatMessage("settings.font.groupInstalledMac")
        : formatMessage("settings.font.groupInstalled");
    return { showGroup, label };
  };

  const sansInstalledGroup = installedGroupInfo(sansGroups.installed.length);
  const monoInstalledGroup = installedGroupInfo(monoGroups.installed.length);
  const custom = fontSans !== undefined || fontMono !== undefined;

  return (
    <>
      <SettingsRow
        label={formatMessage("settings.fontRows.bodyLabel")}
        description={formatMessage("settings.fontRows.bodyDescription")}
        labelId="font-sans-label"
        descriptionId="font-sans-hint"
        stack
      >
        <FontField
          kind="sans"
          stored={fontSans}
          missing={sansMissing}
          groups={sansGroups}
          listStatus={list.status}
          showInstalledGroup={sansInstalledGroup.showGroup}
          installedGroupLabel={sansInstalledGroup.label}
          installedStatusLabel={listStatusMessage}
          onPickerOpen={onPickerOpen}
          onRetryList={loadList}
          testId="font-sans"
        />
      </SettingsRow>
      <SettingsRow
        label={formatMessage("settings.fontRows.codeLabel")}
        description={formatMessage("settings.fontRows.codeDescription")}
        labelId="font-mono-label"
        descriptionId="font-mono-hint"
        stack
      >
        <FontField
          kind="mono"
          stored={fontMono}
          missing={monoMissing}
          groups={monoGroups}
          listStatus={list.status}
          showInstalledGroup={monoInstalledGroup.showGroup}
          installedGroupLabel={monoInstalledGroup.label}
          installedStatusLabel={listStatusMessage}
          onPickerOpen={onPickerOpen}
          onRetryList={loadList}
          testId="font-mono"
        />
      </SettingsRow>
      {source !== "desktop" ? (
        <SettingsRow
          label={formatMessage("settings.fontRows.installedLabel")}
          description={listHint}
          descriptionId="font-list-hint"
          plain={false}
          testId="font-list"
        >
          {list.status !== "unsupported" ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={list.status === "loading"}
              onClick={() => void loadList()}
              data-testid="font-list-load"
              aria-describedby="font-list-hint"
            >
              {list.status === "ok"
                ? formatMessage("settings.fontRows.reloadFonts")
                : formatMessage("settings.fontRows.loadFonts")}
            </Button>
          ) : null}
        </SettingsRow>
      ) : null}
      <SettingsRow
        label={formatMessage("settings.fontRows.previewLabel")}
        description={formatMessage("settings.fontRows.previewDescription")}
        stack
        testId="font-preview-row"
      >
        <div
          data-testid="font-preview"
          className="flex w-full min-w-0 flex-col gap-2 rounded-lg bg-surface-muted p-4"
        >
          <p className="break-keep text-body text-ink">
            {formatMessage("settings.fontRows.previewSampleBody")}
          </p>
          <code className="font-mono break-all text-code text-ink">
            {formatMessage("settings.fontRows.previewSampleCode")}
          </code>
        </div>
      </SettingsRow>
      <SettingsRow
        label={formatMessage("settings.fontRows.resetLabel")}
        description={formatMessage("settings.fontRows.resetDescription")}
        testId="font-reset-row"
      >
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!custom}
          onClick={resetUserFonts}
          data-testid="font-reset"
        >
          {formatMessage("settings.fontRows.resetButton")}
        </Button>
      </SettingsRow>
    </>
  );
}

function FontField({
  kind,
  stored,
  missing,
  groups,
  listStatus,
  showInstalledGroup,
  installedGroupLabel,
  installedStatusLabel,
  onPickerOpen,
  onRetryList,
  testId,
}: {
  kind: FontKind;
  stored: string | undefined;
  missing: boolean;
  groups: ReturnType<typeof buildFontPickerGroups>;
  listStatus: FontPickerListStatus;
  showInstalledGroup: boolean;
  installedGroupLabel: string;
  installedStatusLabel: string | undefined;
  onPickerOpen: () => void;
  onRetryList: () => Promise<void>;
  testId: string;
}) {
  const localeService = useLocaleService();
  const t = localeService.formatMessage;
  const missingId = useId();

  function commit(value: string) {
    const result = parseFontName(value);
    if (!result.ok) return;
    setUserFonts(
      kind === "sans" ? { fontSans: result.name ?? null } : { fontMono: result.name ?? null }
    );
  }

  const languageGroupLabel = groups.languageGroup
    ? t(LANGUAGE_GROUP_HEADING_KEY[groups.languageGroup])
    : undefined;
  const pickerDescribedBy = missing ? `font-${kind}-hint ${missingId}` : `font-${kind}-hint`;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <FontPicker
        kind={kind}
        value={stored}
        selectedMissing={missing}
        groups={groups}
        listStatus={listStatus}
        onSelect={commit}
        onOpen={onPickerOpen}
        onRetryList={() => void onRetryList()}
        defaultTriggerLabel={
          kind === "sans"
            ? t("settings.font.systemDefault")
            : t("settings.font.systemMonoDefault")
        }
        defaultOptionLabel={
          kind === "sans" ? t("settings.font.systemName") : t("settings.font.systemMonoName")
        }
        defaultBadgeLabel={t("settings.font.defaultBadge")}
        samplePreviewLabel={t("settings.font.samplePreview")}
        languageGroupLabel={languageGroupLabel}
        installedGroupLabel={installedGroupLabel}
        showInstalledGroup={showInstalledGroup}
        notInstalledLabel={t("settings.font.notInstalled")}
        listAriaLabel={
          kind === "sans"
            ? t("settings.font.pickerBodyLabel")
            : t("settings.font.pickerCodeLabel")
        }
        searchPlaceholder={t("settings.font.searchPlaceholder")}
        searchClearLabel={t("settings.font.searchClear")}
        searchResultsGroupLabel={t("settings.font.searchResultsGroup")}
        searchEmptyLabel={t("settings.font.searchEmpty")}
        formatCount={(count) => localeService.formatNumber(count)}
        installedStatusLabel={installedStatusLabel}
        retryLabel={t("settings.font.listRetry")}
        ariaLabelledBy={`font-${kind}-label`}
        ariaDescribedBy={pickerDescribedBy}
        testId={testId}
      />
      {missing && stored ? (
        <p
          id={missingId}
          role="status"
          className="break-keep text-meta text-warn"
          data-testid={`${testId}-missing`}
        >
          {kind === "sans"
            ? t("settings.font.missingNotice", { name: stored })
            : t("settings.font.missingMonoNotice", { name: stored })}
        </p>
      ) : null}
    </div>
  );
}
