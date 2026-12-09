import * as React from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { Tooltip } from "@/design/ui/tooltip";

// Reading this as: a closed single-choice field whose list is drawn by the app, opened from a
// dialog on web + the Tauri shell, density 7/10, motion 2/10.

// =============================================================================
// 앱이 그리는 선택 칸 (#4106). `Select`(네이티브 `<select>`)의 짝이다.
//
// ## 왜 `Select` 를 두고 이것을 새로 만드나
//
// `select.tsx` 머리말이 적어 둔 대로 네이티브 팝업은 OS가 그린다 — 클래스를 받지
// 않는다. macOS 에서는 회색 반투명 메뉴가 뜨는데, 이 앱의 메뉴·팝오버(`--surface-raised`,
// `--line`, `shadow-lg`, `POPOVER_MOTION`)와 한 제품으로 읽히지 않는다. 방해 금지·알림
// 일시 중지의 「기한」은 사람이 하루에도 몇 번 여는 자리라 그 어긋남이 눈에 띈다
// (owner 0.1.32 실기, 2026-10-20).
//
// 그렇다고 `Select` 를 없애지 않는다: 모델·노력 수준처럼 항목이 많고 타이프어헤드가
// 중요한 칸은 OS 팝업이 여전히 낫다. 이 칸은 **항목이 열 개 안쪽인 짧은 목록**용이다.
//
// ## 계약 (시안 10 H3 · #6590, 정본: docs/design-system/components.md 「고르개」 절)
//
// - 단추가 `role="combobox"`(`aria-haspopup="listbox"`)이고 목록이 `role="listbox"`,
//   항목이 `role="option"` + `aria-selected` 다. 포커스는 목록이 열리면 목록으로 가고,
//   활성 항목은 `aria-activedescendant` 로 말한다(항목이 탭 정지점이 되지 않는다).
// - 단추 오른쪽 안쪽 여백은 12(`px-3`)이고, 화살표(`ChevronDown`)는 열려도 회전 0(아래 그대로)다.
// - 키보드: 단추에서 ↓·↑·Enter·Space 가 연다. 목록에서 ↑↓ 이동(끝에서 멈춤), Home·End,
//   Enter·Space 선택, Esc 닫기(Radix 가 가장 위 층만 닫는다), Tab 은 닫고 흐름을 잇는다.
//   닫히면 포커스는 단추로 돌아온다.
// - 묶음 머리(`option.group`): 같은 이름의 연속 선택지를 `role="group"` + `aria-labelledby`로
//   묶어 머리를 세운다. 묶음 머리는 고를 수 없고 ↑↓ · Home · End · 글자 키가 건너뛴다.
// - 비활성 항목은 숨기지 않고 흐리게 보이며 고를 수 없다(「불가능한 선택지는 이유와 함께
//   보인다」 규칙). 자리표시자는 항목이 아니라 단추의 글이다.
// - 목록 폭은 바닥 240(`--spacing-select-list-min`) · 천장 360(`--spacing-select-list-max`)
//   안에서 단추 폭과 항목 길이에 맞춘다(`listbox-panel-width`). 항목의 보조 글(`hint`)은 제 줄을
//   가져 잘리지 않는다. 띄어쓰기 없는 긴 영문 ID(모델 ID 등)는 칸 안에서 줄바꿈된다.
// - 읽기 전용(`readOnly`): 값을 바꿀 수 없는 자리에서 테두리 0 · 화살표 0 · 밑줄 단추 0으로
//   현재 값만 보여 준다.
// - 글자 키(타이프어헤드): 목록에서 글자를 치면 그 글자로 시작하는 다음 활성 항목으로 간다.
//   500ms 안에 이어 치면 접두사가 늘어난다. 항목이 많은 목록의 빠른 길이다.
// - `aria-disabled` 를 넘기면(`disabled` 대신 포커스를 남기고 싶을 때) 열리지 않고 흐리게
//   보인다. 속성만 얹고 열리던 틈을 막는다.
// - `anchorRef` 는 목록이 달라붙는 상자다. 라벨이 칸 바로 위에 붙은 폼에서 목록이 위로
//   뒤집혀도 라벨을 가리지 않게, 라벨+칸을 감싼 상자를 넘긴다.
// - 모달 다이얼로그 안에서도 목록 휠 스크롤이 된다(다이얼로그의 스크롤 잠금이 포털 밖 휠을 막는다).
//
// ## 변형 (#5780 · #6590)
//
// - `field`(기본): 입력 그릇. `--line-strong` 테두리, 칸 폭 전체, 안쪽 여백 양쪽 12(`px-3`), 화살표는 오른쪽 끝.
// - `inline`: **줄 안의 값**(멤버 프로필의 「역할 ⌄」). 이미 이름이 붙은 줄의 끝에 서는 값이라 그릇 테두리가
//   없고, 단추는 글만큼만 넓고, 화살표가 글 바로 뒤에 붙는다. 어포던스는 화살표와 가리킴 채움이 진다.
//   목록은 바닥 240 · 천장 360(`listbox-panel-width`)으로 단추의 끝에 맞춘다.
//   이 변형은 이 파일의 다른 쓰는 곳에 번지지 않는다: `variant` 를 넘긴 곳만 바뀐다.
// =============================================================================

