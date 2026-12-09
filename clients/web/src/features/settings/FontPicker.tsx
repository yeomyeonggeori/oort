import * as React from "react";
import { Check } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { ListboxTrigger } from "@/design/ui/listbox-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { normalizeFontKey, type FontKind, type FontPickerGroups } from "@/design/userFont";

// Reading this as: settings font picker (appearance > font rows) for internal team users
// on web+Tauri, density 7/10, motion 2/10.

// =============================================================================
// 글꼴 고르개 (#6603, 시안 8 C9 ④).
//
// `ListboxSelect`는 평평한 옵션 배열 전용이라, 두 묶음(첫 묶음: 한글 글꼴, 둘째 묶음:
// 이 기기에 설치된 글꼴)과 맨 위 시스템 서체 기본 항목을 그리려고 Radix `Popover` 위에
// 같은 접근성·키보드 계약(`combobox` + `listbox` + `group` + `option`)으로 만들었다.
//
// - 첫 묶음(`role="group"`, `data-font-group="korean"`): 한글 글꼴. 설치된 항목이 위에 서고,
//   미설치 추천 항목은 `aria-disabled="true"`와 보조 문구로 고를 수 없게 보인다.
// - 둘째 묶음(`role="group"`, `data-font-group="installed"`): 이 기기에 설치된 나머지 글꼴.
// - 키보드: 단추에서 ↓·↑·Enter·Space로 열고, 목록에서 ↑·↓·Home·End·글자 키(타이프어헤드)로
//   활성 항목 사이를 옮기며 Enter·Space로 고르고 Esc·Tab으로 닫는다. 닫히면 초점이 단추로 돌아온다.
// - 인라인 style 0: 항목은 앱 기본 UI 서체로 그리고 실제 글꼴 모양은 아래 미리보기 줄이 맡는다.
// =============================================================================

const TYPEAHEAD_WINDOW = 500;

interface FlatOption {
  value: string;
  label: string;
  disabled: boolean;
  hint?: string;
}

export interface FontPickerProps {
  kind: FontKind;
  /** 저장된 글꼴 이름. undefined이면 시스템 서체(기본). */
  value: string | undefined;
  groups: FontPickerGroups;
  onSelect: (family: string) => void;
  defaultLabel: string;
  koreanGroupLabel: string;
  installedGroupLabel: string;
  notInstalledLabel: string;
  listAriaLabel: string;
  installedEmptyLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  testId: string;
}

export function FontPicker({
  kind,
  value,
  groups,
  onSelect,
  defaultLabel,
  koreanGroupLabel,
  installedGroupLabel,
  notInstalledLabel,
  listAriaLabel,
  installedEmptyLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  testId,
}: FontPickerProps) {
  const reactId = React.useId();
  const listId = `${reactId}-list`;
  const koreanHeadingId = `${reactId}-korean`;
  const installedHeadingId = `${reactId}-installed`;
  const optionId = (index: number) => `${reactId}-opt-${index}`;

  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const typeahead = React.useRef({ text: "", at: 0 });

  const flatOptions = React.useMemo<FlatOption[]>(() => {
    const items: FlatOption[] = [{ value: "", label: defaultLabel, disabled: false }];
    for (const option of groups.korean) {
      items.push({
        value: option.name,
        label: option.name,
        disabled: !option.installed,
        hint: option.installed ? undefined : notInstalledLabel,
      });
    }
    for (const option of groups.installed) {
      items.push({
        value: option.name,
        label: option.name,
        disabled: !option.installed,
      });
    }
    return items;
  }, [defaultLabel, groups.korean, groups.installed, notInstalledLabel]);

  const koreanStart = 1;
  const installedStart = koreanStart + groups.korean.length;

  const selectedKey = value !== undefined ? normalizeFontKey(value) : "";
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
    setOpen(false);
    triggerRef.current?.focus();
  };

  const choose = (index: number) => {
    if (!isEnabled(index)) return;
    onSelect(flatOptions[index].value);
    closeAndFocusTrigger();
  };

  const openList = () => {
    typeahead.current = { text: "", at: 0 };
    const initial = selectedIndex >= 0 && isEnabled(selectedIndex) ? selectedIndex : edge(1);
    setActive(initial);
    setOpen(true);
  };

  React.useEffect(() => {
    if (!open) return;
    listRef.current?.focus();
  }, [open]);

  React.useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active]);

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
      case "Tab":
        setOpen(false);
        break;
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
          "tap-target flex min-h-control cursor-default select-none items-center gap-2 rounded-md px-2 py-1 text-label text-ink press-instant-fill active:bg-surface-pressed",
          index === active && "bg-surface-hover",
          option.disabled && "pointer-events-none opacity-50"
        )}
      >
        <span className="min-w-0 flex-1 break-keep [overflow-wrap:anywhere]">{option.label}</span>
        {option.hint ? (
          <span className="shrink-0 text-meta text-ink-muted">{option.hint}</span>
        ) : null}
        {isSelected ? <Check aria-hidden="true" className="size-4 shrink-0 text-ink-muted" /> : null}
      </div>
    );
  };

  const displayLabel = value ?? defaultLabel;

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
        side="bottom"
        align="start"
        sideOffset={4}
        className="max-h-pane-md-fit w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-lg p-1"
        onWheel={(event) => event.stopPropagation()}
        onTouchMove={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          listRef.current?.focus();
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
          <div className="border-b border-line pb-1">
            {renderOption(flatOptions[0], 0)}
          </div>
          <div
            role="group"
            aria-labelledby={koreanHeadingId}
            data-font-group="korean"
            data-testid={`${testId}-group-korean`}
            className="flex flex-col gap-px pt-1"
          >
            <div
              id={koreanHeadingId}
              role="presentation"
              className="px-2 py-1 text-timestamp font-semibold text-ink-muted"
            >
              {koreanGroupLabel}
            </div>
            {groups.korean.map((option, offset) =>
              renderOption(flatOptions[koreanStart + offset], koreanStart + offset, option.installed)
            )}
          </div>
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
              className="px-2 py-1 text-timestamp font-semibold text-ink-muted"
            >
              {installedGroupLabel}
            </div>
            {groups.installed.length > 0 ? (
              groups.installed.map((option, offset) =>
                renderOption(
                  flatOptions[installedStart + offset],
                  installedStart + offset,
                  option.installed
                )
              )
            ) : installedEmptyLabel ? (
              <p
                className="break-keep px-2 py-1 text-meta text-ink-muted"
                data-testid={`${testId}-installed-empty`}
              >
                {installedEmptyLabel}
              </p>
            ) : null}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
