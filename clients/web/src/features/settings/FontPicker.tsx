import * as React from "react";
import { Check, Search, X } from "lucide-react";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import {
  ListboxTrigger,
  moveFocusAdjacentTo,
  scrollOptionIntoContainer,
  useRevealActiveOption,
} from "@/design/ui/listbox-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import {
  findFontMatchRanges,
  fontStack,
  matchFontSearch,
  normalizeFontKey,
  normalizeFontName,
  type FontKind,
  type FontMatchRange,
  type FontPickerGroups,
  type FontSearchMatch,
} from "@/design/userFont";

// Reading this as: settings font picker (appearance > font rows) for internal team users
// on web+Tauri, density 7/10, motion 2/10.

// =============================================================================
// 글꼴 고르개 (#6603 시안 8 C9 ④, #6703 시안 12-10 F1~F4).
//
// - 맨 위 고정 찾기 칸(F2): 열면 바로 입력할 수 있고 ↓로 목록에 내려간다. 찾는 중에는
//   묶음 없이 맞는 글꼴만 「찾은 글꼴 n」 아래에 서고 맞은 글자가 강조된다. 한글 이름과
//   영어 이름(정식 이름 · 시스템 현지화 이름 · 별칭) 모두로 찾고, 한글 조합 중 Esc는
//   공용 `Input`의 IME 가드가 조합만 취소한다. 맞는 글꼴이 없으면 한 줄 안내(F3), 찾기를
//   지우면 고른 줄이 다시 창 안에 선다.
// - 기본 상태: 맨 위 「시스템 서체」+「기본」. 예전에 저장해 둔 글꼴이 이 기기에 없을 때만
//   바로 아래에 그 한 줄을 「이 기기에 없음」(견본 없음, 글 색으로 흐리게, 대비 ≥ 4.5:1)으로 둔다.
// - 언어 묶음(`role="group"`, `data-font-group="language"`): 앱 언어가 한국어 · 일본어 ·
//   중국어 간체 · 중국어 번체이고 그 언어의 설치 글꼴이 있으면 「시스템 서체」 바로 아래 첫
//   묶음으로 세운다(F1). 영어 · 스페인어 · 프랑스어 등은 언어 묶음 없이 다음 묶음이 바로 선다(F4).
// - 묶음 머리: 왼쪽 묶음 이름, 오른쪽 끝 옅은 글꼴 수(「· N」 꼴 없음, F1).
// - 줄마다 견본: 보이는 줄(과 가까운 줄)만 IntersectionObserver로 그 줄의 글꼴을
//   `fontStack(normalizeFontName(name))` → CSSOM `setProperty`로 그려 200줄+ 목록의 비용과
//   레이아웃 흔들림(0px)을 막는다. 견본 문구는 앱 언어의 사전 키(`settings.font.samplePreview`)다.
// - 키보드: 단추에서 ↓·↑·Enter·Space로 열어 찾기 칸에 초점을 두고, ↓로 목록에 내려가
//   ↑·↓·Home·End·Enter·Space로 고르며(목록 첫 줄에서 ↑는 찾기 칸 복귀), Esc로 단추에 복귀,
//   Tab·Shift+Tab은 닫고 여는 단추 다음·앞 초점 대상으로 옮긴다.
// =============================================================================

const TYPEAHEAD_WINDOW = 500;
const FALLBACK_SAMPLE_WINDOW = 15;

export type FontPickerListStatus = "idle" | "loading" | "ok" | "denied" | "error" | "unsupported";

interface FlatOption {
  value: string;
  label: string;
  disabled: boolean;
  installed?: boolean;
  rightKind: "badge" | "sample" | "missing";
  rightText?: string;
  match?: FontSearchMatch;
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
  /** 목록 맨 위 찾기 칸 자리표시자 · 접근성 이름(F2). */
  searchPlaceholder: string;
  /** 찾기 칸 지우기 단추 접근성 이름(F2). */
  searchClearLabel: string;
  /** 검색 결과 묶음 머리 이름(예: 「찾은 글꼴」, F2). */
  searchResultsGroupLabel: string;
  /** 맞는 글꼴이 없을 때 보여 줄 한 줄 안내(F3). */
  searchEmptyLabel: string;
  /** 묶음 머리 오른쪽 글꼴 수 포맷터. 기본은 정수 문자열. */
  formatCount?: (count: number) => string;
  /** 목록 안 상태 안내(불러오는 중 · 읽기 실패 · 권한 거절 · 읽기 API 없음 · 읽었는데 0개). */
  installedStatusLabel?: string;
  retryLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  testId: string;
}