/** 글자 키(타이프어헤드)를 한 낱말로 이어 붙이는 시간(ms). 이 시간이 지나면 새 첫 글자로 본다. */
export const LISTBOX_TYPEAHEAD_RESET_MS = 500;

export type ListboxOption<V extends string = string> = {
  value: V;
  label: string;
  /** 라벨 아래 흐린 한 줄(끝 시각·날짜). 단추에는 「라벨 · 보조」 로 합쳐 읽힌다. */
  hint?: string;
  disabled?: boolean;
  /**
   * 선택지 묶음 머리 이름(시안 10 H3 · #6590). 연속한 같은 이름의 선택지를
   * 하나의 `role="group"`으로 묶어 머리를 세운다. 닫힌 단추에서는 `hint`가 없을 때
   * 「라벨 · 묶음」으로 함께 읽히고, 열린 목록에서는 묶음 머리가 한 번만 선다.
   */
  group?: string;
};

type ListboxRow<V extends string> =
  | { readonly kind: "header"; readonly id: string; readonly label: string }
  | {
      readonly kind: "option";
      readonly id: string;
      readonly option: ListboxOption<V>;
      readonly optionIndex: number;
    };

type ListboxSection<V extends string> = {
  readonly header: { readonly rowIndex: number; readonly id: string; readonly label: string } | null;
  readonly options: readonly {
    readonly rowIndex: number;
    readonly id: string;
    readonly option: ListboxOption<V>;
    readonly optionIndex: number;
  }[];
};

function buildListboxModel<V extends string>(
  options: readonly ListboxOption<V>[],
  reactId: string
): { rows: ListboxRow<V>[]; sections: ListboxSection<V>[] } {
  const rows: ListboxRow<V>[] = [];
  const sections: ListboxSection<V>[] = [];
  let current: {
    header: { readonly rowIndex: number; readonly id: string; readonly label: string } | null;
    options: {
      readonly rowIndex: number;
      readonly id: string;
      readonly option: ListboxOption<V>;
      readonly optionIndex: number;
    }[];
  } | null = null;
  let groupCount = 0;

  for (let optionIndex = 0; optionIndex < options.length; optionIndex += 1) {
    const option = options[optionIndex]!;
    const groupLabel = option.group?.trim() ? option.group : null;
    if (groupLabel !== null) {
      if (!current || current.header?.label !== groupLabel) {
        const headerId = `${reactId}-group-${groupCount}`;
        groupCount += 1;
        const headerRowIndex = rows.length;
        rows.push({ kind: "header", id: headerId, label: groupLabel });
        current = {
          header: { rowIndex: headerRowIndex, id: headerId, label: groupLabel },
          options: [],
        };
        sections.push(current);
      }
    } else if (!current || current.header !== null) {
      current = { header: null, options: [] };
      sections.push(current);
    }

    const optId = `${reactId}-opt-${optionIndex}`;
    const rowIndex = rows.length;
    rows.push({ kind: "option", id: optId, option, optionIndex });
    current.options.push({ rowIndex, id: optId, option, optionIndex });
  }

  return { rows, sections };
}

