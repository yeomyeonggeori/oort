import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { resetUserFonts, setUserFonts, useFontMono, useFontSans } from "@/design/theme";
import {
  applyUserFonts,
  buildFontPickerGroups,
  effectiveUserFonts,
  FONT_NAME_MAX,
  installedFontsSource,
  loadAvailableFontFamilies,
  parseFontName,
  probeFontInstalled,
  resolveFontAvailability,
  setMissingUserFontNames,
  type FontKind,
  type FontProbe,
  type InstalledFontsResult,
  type InstalledFontsSource,
} from "@/design/userFont";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { FontPicker } from "./FontPicker";
import { SettingsRow } from "./shell/SettingsRow";

// =============================================================================
// 설정 > 모양 > 글꼴 (#3774 단계 2, #6603 시안 8 C9 ④).
//
// 기본은 시스템 서체다. 본문·코드 두 줄에서 목록(위에 한글 글꼴 묶음, 아래에 이 기기에
// 설치된 글꼴)으로 고르거나 이름을 직접 적는다(글꼴 파일 0개, 바깥 요청 0건).
//
// 설치된 글꼴 목록:
//   - 맥 데스크탑 앱: 0-인자 `installed_fonts_list` 명령으로 이름만 자동 조회한다.
//   - 브라우저: `queryLocalFonts`가 있는 곳에서는 「설치된 글꼴 불러오기」로 받는다.
//   - 저장된 글꼴이 이 기기에 없으면 시스템 서체로 그리고 그 줄에 한 줄 알림을 세운다.
// =============================================================================

const REASON: Record<"chars" | "long", string> = {
  chars: "글꼴 이름에는 글자, 숫자, 공백, 점, 밑줄, 하이픈, +, &만 쓸 수 있어요.",
  long: `글꼴 이름은 ${FONT_NAME_MAX}자까지만 쓸 수 있어요.`,
};

type ListState = { status: "idle" } | { status: "loading" } | InstalledFontsResult;

export interface FontFamilyRowsProps {
  /** 시험에서 로컬 글꼴 설치 여부 판정을 주입할 때만 쓴다. 기본은 브라우저 캔버스 측정. */
  probeFont?: FontProbe;
}

export function FontFamilyRows({ probeFont = probeFontInstalled }: FontFamilyRowsProps = {}) {
  const t = useFormatMessage();
  const fontSans = useFontSans();
  const fontMono = useFontMono();
  const listId = useId();
  const source: InstalledFontsSource = installedFontsSource();
  const [families, setFamilies] = useState<string[]>([]);
  const [list, setList] = useState<ListState>(() =>
    source === "desktop"
      ? { status: "loading" }
      : source === "browser"
        ? { status: "idle" }
        : { status: "unsupported" }
  );

  const loadList = useCallback(async () => {
    setList({ status: "loading" });
    const result = await loadAvailableFontFamilies();
    if (result.status === "ok") setFamilies(result.families);
    setList(result);
  }, []);

  // 맥 데스크탑 앱에서는 권한 팝업 없이 CoreText 이름 목록을 바로 읽을 수 있으므로 처음 한 번 채운다.
  useEffect(() => {
    if (source !== "desktop") return;
    let cancelled = false;
    void loadAvailableFontFamilies().then((result) => {
      if (cancelled) return;
      if (result.status === "ok") setFamilies(result.families);
      setList(result);
    });
    return () => {
      cancelled = true;
    };
  }, [source]);

  const authoritativeFamilies = list.status === "ok" ? families : null;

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
    () => buildFontPickerGroups({ kind: "sans", installedFamilies: authoritativeFamilies, probe: probeFont }),
    [authoritativeFamilies, probeFont]
  );
  const monoGroups = useMemo(
    () => buildFontPickerGroups({ kind: "mono", installedFamilies: authoritativeFamilies, probe: probeFont }),
    [authoritativeFamilies, probeFont]
  );

  const installedEmptyLabel =
    source === "browser" && list.status === "idle"
      ? t("settings.font.installedLoadPrompt")
      : t("settings.font.installedEmpty");

  const listHint =
    source === "desktop" && list.status === "ok" && families.length > 0
      ? t("settings.font.listReadyDesktop", { count: families.length })
      : listMessage(list, families.length);

  const custom = fontSans !== undefined || fontMono !== undefined;

  return (
    <>
      <datalist id={listId}>
        {families.map((family) => (
          <option key={family} value={family} />
        ))}
      </datalist>
      <SettingsRow
        label="본문 글꼴"
        description="메시지와 설정 같은 앱 전체 글자에 써요. 비워 두면 시스템 서체예요."
        labelId="font-sans-label"
        descriptionId="font-sans-hint"
        stack
      >
        <FontField
          kind="sans"
          stored={fontSans}
          missing={sansMissing}
          groups={sansGroups}
          installedEmptyLabel={installedEmptyLabel}
          listId={listId}
          families={families}
          placeholder="예: Pretendard"
          testId="font-sans"
        />
      </SettingsRow>
      <SettingsRow
        label="코드 글꼴"
        description="코드 블록, 명령어, 숫자 열에 써요. 비워 두면 시스템 고정폭 서체예요."
        labelId="font-mono-label"
        descriptionId="font-mono-hint"
        stack
      >
        <FontField
          kind="mono"
          stored={fontMono}
          missing={monoMissing}
          groups={monoGroups}
          installedEmptyLabel={installedEmptyLabel}
          listId={listId}
          families={families}
          placeholder="예: D2Coding"
          testId="font-mono"
        />
      </SettingsRow>
      <SettingsRow
        label="설치된 글꼴"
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
            {list.status === "ok" ? "글꼴 목록 다시 불러오기" : "설치된 글꼴 불러오기"}
          </Button>
        ) : null}
      </SettingsRow>
      <SettingsRow label="미리보기" description="적용한 글꼴이 이렇게 보여요." stack testId="font-preview-row">
        <div
          data-testid="font-preview"
          className="flex w-full min-w-0 flex-col gap-2 rounded-lg bg-surface-muted p-4"
        >
          <p className="break-keep text-body text-ink">
            오늘 배포는 Friday 오후로 미뤘어요. QA 끝나면 release notes를 채널에 올려 줄래요?
          </p>
          <code className="font-mono break-all text-code text-ink">
            git switch -c fix/3774-font-picker && npm test
          </code>
        </div>
      </SettingsRow>
      <SettingsRow label="되돌리기" description="두 칸을 비우고 시스템 서체로 돌아가요." testId="font-reset-row">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!custom}
          onClick={resetUserFonts}
          data-testid="font-reset"
        >
          기본으로 되돌리기
        </Button>
      </SettingsRow>
    </>
  );
}

