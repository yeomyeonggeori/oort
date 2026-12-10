import * as React from "react";
import { Check } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  ListboxTrigger,
  moveFocusAdjacentTo,
  useRevealActiveOption,
} from "@/design/ui/listbox-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import {
  fontStack,
  normalizeFontKey,
  normalizeFontName,
  type FontKind,
  type FontPickerGroups,
} from "@/design/userFont";

// Reading this as: settings font picker (appearance > font rows) for internal team users
// on web+Tauri, density 7/10, motion 2/10.

// =============================================================================
// 글꼴 고르개 (#6603, 시안 8 C9 ④).
//
// - 맨 위: 「시스템 서체」+「기본」. 예전에 저장해 둔 글꼴이 이 기기에 없을 때만 바로 아래에
//   그 한 줄을 「이 기기에 없음」(견본 없음, 글 색으로 흐리게, 대비 ≥ 4.5:1)으로 둔다.
// - 언어 묶음(`role="group"`, `data-font-group="language"`): 앱 언어가 한국어 · 일본어 ·
//   중국어 간체 · 중국어 번체이고 그 언어의 설치 글꼴이 있으면 「시스템 서체」 바로 아래 첫
//   묶음으로 세운다. 영어 · 스페인어 · 프랑스어 등은 언어 묶음 없이 다음 묶음이 바로 선다.
// - 설치 글꼴 묶음(`role="group"`, `data-font-group="installed"`): 맥 앱은 「이 맥에 설치된
//   글꼴 · N」, 브라우저 길은 불러온 뒤에만 「이 기기에 설치된 글꼴 · N」.
// - 줄마다 견본: 보이는 줄(과 가까운 줄)만 IntersectionObserver로 그 줄의 글꼴을
//   `fontStack(normalizeFontName(name))` → CSSOM `setProperty`로 그려 200줄+ 목록의 비용과
//   레이아웃 흔들림(0px)을 막는다. 견본 문구는 앱 언어의 사전 키(`settings.font.samplePreview`)다.
// - 키보드: 단추에서 ↓·↑·Enter·Space로 열고, 목록에서 ↑·↓·Home·End·글자 키(타이프어헤드)로
//   이동하며 Enter·Space로 고르고 Esc로 단추에 복귀, Tab·Shift+Tab은 닫고 여는 단추 다음·앞
//   초점 대상으로 옮긴다.
// =============================================================================

const TYPEAHEAD_WINDOW = 500;
const FALLBACK_SAMPLE_WINDOW = 15;

export type FontPickerListStatus = "idle" | "loading" | "ok" | "denied" | "error" | "unsupported";

interface FlatOption {
  value: string;
  label: string;
  disabled: boolean;
  rightKind: "badge" | "sample" | "missing";
  rightText?: string;
}

export interface FontPickerProps {
  kind: FontKind;
  /** 저장된 글꼴 이름. undefined이면 시스템 서체(기본). */
  value: string | undefined;
  /** 저장된 글꼴이 이 기기에 없을 때 true. 그 한 줄만 목록에 「이 기기에 없음」으로 세운다. */
  selectedMissing?: boolean;
  groups: FontPickerGroups;
  listStatus: FontPickerListStatus;
  onSelect: (family: string) => void;
  /** 목록을 열 때 호출(맥 앱에서 읽기 실패 후 다시 열 때 재시도 등). */
  onOpen?: () => void;
  /** 읽기 실패 상태에서 목록 안 「다시 시도」 단추를 눌렀을 때 호출. */
  onRetryList?: () => void;
  /** 여는 단추에 보이는 기본 서체 문구(예: 「시스템 서체 (기본)」). */
  defaultTriggerLabel: string;
  /** 목록 첫 줄 이름(예: 「시스템 서체」). */
  defaultOptionLabel: string;
  /** 목록 첫 줄 오른쪽 작은 글(예: 「기본」). */
  defaultBadgeLabel: string;
  /** 줄마다 그 글꼴로 그릴 앱 언어별 견본 문구(예: 「가나다 Aa 123」). */
  samplePreviewLabel: string;
  /** 현재 앱 언어의 글꼴 묶음 머리 글. 영어 · 스페인어 · 프랑스어 등 언어 묶음이 없으면 undefined. */
  languageGroupLabel?: string;
  installedGroupLabel: string;
  /** 둘째 묶음 헤더를 그릴지 여부. 브라우저 불러오기 전(idle)과 API 없음(unsupported)은 false. */
  showInstalledGroup: boolean;
  notInstalledLabel: string;
  listAriaLabel: string;
  /** 목록 안 상태 안내(불러오는 중 · 읽기 실패 · 권한 거절 · 읽기 API 없음 · 읽었는데 0개). */
  installedStatusLabel?: string;
  retryLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  testId: string;
}