function applySampleFont(node: HTMLElement, family: string, fallbackVar: "--font-sans" | "--font-mono"): void {
  const safe = normalizeFontName(family);
  if (safe === undefined) return;
  if (
    node.getAttribute("data-font-sample-applied") === "true" &&
    node.getAttribute("data-font-sample-applied-family") === safe
  ) {
    return;
  }
  // design-preflight-allow: 허용 목록을 통과한 글꼴 이름만 fontStack으로 따옴표 감싸 CSSOM에 넣는다.
  node.style.setProperty("font-family", fontStack(safe, fallbackVar));
  node.setAttribute("data-font-sample-applied", "true");
  node.setAttribute("data-font-sample-applied-family", safe);
}

function renderHighlightedText(text: string, ranges: readonly FontMatchRange[]): React.ReactNode {
  const nfc = text.normalize("NFC");
  if (ranges.length === 0) return nfc;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i]!;
    if (range.start > cursor) {
      nodes.push(nfc.slice(cursor, range.start));
    }
    nodes.push(
      <mark
        key={`${range.start}-${range.end}`}
        data-font-match=""
        className="rounded-sm bg-signal-soft text-ink"
      >
        {nfc.slice(range.start, range.end)}
      </mark>
    );
    cursor = range.end;
  }
  if (cursor < nfc.length) {
    nodes.push(nfc.slice(cursor));
  }
  return nodes;
}