function listMessage(list: ListState, count: number): string {
  switch (list.status) {
    case "idle":
      return "이 기기의 글꼴 목록을 불러와 입력 칸의 후보로 보여 줘요. 브라우저가 허용을 물을 수 있어요.";
    case "loading":
      return "설치된 글꼴을 불러오고 있어요.";
    case "ok":
      return count > 0
        ? `설치된 글꼴 ${count}개를 불러왔어요. 위 칸에 글자를 입력하면 후보가 나와요.`
        : "불러올 수 있는 글꼴이 없어요. 이름을 직접 입력해 주세요.";
    case "denied":
      return "글꼴 목록을 볼 권한이 없어요. 브라우저의 사이트 설정에서 허용하거나, 이름을 직접 입력해 주세요.";
    case "error":
      return "글꼴 목록을 불러오지 못했어요. 다시 시도하거나, 이름을 직접 입력해 주세요.";
    case "unsupported":
      return "이 앱에서는 설치된 글꼴 목록을 볼 수 없어요. 글꼴 이름을 직접 입력해 주세요.";
  }
}

function FontField({
  kind,
  stored,
  missing,
  groups,
  installedEmptyLabel,
  listId,
  families,
  placeholder,
  testId,
}: {
  kind: FontKind;
  stored: string | undefined;
  missing: boolean;
  groups: ReturnType<typeof buildFontPickerGroups>;
  installedEmptyLabel: string;
  listId: string;
  families: string[];
  placeholder: string;
  testId: string;
}) {
  const t = useFormatMessage();
  const errorId = useId();
  const missingId = useId();
  const inputId = useId();
  const manualLabelId = useId();
  const [draft, setDraft] = useState(stored ?? "");
  const [problem, setProblem] = useState<string | null>(null);

  // 되돌리기나 다른 탭의 변경이 저장값을 바꾸면 칸도 따라간다.
  useEffect(() => {
    setDraft(stored ?? "");
    setProblem(null);
  }, [stored]);

  function commit(value: string) {
    const result = parseFontName(value);
    if (!result.ok) {
      setProblem(REASON[result.reason]);
      return;
    }
    setProblem(null);
    setUserFonts(kind === "sans" ? { fontSans: result.name ?? null } : { fontMono: result.name ?? null });
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    commit(draft);
  }

  const applied = parseFontName(draft);
  const unchanged = applied.ok && applied.name === stored;

  const pickerDescribedBy = missing ? `font-${kind}-hint ${missingId}` : `font-${kind}-hint`;
  const inputDescribedBy = [
    `font-${kind}-hint`,
    missing ? missingId : null,
    problem ? errorId : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <FontPicker
        kind={kind}
        value={stored}
        groups={groups}
        onSelect={commit}
        defaultLabel={
          kind === "sans"
            ? t("settings.font.systemDefault")
            : t("settings.font.systemMonoDefault")
        }
        koreanGroupLabel={t("settings.font.groupKorean")}
        installedGroupLabel={t("settings.font.groupInstalled")}
        notInstalledLabel={t("settings.font.notInstalled")}
        listAriaLabel={
          kind === "sans"
            ? t("settings.font.pickerBodyLabel")
            : t("settings.font.pickerCodeLabel")
        }
        installedEmptyLabel={installedEmptyLabel}
        ariaLabelledBy={`font-${kind}-label`}
        ariaDescribedBy={pickerDescribedBy}
        testId={testId}
      />
      <form onSubmit={onSubmit} className="flex w-full min-w-0 flex-col gap-1" noValidate>
        <label id={manualLabelId} htmlFor={inputId} className="text-timestamp text-ink-muted">
          {t("settings.font.enterByName")}
        </label>
        <div className="flex min-w-0 items-center gap-2">
          <Input
            id={inputId}
            type="text"
            value={draft}
            list={listId}
            placeholder={placeholder}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={FONT_NAME_MAX * 2}
            aria-labelledby={`font-${kind}-label ${manualLabelId}`}
            aria-describedby={inputDescribedBy}
            aria-invalid={problem ? true : undefined}
            className={problem ? "border-danger" : undefined}
            data-testid={`${testId}-input`}
            onChange={(event) => {
              const value = event.target.value;
              setDraft(value);
              setProblem(null);
              // 후보를 골랐다면(목록과 정확히 같은 이름) 바로 적용한다.
              if (families.includes(value)) commit(value);
            }}
          />
          <Button type="submit" size="sm" disabled={unchanged} data-testid={`${testId}-apply`}>
            글꼴 적용하기
          </Button>
        </div>
      </form>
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
      {problem ? (
        <p id={errorId} role="alert" className="break-keep text-meta text-danger" data-testid={`${testId}-error`}>
          {problem}
        </p>
      ) : null}
    </div>
  );
}