// 모달 다이얼로그(Radix Dialog)는 react-remove-scroll 로 문서의 휠·터치 스크롤을 잠근다.
// 목록은 포털로 문서 맨 아래에 붙으니 다이얼로그 밖으로 보여 휠이 막힌다. 이벤트가 문서까지
// 올라가지 않게 목록에서 끊으면 목록 자신의 overflow 스크롤이 동작한다.
function stopWheelEscape(event: React.SyntheticEvent) {
  event.stopPropagation();
}

function optionDisplay(option: ListboxOption): string {
  if (option.hint) return `${option.label} · ${option.hint}`;
  if (option.group) return `${option.label} · ${option.group}`;
  return option.label;
}

export function ListboxSelect<V extends string = string>({
  id,
  value,
  options,
  onValueChange,
  placeholder,
  disabled = false,
  readOnly = false,
  className,
  "data-testid": testId,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  side = "bottom",
  anchorRef,
  variant = "field",
  ...rest
}: Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "value" | "onChange" | "children" | "role" | "type"
> & {
  id?: string;
  /** 고른 값. 목록에 없는 값(빈 문자열 포함)이면 자리표시자가 보인다. */
  value: V | "";
  options: ListboxOption<V>[];
  onValueChange: (value: V) => void;
  placeholder: string;
  disabled?: boolean;
  /** 읽기 전용 상태 (시안 10 H3 · #6590). 테두리 0 · 화살표 0 · 밑줄 단추 0으로 값만 보여 준다. */
  readOnly?: boolean;
  className?: string;
  "data-testid"?: string;
  "aria-label"?: string;
  /** 칸의 이름이 되는 글의 id(`<label>`). 목록(listbox)도 같은 이름을 갖는다. */
  "aria-labelledby"?: string;
  /** 목록이 칸의 어느 쪽에 뜨는지. 칸 아래에 눌러야 할 단추가 있는 폼은 위로 둔다. 자리가 모자라면 Radix 가 뒤집는다. */
  side?: "top" | "bottom";
  /** 목록이 달라붙는 상자. 없으면 단추. 라벨이 단추 바로 위에 있으면 라벨+단추 상자를 넘긴다. */
  anchorRef?: React.RefObject<HTMLElement | null>;
  /** `field` 입력 그릇(기본) · `inline` 줄 안의 값(테두리 없음, 글 바로 뒤 화살표). 머리말 「변형」. */
  variant?: "field" | "inline";
}) {
  const inline = variant === "inline";
  const reactId = React.useId();
  const listId = `${reactId}-list`;
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const listRef = React.useRef<HTMLDivElement>(null);
  const typeahead = React.useRef({ text: "", at: 0 });
  // `aria-disabled` 는 DOM 에 얹히지만 Radix 트리거는 그걸 모른다 — 열기를 우리가 막는다.
  const softDisabled = rest["aria-disabled"] === true || rest["aria-disabled"] === "true";
  const locked = disabled || softDisabled || readOnly;

  const { rows, sections } = React.useMemo(
    () => buildListboxModel(options, reactId),
    [options, reactId]
  );

  const selectedRowIndex = rows.findIndex(
    (row) => row.kind === "option" && row.option.value === value
  );
  const selectedRow = selectedRowIndex >= 0 ? rows[selectedRowIndex] : null;
  const selected = selectedRow?.kind === "option" ? selectedRow.option : null;

  const isSelectableRow = (rowIndex: number): boolean => {
    const row = rows[rowIndex];
    if (!row) return false;
    // 묶음 머리는 고를 수 없고 키보드(↑↓ · Home · End · 글자 키)가 건너뛴다 (시안 10 H3 · #6590).
    if (row.kind === "header") return false;
    return !row.option.disabled;
  };

  const rowLabel = (row: ListboxRow<V>): string =>
    row.kind === "header" ? row.label : row.option.label;

  const step = (from: number, dir: 1 | -1) => {
    for (let i = from + dir; i >= 0 && i < rows.length; i += dir) {
      if (isSelectableRow(i)) return i;
    }
    return from;
  };
  const edge = (dir: 1 | -1) => step(dir === 1 ? -1 : rows.length, dir);

  const choose = (rowIndex: number) => {
    if (!isSelectableRow(rowIndex)) return;
    const row = rows[rowIndex];
    if (!row || row.kind !== "option") return;
    onValueChange(row.option.value);
    setOpen(false);
  };

  // 열릴 때 활성 항목: 고른 항목, 없으면 첫 활성 항목.
  const openList = () => {
    if (locked) return;
    setActive(
      selectedRowIndex >= 0 && isSelectableRow(selectedRowIndex) ? selectedRowIndex : edge(1)
    );
    setOpen(true);
  };

  // 열린 채 잠기면(저장 중·오프라인·읽기 전용) 목록도 접는다. 잠긴 칸의 목록이 계속 눌리면 안 된다.
  React.useEffect(() => {
    if (disabled || readOnly) setOpen(false);
  }, [disabled, readOnly]);

  React.useEffect(() => {
    if (!open || active < 0) return;
    const activeRow = rows[active];
    if (activeRow) {
      document.getElementById(activeRow.id)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [open, active, rows]);

  if (readOnly) {
    const text = selected ? optionDisplay(selected) : placeholder;
    const tipLabel = rest.title ?? text;
    return (
      <Tooltip
        label={tipLabel}
        className={inline ? "inline-flex max-w-full min-w-0" : "flex w-full min-w-0"}
      >
        <span
          id={id}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={rest["aria-describedby"]}
          data-testid={testId}
          data-value={value}
          data-variant={variant}
          data-readonly="true"
          className={cn(
            inline
              ? "inline-flex h-control min-w-0 max-w-full items-center px-2 text-left text-label font-semibold"
              : "flex h-field w-full min-w-0 items-center text-left text-label",
            selected ? "text-ink" : "text-ink-muted",
            className
          )}
        >
          <span className="min-w-0 truncate">{text}</span>
        </span>
      </Tooltip>
    );
  }

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((a) => step(a, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive((a) => step(a, -1));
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
      case " ":
        event.preventDefault();
        choose(active);
        break;
      case "Tab":
        // 목록은 탭 순서 밖이다. 닫고 포커스가 단추로 돌아온 뒤 흐름이 이어진다.
        setOpen(false);
        break;
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          const now = Date.now();
          const prev = typeahead.current;
          const text =
            (now - prev.at < LISTBOX_TYPEAHEAD_RESET_MS ? prev.text : "") + event.key.toLowerCase();
          typeahead.current = { text, at: now };
          // 같은 글자만 반복해 치면 다음 항목으로 순환한다(네이티브 select 와 같다).
          const repeated = text.length > 1 && [...text].every((c) => c === text[0]);
          const needle = repeated ? text[0] : text;
          // 한 글자·같은 글자 반복은 현재 항목 다음부터, 접두사가 늘 때는 현재 항목부터 찾는다.
          const start = repeated || text.length === 1 ? active + 1 : Math.max(active, 0);
          const order = [...rows.keys()];
          const rotated = [...order.slice(start), ...order.slice(0, start)];
          const hit = rotated.find(
            (i) => isSelectableRow(i) && rowLabel(rows[i]!).toLowerCase().startsWith(needle)
          );
          if (hit !== undefined) setActive(hit);
        }
        break;
    }
  };

  const renderOption = (entry: ListboxSection<V>["options"][number]) => {
    const isSelected = entry.rowIndex === selectedRowIndex;
    const { option } = entry;
    return (
      <div
        key={option.value}
        id={entry.id}
        role="option"
        aria-selected={isSelected}
        aria-disabled={option.disabled || undefined}
        data-value={option.value}
        data-active={entry.rowIndex === active ? "" : undefined}
        onPointerMove={() => {
          if (isSelectableRow(entry.rowIndex) && active !== entry.rowIndex) {
            setActive(entry.rowIndex);
          }
        }}
        onClick={() => choose(entry.rowIndex)}
        className={cn(
          "tap-target flex min-h-control cursor-default select-none items-center gap-2 rounded-md px-2 py-1 text-label text-ink press-instant-fill active:bg-surface-pressed",
          entry.rowIndex === active && "bg-surface-hover",
          option.disabled && "pointer-events-none opacity-50"
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="break-keep [overflow-wrap:anywhere]">{option.label}</span>
          {option.hint ? (
            <span className="break-keep text-meta text-ink-muted [overflow-wrap:anywhere]">
              {option.hint}
            </span>
          ) : null}
        </span>
        {isSelected ? (
          <Check aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
        ) : null}
      </div>
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) openList();
        else setOpen(false);
      }}
    >
      {anchorRef ? <PopoverAnchor virtualRef={anchorRef} /> : null}
      <PopoverTrigger asChild>
        <button
          {...rest}
          type="button"
          id={id}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          disabled={disabled}
          data-testid={testId}
          data-value={value}
          onKeyDown={(event) => {
            if (locked) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              openList();
            }
          }}
          className={cn(
            inline
              ? "tap-target inline-flex h-control min-w-0 max-w-full items-center gap-1 rounded-md bg-transparent px-2 text-left text-label font-semibold hover:bg-surface-hover press-instant-fill active:bg-surface-pressed focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              : "tap-target flex h-field w-full min-w-0 items-center gap-2 rounded-lg border border-line-strong bg-transparent px-3 text-left text-label press-instant-fill active:bg-surface-pressed focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
            className
          )}
          data-variant={variant}
        >
          <span
            className={cn(
              "min-w-0 truncate",
              !inline && "flex-1",
              selected ? "text-ink" : "text-ink-muted"
            )}
          >
            {selected ? optionDisplay(selected) : placeholder}
          </span>
          <ChevronDown
            aria-hidden="true"
            data-listbox-chevron=""
            className="size-4 shrink-0 text-ink-muted"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={inline ? "end" : "start"}
        sideOffset={4}
        className="max-h-[var(--radix-popover-content-available-height)] w-max listbox-panel-width overflow-y-auto rounded-lg p-1"
        onWheel={stopWheelEscape}
        onTouchMove={stopWheelEscape}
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
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-activedescendant={active >= 0 ? rows[active]?.id : undefined}
          onKeyDown={onListKeyDown}
          className="flex flex-col gap-px rounded-md outline-none focus-visible:focus-ring"
        >
          {sections.map((section, sectionIndex) =>
            section.header ? (
              <React.Fragment key={section.header.id}>
                {sectionIndex > 0 ? (
                  <div role="separator" aria-hidden="true" className="my-1 h-px bg-line" />
                ) : null}
                <div
                  role="group"
                  aria-labelledby={section.header.id}
                  className="flex flex-col gap-px"
                >
                  <div
                    id={section.header.id}
                    role="presentation"
                    data-listbox-group-header=""
                    data-active={active === section.header.rowIndex ? "" : undefined}
                    className="select-none px-2 py-1 text-meta font-medium text-ink-muted"
                  >
                    {section.header.label}
                  </div>
                  {section.options.map(renderOption)}
                </div>
              </React.Fragment>
            ) : (
              <React.Fragment key={`ungrouped-${sectionIndex}`}>
                {sectionIndex > 0 ? (
                  <div role="separator" aria-hidden="true" className="my-1 h-px bg-line" />
                ) : null}
                {section.options.map(renderOption)}
              </React.Fragment>
            )
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