const defaultFormatCount = (count: number) => String(count);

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
  searchPlaceholder,
  searchClearLabel,
  searchResultsGroupLabel,
  searchEmptyLabel,
  formatCount = defaultFormatCount,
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
  const searchHeadingId = `${reactId}-search-results`;
  const optionId = (index: number) => `${reactId}-opt-${index}`;
  const fallbackVar: "--font-sans" | "--font-mono" = kind === "mono" ? "--font-mono" : "--font-sans";

  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [active, setActive] = React.useState(-1);
  const [scrollEl, setScrollEl] = React.useState<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const suppressCloseAutoFocusRef = React.useRef(false);
  const wasSearchingRef = React.useRef(false);
  const typeahead = React.useRef({ text: "", at: 0 });
  const sampleNodesRef = React.useRef(new Map<number, { node: HTMLElement; family: string }>());
  const sampleObserverRef = React.useRef<IntersectionObserver | null>(null);

  const setContentNode = React.useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
  }, []);

  const setScrollNode = React.useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollEl(node);
  }, []);

  const selectedKey = value !== undefined ? normalizeFontKey(value) : "";
  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  const showLanguageGroup = Boolean(
    groups.languageGroup && languageGroupLabel && groups.language.length > 0
  );

  const hasSavedMissingRow = React.useMemo(() => {
    if (!selectedMissing || value === undefined) return false;
    const existsInLanguage = groups.language.some((opt) => normalizeFontKey(opt.name) === selectedKey);
    const existsInInstalled = groups.installed.some((opt) => normalizeFontKey(opt.name) === selectedKey);
    return !existsInLanguage && !existsInInstalled;
  }, [selectedMissing, value, selectedKey, groups.language, groups.installed]);

  const browseOptions = React.useMemo<FlatOption[]>(() => {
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
        installed: false,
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
          installed: option.installed,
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
          installed: option.installed,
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

  const searchOptions = React.useMemo<FlatOption[]>(() => {
    if (!isSearching) return [];
    const items: FlatOption[] = [];
    const seen = new Set<string>();

    const defaultRanges = findFontMatchRanges(defaultOptionLabel, trimmedQuery);
    if (defaultRanges.length > 0) {
      items.push({
        value: "",
        label: defaultOptionLabel,
        disabled: false,
        rightKind: "badge",
        rightText: defaultBadgeLabel,
        match: {
          source: "name",
          matchedText: defaultOptionLabel.normalize("NFC"),
          ranges: defaultRanges,
        },
      });
    }

    const candidates = [
      ...(showLanguageGroup ? groups.language : []),
      ...(showInstalledGroup ? groups.installed : []),
    ];
    for (const option of candidates) {
      if (!option.installed) continue;
      const key = normalizeFontKey(option.name);
      if (seen.has(key)) continue;
      const match = matchFontSearch(option, trimmedQuery);
      if (match === null) continue;
      seen.add(key);
      items.push({
        value: option.name,
        label: option.name,
        disabled: false,
        installed: true,
        rightKind: "sample",
        match,
      });
    }

    return items;
  }, [
    isSearching,
    trimmedQuery,
    defaultOptionLabel,
    defaultBadgeLabel,
    showLanguageGroup,
    groups.language,
    showInstalledGroup,
    groups.installed,
  ]);

  const flatOptions = isSearching ? searchOptions : browseOptions;

  const missingRowIndex = !isSearching && hasSavedMissingRow ? 1 : -1;
  const languageStart = 1 + (hasSavedMissingRow ? 1 : 0);
  const installedStart = languageStart + (showLanguageGroup ? groups.language.length : 0);

  const findSelectedIndex = (options: readonly FlatOption[]): number =>
    options.findIndex((option) =>
      selectedKey === ""
        ? option.value === ""
        : option.value !== "" && normalizeFontKey(option.value) === selectedKey
    );

  const selectedIndex = findSelectedIndex(flatOptions);

  const isEnabledIn = (options: readonly FlatOption[], index: number) =>
    Boolean(options[index] && !options[index].disabled);

  const isEnabled = (index: number) => isEnabledIn(flatOptions, index);

  const step = (from: number, dir: 1 | -1): number => {
    for (let i = from + dir; i >= 0 && i < flatOptions.length; i += dir) {
      if (isEnabled(i)) return i;
    }
    return from;
  };

  const edgeIn = (options: readonly FlatOption[], dir: 1 | -1): number => {
    for (
      let i = dir === 1 ? 0 : options.length - 1;
      i >= 0 && i < options.length;
      i += dir
    ) {
      if (isEnabledIn(options, i)) return i;
    }
    return -1;
  };

  const edge = (dir: 1 | -1): number => edgeIn(flatOptions, dir);

  const closeAndFocusTrigger = () => {
    suppressCloseAutoFocusRef.current = false;
    setQuery("");
    setOpen(false);
    triggerRef.current?.focus();
  };

  const closeAndMoveFocus = (direction: 1 | -1) => {
    suppressCloseAutoFocusRef.current = true;
    setQuery("");
    setOpen(false);
    moveFocusAdjacentTo(triggerRef.current, direction, contentRef.current);
  };

  const choose = (index: number) => {
    if (!isEnabled(index)) return;
    onSelect(flatOptions[index].value);
    closeAndFocusTrigger();
  };

  const openList = () => {
    suppressCloseAutoFocusRef.current = false;
    wasSearchingRef.current = false;
    typeahead.current = { text: "", at: 0 };
    setQuery("");
    const browseSelected = findSelectedIndex(browseOptions);
    const initial =
      browseSelected >= 0 && isEnabledIn(browseOptions, browseSelected)
        ? browseSelected
        : edgeIn(browseOptions, 1);
    setActive(initial);
    setOpen(true);
    onOpen?.();
  };

  const clearQuery = () => {
    setQuery("");
    searchInputRef.current?.focus({ preventScroll: true });
  };

  React.useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open]);

  // 찾는 중에는 첫 결과로 맞추고 맨 위에서 보여 주며, 찾기를 지우면 고른 줄을 다시 창 안에 세운다(F2 · F3).
  React.useEffect(() => {
    if (!open) {
      wasSearchingRef.current = false;
      return;
    }
    if (isSearching) {
      wasSearchingRef.current = true;
      setActive(edgeIn(searchOptions, 1));
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      return;
    }
    if (!wasSearchingRef.current) return;
    wasSearchingRef.current = false;

    const browseSelected = findSelectedIndex(browseOptions);
    const target =
      browseSelected >= 0 && isEnabledIn(browseOptions, browseSelected)
        ? browseSelected
        : edgeIn(browseOptions, 1);
    setActive(target);

    if (target < 0) return;
    const reveal = () =>
      scrollOptionIntoContainer(scrollRef.current, document.getElementById(optionId(target)), "center");
    reveal();
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      reveal();
      raf2 = requestAnimationFrame(reveal);
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isSearching, trimmedQuery, searchOptions.length]);

  useRevealActiveOption(
    open,
    active,
    (index) => document.getElementById(optionId(index)),
    scrollRef
  );

  // 보이는 줄(과 가까운 줄)만 그 줄의 글꼴로 그린다. 200줄 이상 맥 목록에서
  // 화면 밖 줄은 글꼴 래스터화를 미뤄 열림 비용을 낮춘다.
  React.useEffect(() => {
    if (!open || !scrollEl) {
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
        { root: scrollEl, rootMargin: "120px 0px" }
      );
      sampleObserverRef.current = observer;
      for (const { node, family } of sampleNodesRef.current.values()) {
        if (
          node.getAttribute("data-font-sample-applied") !== "true" ||
          node.getAttribute("data-font-sample-applied-family") !== family
        ) {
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
  }, [open, scrollEl, active, fallbackVar, flatOptions]);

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
      if (
        sampleObserverRef.current &&
        (node.getAttribute("data-font-sample-applied") !== "true" ||
          node.getAttribute("data-font-sample-applied-family") !== family)
      ) {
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

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // 한글 등 입력기 조합 중의 키(Esc · Enter · 화살표)는 입력기가 끝까지 처리한다.
    if (isComposingEvent(event.nativeEvent)) return;

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        const first = edge(1);
        if (first < 0) return;
        const target = active >= 0 && isEnabled(active) ? active : first;
        setActive(target);
        listRef.current?.focus({ preventScroll: true });
        scrollOptionIntoContainer(
          scrollRef.current,
          document.getElementById(optionId(target)),
          "nearest"
        );
        break;
      }
      case "Home":
        if (query.length === 0) {
          event.preventDefault();
          const first = edge(1);
          if (first >= 0) {
            setActive(first);
            scrollOptionIntoContainer(
              scrollRef.current,
              document.getElementById(optionId(first)),
              "nearest"
            );
          }
        }
        break;
      case "End":
        if (query.length === 0) {
          event.preventDefault();
          const last = edge(-1);
          if (last >= 0) {
            setActive(last);
            scrollOptionIntoContainer(
              scrollRef.current,
              document.getElementById(optionId(last)),
              "nearest"
            );
          }
        }
        break;
      case "Enter":
        if (active >= 0 && isEnabled(active)) {
          event.preventDefault();
          choose(active);
        }
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        closeAndFocusTrigger();
        break;
      case "Tab":
        event.preventDefault();
        closeAndMoveFocus(event.shiftKey ? -1 : 1);
        break;
      default:
        break;
    }
  };

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((current) => step(current, 1));
        break;
      case "ArrowUp": {
        event.preventDefault();
        const first = edge(1);
        if (first < 0 || active <= first) {
          searchInputRef.current?.focus({ preventScroll: true });
        } else {
          setActive((current) => step(current, -1));
        }
        break;
      }
      case "Home": {
        event.preventDefault();
        const first = edge(1);
        setActive(first);
        if (first >= 0) {
          scrollOptionIntoContainer(
            scrollRef.current,
            document.getElementById(optionId(first)),
            "nearest"
          );
        }
        break;
      }
      case "End": {
        event.preventDefault();
        const last = edge(-1);
        setActive(last);
        if (last >= 0) {
          scrollOptionIntoContainer(
            scrollRef.current,
            document.getElementById(optionId(last)),
            "nearest"
          );
        }
        break;
      }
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
      case "Tab":
        event.preventDefault();
        closeAndMoveFocus(event.shiftKey ? -1 : 1);
        break;
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          runTypeahead(event.key);
        }
        break;
    }
  };

  const renderGroupHeading = (id: string, title: string, count: number) => (
    <div
      id={id}
      role="presentation"
      className="flex items-center justify-between gap-2 px-3 py-1 text-meta font-semibold text-ink-muted"
    >
      <span data-font-group-title="" className="min-w-0 truncate">
        {title}
      </span>
      {count > 0 ? (
        <span
          data-font-group-count=""
          data-numeric=""
          className="shrink-0 font-normal text-ink-muted"
        >
          {formatCount(count)}
        </span>
      ) : null}
    </div>
  );

  const renderOption = (option: FlatOption, index: number, installedFlag?: boolean) => {
    const isSelected = index === selectedIndex;
    const resolvedInstalled = installedFlag ?? option.installed;
    return (
      <div
        key={`${isSearching ? "s" : "b"}-${index}-${option.value}`}
        id={optionId(index)}
        role="option"
        aria-selected={isSelected}
        aria-disabled={option.disabled || undefined}
        data-value={option.value}
        data-font-installed={resolvedInstalled === undefined ? undefined : String(resolvedInstalled)}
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
        {option.match?.source === "alias" ? (
          <span className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden">
            <span className="min-w-0 truncate">{option.label}</span>
            <span
              data-font-match-alias=""
              className="min-w-0 shrink truncate text-meta text-ink-muted"
            >
              {renderHighlightedText(option.match.matchedText, option.match.ranges)}
            </span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate">
            {option.match?.source === "name"
              ? renderHighlightedText(option.label, option.match.ranges)
              : option.label}
          </span>
        )}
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
        else {
          setQuery("");
          setOpen(false);
        }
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
        className="flex max-h-pane-md-fit w-[var(--radix-popover-trigger-width)] flex-col overflow-hidden rounded-lg p-0"
        onWheel={(event) => event.stopPropagation()}
        onTouchMove={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          searchInputRef.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          closeAndFocusTrigger();
        }}
        onCloseAutoFocus={(event) => {
          if (suppressCloseAutoFocusRef.current) {
            suppressCloseAutoFocusRef.current = false;
            event.preventDefault();
          }
        }}
      >
        <div
          data-testid={`${testId}-search-bar`}
          className="shrink-0 border-b border-line p-2"
        >
          <div className="relative flex items-center">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2 size-4 text-ink-muted"
            />
            <Input
              ref={searchInputRef}
              type="text"
              inputMode="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder={searchPlaceholder}
              // 목록을 거느리는 찾기 칸(#6871): 초점은 이 칸에 두고 가리키는 항목은 `aria-activedescendant`가 말한다.
              role="combobox"
              aria-expanded={open}
              aria-autocomplete="list"
              aria-label={searchPlaceholder}
              aria-controls={listId}
              aria-activedescendant={active >= 0 ? optionId(active) : undefined}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-testid={`${testId}-search`}
              className={cn("pl-8", query ? "pr-8" : "pr-3")}
            />
            {query ? (
              <IconButton
                label={searchClearLabel}
                variant="ghost"
                size="sm"
                tooltip={false}
                tabIndex={-1}
                data-testid={`${testId}-search-clear`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={clearQuery}
                className="absolute right-1 size-6 rounded-md text-ink-muted hover:text-ink"
              >
                <X aria-hidden="true" className="size-4" />
              </IconButton>
            ) : null}
          </div>
        </div>
        <div
          ref={setScrollNode}
          data-testid={`${testId}-scroll`}
          className="min-h-0 flex-1 overflow-y-auto p-1"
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
            {isSearching ? (
              searchOptions.length > 0 ? (
                <div
                  role="group"
                  aria-labelledby={searchHeadingId}
                  data-font-group="search"
                  data-testid={`${testId}-group-search`}
                  className="flex flex-col gap-px"
                >
                  {renderGroupHeading(
                    searchHeadingId,
                    searchResultsGroupLabel,
                    searchOptions.length
                  )}
                  {searchOptions.map((option, index) => renderOption(option, index))}
                </div>
              ) : null
            ) : (
              <>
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
                    {renderGroupHeading(
                      languageHeadingId,
                      languageGroupLabel ?? "",
                      groups.language.length
                    )}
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
                    {renderGroupHeading(
                      installedHeadingId,
                      installedGroupLabel,
                      groups.installed.length
                    )}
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
              </>
            )}
          </div>
          {/* 빈 결과 알림은 목록(listbox) 밖에 선다(#6871): listbox 안에는 option · group만 둔다. 빈 listbox는 높이 0이라 자리는 그대로다. */}
          {isSearching && searchOptions.length === 0 ? (
            <div
              role="status"
              data-testid={`${testId}-search-empty`}
              className="px-3 py-2 text-meta text-ink-muted"
            >
              {searchEmptyLabel}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