function applySampleFont(node: HTMLElement, family: string, fallbackVar: "--font-sans" | "--font-mono"): void {
  if (node.getAttribute("data-font-sample-applied") === "true") return;
  const safe = normalizeFontName(family);
  if (safe === undefined) return;
  // design-preflight-allow: 허용 목록을 통과한 글꼴 이름만 fontStack으로 따옴표 감싸 CSSOM에 넣는다.
  node.style.setProperty("font-family", fontStack(safe, fallbackVar));
  node.setAttribute("data-font-sample-applied", "true");
}

export function FontPicker({
  kind,
  value,
  selectedMissing = false,
  groups,
  listStatus,
  onSelect,
  onOpen,
  onRetryList,
  defaultTriggerLabel,
  defaultOptionLabel,
  defaultBadgeLabel,
  samplePreviewLabel,
  languageGroupLabel,
  installedGroupLabel,
  showInstalledGroup,
  notInstalledLabel,
  listAriaLabel,
  installedStatusLabel,
  retryLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  testId,
}: FontPickerProps) {
  const reactId = React.useId();
  const listId = `${reactId}-list`;
  const languageHeadingId = `${reactId}-language`;
  const installedHeadingId = `${reactId}-installed`;
  const optionId = (index: number) => `${reactId}-opt-${index}`;
  const fallbackVar: "--font-sans" | "--font-mono" = kind === "mono" ? "--font-mono" : "--font-sans";

  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const [contentEl, setContentEl] = React.useState<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const suppressCloseAutoFocusRef = React.useRef(false);
  const typeahead = React.useRef({ text: "", at: 0 });
  const sampleNodesRef = React.useRef(new Map<number, { node: HTMLElement; family: string }>());
  const sampleObserverRef = React.useRef<IntersectionObserver | null>(null);

  const setContentNode = React.useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setContentEl(node);
  }, []);

  const selectedKey = value !== undefined ? normalizeFontKey(value) : "";

  const showLanguageGroup = Boolean(
    groups.languageGroup && languageGroupLabel && groups.language.length > 0
  );

  const hasSavedMissingRow = React.useMemo(() => {
    if (!selectedMissing || value === undefined) return false;
    const existsInLanguage = groups.language.some((opt) => normalizeFontKey(opt.name) === selectedKey);
    const existsInInstalled = groups.installed.some((opt) => normalizeFontKey(opt.name) === selectedKey);
    return !existsInLanguage && !existsInInstalled;
  }, [selectedMissing, value, selectedKey, groups.language, groups.installed]);

  const flatOptions = React.useMemo<FlatOption[]>(() => {
    const items: FlatOption[] = [
      {
        value: "",
        label: defaultOptionLabel,
        disabled: false,
        rightKind: "badge",
        rightText: defaultBadgeLabel,
      },
    ];
    if (hasSavedMissingRow && value !== undefined) {
      items.push({
        value,
        label: value,
        disabled: true,
        rightKind: "missing",
        rightText: notInstalledLabel,
      });
    }
    if (showLanguageGroup) {
      for (const option of groups.language) {
        items.push({
          value: option.name,
          label: option.name,
          disabled: !option.installed,
          rightKind: option.installed ? "sample" : "missing",
          rightText: option.installed ? undefined : notInstalledLabel,
        });
      }
    }
    if (showInstalledGroup) {
      for (const option of groups.installed) {
        items.push({
          value: option.name,
          label: option.name,
          disabled: !option.installed,
          rightKind: "sample",
        });
      }
    }
    return items;
  }, [
    defaultOptionLabel,
    defaultBadgeLabel,
    hasSavedMissingRow,
    value,
    notInstalledLabel,
    showLanguageGroup,
    groups.language,
    showInstalledGroup,
    groups.installed,
  ]);

  const missingRowIndex = hasSavedMissingRow ? 1 : -1;
  const languageStart = 1 + (hasSavedMissingRow ? 1 : 0);
  const installedStart = languageStart + (showLanguageGroup ? groups.language.length : 0);

  const selectedIndex =
    selectedKey === ""
      ? 0
      : flatOptions.findIndex(
          (option, index) => index > 0 && normalizeFontKey(option.value) === selectedKey
        );

  const isEnabled = (index: number) => Boolean(flatOptions[index] && !flatOptions[index].disabled);

  const step = (from: number, dir: 1 | -1): number => {
    for (let i = from + dir; i >= 0 && i < flatOptions.length; i += dir) {
      if (isEnabled(i)) return i;
    }
    return from;
  };

  const edge = (dir: 1 | -1): number => step(dir === 1 ? -1 : flatOptions.length, dir);

  const closeAndFocusTrigger = () => {
    suppressCloseAutoFocusRef.current = false;
    setOpen(false);
    triggerRef.current?.focus();
  };

  const choose = (index: number) => {
    if (!isEnabled(index)) return;
    onSelect(flatOptions[index].value);
    closeAndFocusTrigger();
  };

  const openList = () => {
    suppressCloseAutoFocusRef.current = false;
    typeahead.current = { text: "", at: 0 };
    const initial = selectedIndex >= 0 && isEnabled(selectedIndex) ? selectedIndex : edge(1);
    setActive(initial);
    setOpen(true);
    onOpen?.();
  };

  React.useEffect(() => {
    if (!open) return;
    listRef.current?.focus({ preventScroll: true });
  }, [open]);

  useRevealActiveOption(
    open,
    active,
    (index) => document.getElementById(optionId(index)),
    contentRef
  );

  // 보이는 줄(과 가까운 줄)만 그 줄의 글꼴로 그린다. 200줄 이상 맥 목록에서
  // 화면 밖 줄은 글꼴 래스터화를 미뤄 열림 비용을 낮춘다.
  React.useEffect(() => {
    if (!open || !contentEl) {
      sampleObserverRef.current?.disconnect();
      sampleObserverRef.current = null;
      return;
    }

    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target as HTMLElement;
            const family = el.getAttribute("data-font-sample");
            if (family) applySampleFont(el, family, fallbackVar);
            observer.unobserve(el);
          }
        },
        { root: contentEl, rootMargin: "120px 0px" }
      );
      sampleObserverRef.current = observer;
      for (const { node } of sampleNodesRef.current.values()) {
        if (node.getAttribute("data-font-sample-applied") !== "true") {
          observer.observe(node);
        }
      }
      return () => {
        observer.disconnect();
        sampleObserverRef.current = null;
      };
    }

    // IntersectionObserver가 없는 환경(jsdom 등)에서는 활성 줄 주변만 적용한다.
    const center = active >= 0 ? active : 0;
    for (const [idx, { node, family }] of sampleNodesRef.current.entries()) {
      if (Math.abs(idx - center) <= FALLBACK_SAMPLE_WINDOW) {
        applySampleFont(node, family, fallbackVar);
      }
    }
    return undefined;
  }, [open, contentEl, active, fallbackVar, flatOptions]);

  const registerSampleNode = React.useCallback(
    (index: number, family: string, node: HTMLElement | null) => {
      const map = sampleNodesRef.current;
      const existing = map.get(index);
      if (node === null) {
        if (existing) {
          sampleObserverRef.current?.unobserve(existing.node);
          map.delete(index);
        }
        return;
      }
      if (existing && existing.node === node && existing.family === family) return;
      map.set(index, { node, family });
      if (sampleObserverRef.current && node.getAttribute("data-font-sample-applied") !== "true") {
        sampleObserverRef.current.observe(node);
      } else if (
        typeof IntersectionObserver === "undefined" &&
        open &&
        Math.abs(index - (active >= 0 ? active : 0)) <= FALLBACK_SAMPLE_WINDOW
      ) {
        applySampleFont(node, family, fallbackVar);
      }
    },
    [open, active, fallbackVar]
  );

  const runTypeahead = (char: string) => {
    const now = Date.now();
    const prev = typeahead.current;
    const text = (now - prev.at < TYPEAHEAD_WINDOW ? prev.text : "") + char.toLocaleLowerCase();
    typeahead.current = { text, at: now };
    const repeated = text.length > 1 && [...text].every((c) => c === text[0]);
    const needle = repeated ? text[0] : text;
    const start = repeated || text.length === 1 ? active + 1 : Math.max(active, 0);
    const total = flatOptions.length;
    for (let offset = 0; offset < total; offset++) {
      const idx = (start + offset) % total;
      if (isEnabled(idx) && flatOptions[idx].label.toLocaleLowerCase().startsWith(needle)) {
        setActive(idx);
        return;
      }
    }
  };

  const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Enter" ||
      event.key === " "
    ) {
      event.preventDefault();
      if (!open) openList();
    }
  };

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((current) => step(current, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive((current) => step(current, -1));
        break;
      case "Home":
        event.preventDefault();
        setActive(edge(1));
        break;
      case "End":
        event.preventDefault();
        setActive(edge(-1));
        break;
      case "Enter":
        event.preventDefault();
        choose(active);
        break;
      case " ": {
        event.preventDefault();
        const now = Date.now();
        if (now - typeahead.current.at < TYPEAHEAD_WINDOW && typeahead.current.text.length > 0) {
          runTypeahead(" ");
        } else {
          choose(active);
        }
        break;
      }
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        closeAndFocusTrigger();
        break;
      case "Tab": {
        event.preventDefault();
        suppressCloseAutoFocusRef.current = true;
        const direction: 1 | -1 = event.shiftKey ? -1 : 1;
        setOpen(false);
        moveFocusAdjacentTo(triggerRef.current, direction, contentRef.current);
        break;
      }
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          runTypeahead(event.key);
        }
        break;
    }
  };

  const renderOption = (option: FlatOption, index: number, installedFlag?: boolean) => {
    const isSelected = index === selectedIndex;
    return (
      <div
        key={`${index}-${option.value}`}
        id={optionId(index)}
        role="option"
        aria-selected={isSelected}
        aria-disabled={option.disabled || undefined}
        data-value={option.value}
        data-font-installed={installedFlag === undefined ? undefined : String(installedFlag)}
        data-active={index === active ? "" : undefined}
        onPointerMove={() => {
          if (isEnabled(index) && active !== index) setActive(index);
        }}
        onClick={() => choose(index)}
        className={cn(
          "tap-target flex min-h-field cursor-default select-none items-center gap-2 rounded-md px-3 py-2 text-label press-instant-fill active:bg-surface-pressed",
          // 없는 글꼴 줄은 전체 opacity 대신 글 색(ink-muted)으로 흐리게 해 대비 ≥ 4.5:1을 지킨다.
          option.disabled ? "pointer-events-none text-ink-muted" : "text-ink",
          index === active && "bg-surface-hover"
        )}
      >
        <span
          aria-hidden="true"
          data-font-check-slot=""
          className="inline-flex size-4 shrink-0 items-center justify-center"
        >
          {isSelected ? (
            <Check className={cn("size-4", option.disabled ? "text-ink-muted" : "text-ink")} />
          ) : null}
        </span>
        <span className="min-w-0 flex-1 break-keep [overflow-wrap:anywhere]">{option.label}</span>
        {option.rightKind === "sample" ? (
          <span
            ref={(node) => registerSampleNode(index, option.value, node)}
            aria-hidden="true"
            data-font-sample={option.value}
            className="w-action-sm shrink-0 overflow-hidden text-ellipsis whitespace-nowrap text-right text-meta text-ink-muted"
          >
            {samplePreviewLabel}
          </span>
        ) : option.rightText ? (
          <span
            data-font-row-meta={option.rightKind}
            className="shrink-0 text-meta text-ink-muted"
          >
            {option.rightText}
          </span>
        ) : null}
      </div>
    );
  };

  const renderStatusBlock = () => {
    if (!installedStatusLabel) return null;
    return (
      <div
        data-testid={`${testId}-installed-status`}
        data-list-status={listStatus}
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-meta text-ink-muted"
      >
        <span className="min-w-0 flex-1 break-keep">{installedStatusLabel}</span>
        {listStatus === "error" && onRetryList && retryLabel ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onRetryList}
            data-testid={`${testId}-installed-retry`}
            className="shrink-0"
          >
            {retryLabel}
          </Button>
        ) : null}
      </div>
    );
  };

  const displayLabel = value ?? defaultTriggerLabel;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) openList();
        else setOpen(false);
      }}
    >
      <PopoverTrigger asChild>
        <ListboxTrigger
          ref={triggerRef}
          open={open}
          listId={listId}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          data-testid={`${testId}-picker`}
          data-font-kind={kind}
          data-value={value ?? ""}
          hasValue={Boolean(value)}
          displayText={displayLabel}
          onKeyDown={onTriggerKeyDown}
          className="px-3"
        />
      </PopoverTrigger>
      <PopoverContent
        ref={setContentNode}
        side="bottom"
        align="start"
        sideOffset={4}
        className="max-h-pane-md-fit w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-lg p-1"
        onWheel={(event) => event.stopPropagation()}
        onTouchMove={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          listRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          if (suppressCloseAutoFocusRef.current) {
            suppressCloseAutoFocusRef.current = false;
            event.preventDefault();
          }
        }}
      >
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-label={listAriaLabel}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          data-testid={`${testId}-listbox`}
          onKeyDown={onListKeyDown}
          className="flex flex-col gap-px rounded-md outline-none focus-visible:focus-ring"
        >
          {renderOption(flatOptions[0], 0)}
          {missingRowIndex >= 0
            ? renderOption(flatOptions[missingRowIndex], missingRowIndex, false)
            : null}
          {showLanguageGroup ? (
            <div
              role="group"
              aria-labelledby={languageHeadingId}
              data-font-group="language"
              data-font-language={groups.languageGroup ?? undefined}
              data-testid={`${testId}-group-language`}
              className="mt-1 flex flex-col gap-px border-t border-line pt-1"
            >
              <div
                id={languageHeadingId}
                role="presentation"
                className="px-3 py-1 text-meta font-semibold text-ink-muted"
              >
                {languageGroupLabel}
              </div>
              {groups.language.map((option, offset) =>
                renderOption(
                  flatOptions[languageStart + offset],
                  languageStart + offset,
                  option.installed
                )
              )}
            </div>
          ) : null}
          {showInstalledGroup ? (
            <div
              role="group"
              aria-labelledby={installedHeadingId}
              data-font-group="installed"
              data-testid={`${testId}-group-installed`}
              className="mt-1 flex flex-col gap-px border-t border-line pt-1"
            >
              <div
                id={installedHeadingId}
                role="presentation"
                className="px-3 py-1 text-meta font-semibold text-ink-muted"
              >
                {installedGroupLabel}
              </div>
              {groups.installed.length > 0
                ? groups.installed.map((option, offset) =>
                    renderOption(
                      flatOptions[installedStart + offset],
                      installedStart + offset,
                      option.installed
                    )
                  )
                : renderStatusBlock()}
            </div>
          ) : installedStatusLabel ? (
            <div className="mt-1 border-t border-line pt-1">{renderStatusBlock()}</div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
