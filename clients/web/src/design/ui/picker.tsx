import * as React from "react";
import { Check, CircleDashed, Lock, Plus, Search } from "lucide-react";
import { isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";
import { matchesPickerQuery } from "@momo/core/lib/pickerSearch";
import { cn } from "@/design/lib/cn";
import { Input } from "@/design/ui/input";
import { moveFocusAdjacentTo, useRevealActiveOption } from "@/design/ui/listbox-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: a filterable value picker anchored to a row cell or a property, for internal team users on web + Tauri,
// density 8/10, motion 2/10.

// =============================================================================
// 고르는 창 (#8146, 규격: docs/design-system/work-parts.md 「고르는 창」). 담당 · 에이전트 · 단계 · 우선순위 · 중간 목표 · 먼저 할 업무 ·
// 거르기가 모두 이 창 하나를 쓴다. `ListboxSelect`는 짧은 목록을 그냥 고르는 칸이고, 이 창은 **치면 걸러지는** 짝이다.
//
// - 초점은 늘 찾기 칸에 있고 가리키는 줄은 `aria-activedescendant`가 말한다. ↑ ↓ Home End로 옮기고 Enter로 고른다.
//   Esc와 Tab은 닫는다. 찾기 칸이 비어 있으면 숫자 글쇠가 `digit`이 같은 줄을 바로 고른다.
// - 첫소리와 덜 친 글자로 걸러진다(코어 `matchesPickerQuery`).
// - 한글을 짓는 동안의 Enter는 글자를 확정할 뿐 고르지 않는다. 크로미엄은 조합 중 표시가 붙은 Enter를, WebKit(맥 앱)은 조합이 끝난 뒤
//   평범한 Enter를 보내므로 둘 다 막는다. 조합 중의 Esc는 공용 `Input`이 막아 창이 닫히지 않는다.
// - 못 고르는 줄(`locked`)도 숨기지 않고 화살표가 닿으며 까닭이 줄의 글로 읽힌다. 흐리게 하지 않고 글자색만 한 단 낮춰 4.5를 지킨다.
//   그 자리에서 풀 수 있으면 `unlock`에 말을 넣는다: 그때는 고를 수 있고, 푸는 일은 `onPick`을 받은 화면이 한다.
// - 창이 열린 동안 목록이 바뀌어도(에이전트가 바빠짐) 가리키는 줄은 자리가 아니라 `id`를 따라간다.
// - 줄이 많은 목록에서는 줄마다 두지 말고 하나만 두거나 `PickerList`를 직접 쓴다.
// =============================================================================

export interface PickerItem {
  id: string;
  label: string;
  /** 앞의 얼굴이나 표시. 뜻은 `label`이 말하므로 꾸밈이다. */
  lead?: React.ReactNode;
  /** 이름 옆 흐린 말(지금 하는 일 · 날짜). */
  note?: string;
  /** 연속한 같은 이름끼리 한 묶음이 된다. */
  group?: string;
  /** 못 고르는 까닭. */
  locked?: string;
  /** 까닭을 풀면서 고르는 말(「넣고 맡기기」). 있으면 고를 수 있다. */
  unlock?: string;
  /** 바로 고르는 숫자 글쇠 1 ~ 9. */
  digit?: number;
}

export interface PickerListProps {
  /** 창과 찾기 칸의 이름. 찾기 칸이 비었을 때도 이 말이 선다. */
  label: string;
  items: readonly PickerItem[];
  value: readonly string[];
  onPick: (id: string) => void;
  /** 여럿 고르기. 고를 때마다 켜고 꺼지며 창이 닫히지 않는다. */
  multiple?: boolean;
  /** 맨 아래에 선 하나를 두고 서는 「비워 두기」. */
  clear?: { label: string; onClear: () => void };
  /** 친 이름으로 새로 만들기. */
  onCreate?: (name: string) => void;
}

const CLEAR = "\u0000clear";
const CREATE = "\u0000create";

/** 창의 내용. 창 없이 다른 판 안에 바로 둘 때도 쓴다. */
export function PickerList({ label, items, value, onPick, multiple = false, clear, onCreate }: PickerListProps) {
  const formatMessage = useFormatMessage();
  const baseId = React.useId();
  const listId = `${baseId}-list`;
  const optionId = (index: number) => `${baseId}-${index}`;
  const [query, setQuery] = React.useState("");
  const [activeId, setActiveId] = React.useState<string | null>(() => value.find((id) => items.some((item) => item.id === id)) ?? null);
  const [said, setSaid] = React.useState("");
  const listRef = React.useRef<HTMLDivElement>(null);
  const composedAt = React.useRef<number | null>(null);
  const typed = query.trim();

  const rows: PickerItem[] = items.filter((item) => matchesPickerQuery(query, item.label));
  if (clear && typed === "") rows.push({ id: CLEAR, label: clear.label, lead: <CircleDashed /> });
  if (onCreate && typed !== "" && !items.some((item) => item.label.toLowerCase() === typed.toLowerCase())) {
    rows.push({ id: CREATE, label: formatMessage("common.picker.create", { name: typed }), lead: <Plus /> });
  }
  const active = rows.length === 0 ? -1 : Math.max(0, rows.findIndex((row) => row.id === activeId));
  useRevealActiveOption(true, active, (index) => document.getElementById(optionId(index)), listRef);

  const choose = (row: PickerItem | undefined) => {
    if (!row) return;
    if (row.id === CLEAR) clear?.onClear();
    else if (row.id === CREATE) onCreate?.(typed);
    else if (row.locked && !row.unlock) setSaid(`${row.label}, ${row.locked}`);
    else onPick(row.id);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const committing = isComposingEvent(event.nativeEvent)
      || (event.key === "Enter" && isWithinJustComposedWindow(composedAt.current, Date.now()));
    composedAt.current = null;
    if (committing) return;
    const go = (index: number) => {
      event.preventDefault();
      const row = rows[Math.min(rows.length - 1, Math.max(0, index))];
      if (row) setActiveId(row.id);
    };
    if (event.key === "ArrowDown") go(active + 1);
    else if (event.key === "ArrowUp") go(active - 1);
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(rows.length - 1);
    else if (event.key === "Enter") {
      event.preventDefault();
      choose(rows[active]);
    } else if (query === "" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      // 글자가 아니라 자리로 읽는다: 숫자 줄이 그냥 눌러서는 숫자를 내지 않는 자판(프랑스어)에서도 같은 글쇠다.
      const digit = (event.shiftKey ? null : /^Digit([1-9])$/.exec(event.code)?.[1]) ?? /^[1-9]$/.exec(event.key)?.[0];
      const hit = digit ? rows.find((row) => row.digit === Number(digit)) : undefined;
      if (hit) {
        event.preventDefault();
        choose(hit);
      }
    }
  };

  const option = (row: PickerItem, index: number) => {
    const selected = row.id === CLEAR ? value.length === 0 : value.includes(row.id);
    return (
      <div
        key={row.id}
        id={optionId(index)}
        role="option"
        aria-selected={selected}
        aria-disabled={(row.locked !== undefined && !row.unlock) || undefined}
        data-value={row.id}
        data-active={index === active ? "" : undefined}
        data-locked={row.locked ? "" : undefined}
        // 누르는 동안에도 초점은 찾기 칸에 남는다.
        onMouseDown={(event) => event.preventDefault()}
        onPointerMove={() => {
          if (row.id !== activeId) setActiveId(row.id);
        }}
        onClick={() => choose(row)}
        className="picker-row press-instant-fill active:bg-surface-pressed"
      >
        {row.lead ? <span aria-hidden="true" className="picker-lead">{row.lead}</span> : null}
        <span className="picker-text">
          <span className="picker-label">{row.label}</span>
          {row.locked ? (
            <span className="picker-why">
              {row.unlock ? null : <Lock aria-hidden="true" className="size-3 shrink-0" />}
              <span>{row.locked}</span>
              {row.unlock ? <b className="weight-650 shrink-0 text-ink">{row.unlock}</b> : null}
            </span>
          ) : row.note ? <span className="picker-note">{row.note}</span> : null}
        </span>
        {row.digit !== undefined ? <kbd aria-hidden="true" className="picker-key">{row.digit}</kbd> : null}
        <Check aria-hidden="true" className={cn("picker-check", !selected && "invisible")} />
      </div>
    );
  };

  // 연속한 같은 묶음끼리 모은다. `index`는 화살표가 다니는 차례 그대로다.
  const sections: { group: string | undefined; tail: boolean; rows: { row: PickerItem; index: number }[] }[] = [];
  rows.forEach((row, index) => {
    const tail = row.id === CLEAR;
    const last = sections[sections.length - 1];
    if (last && last.group === row.group && last.tail === tail) last.rows.push({ row, index });
    else sections.push({ group: row.group, tail, rows: [{ row, index }] });
  });

  return (
    <div className="flex min-h-0 flex-col">
      <div className="picker-find">
        <Search aria-hidden="true" className="size-4 shrink-0 text-icon" />
        <Input
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-label={label}
          aria-controls={listId}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          placeholder={label}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveId(null);
            setSaid("");
            if (listRef.current) listRef.current.scrollTop = 0;
          }}
          onCompositionStart={() => { composedAt.current = null; }}
          onCompositionEnd={() => { composedAt.current = Date.now(); }}
          onKeyUp={() => { composedAt.current = null; }}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 rounded-none border-0 px-0 py-0"
        />
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label={label} aria-multiselectable={multiple || undefined} className="picker-list">
        {sections.map((section) => {
          const first = section.rows[0]!.index;
          const body = section.rows.map(({ row, index }) => option(row, index));
          return section.group ? (
            <div key={`g${first}`} role="group" aria-labelledby={`${baseId}-g${first}`} className="picker-section">
              <div id={`${baseId}-g${first}`} role="presentation" className="picker-group-name">{section.group}</div>
              {body}
            </div>
          ) : (
            <div key={`s${first}`} role="presentation" className="picker-section" data-tail={(section.tail && first > 0) || undefined}>{body}</div>
          );
        })}
      </div>
      {rows.length === 0 ? <p role="status" className="px-4 pb-4 pt-2 text-label text-ink-muted">{formatMessage("common.picker.empty")}</p> : null}
      <span role="status" className="sr-only">{said}</span>
    </div>
  );
}

export interface PickerProps extends PickerListProps {
  /** 창을 여는 단추 하나(칸 · 속성 값 · 거르기). */
  trigger: React.ReactElement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** `md` 340 · `sm` 232. 옆말이 없는 짧은 목록이 `sm`이다. */
  width?: "sm" | "md";
  align?: "start" | "center" | "end";
  /** 목록 아래에 늘 서는 칸(고른 값에 붙는 스위치). Tab이 찾기 칸에서 여기로 온 뒤에 창을 닫는다. */
  foot?: React.ReactNode;
}

export function Picker({ trigger, open, onOpenChange, width = "md", align = "start", foot, ...list }: PickerProps) {
  const [own, setOwn] = React.useState(false);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const movedFocus = React.useRef(false);
  const isOpen = open ?? own;
  const setOpen = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  const { onPick, clear, onCreate, multiple, value } = list;
  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <PopoverTrigger ref={triggerRef} asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        align={align}
        sideOffset={6}
        aria-label={list.label}
        data-picker-width={width}
        className="picker-panel overflow-hidden rounded-lg p-0"
        // 다이얼로그 안에서 열려도 목록이 굴러간다(다이얼로그의 스크롤 잠금이 포털의 휠을 막는다).
        onWheel={(event) => event.stopPropagation()}
        onTouchMove={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          // 손가락 기기에서는 자판이 목록을 덮지 않게 찾기 칸을 누를 때까지 올리지 않는다.
          if (typeof matchMedia !== "function" || !matchMedia("(hover: none)").matches) return;
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          const stops = foot ? [...(contentRef.current?.querySelectorAll<HTMLElement>("input, button:not([disabled])") ?? [])] : [];
          const at = stops.indexOf(document.activeElement as HTMLElement);
          const inside = at < 0 ? undefined : stops[at + (event.shiftKey ? -1 : 1)];
          if (inside) {
            // Radix의 초점 울타리가 같은 키를 이어 받아 처음으로 되돌리므로, 그 뒤에 옮긴다.
            event.preventDefault();
            queueMicrotask(() => inside.focus());
            return;
          }
          // 포털은 문서 끝에 붙어 탭 차례가 끊긴다. 닫고, 여는 단추의 앞뒤로 직접 옮긴다.
          event.preventDefault();
          setOpen(false);
          // 옮길 칸이 없으면(차례의 끝, 탭이 닿지 않는 줄 안의 칸) 여느 닫힘처럼 여는 단추로 돌아간다.
          movedFocus.current = moveFocusAdjacentTo(triggerRef.current, event.shiftKey ? -1 : 1, contentRef.current);
        }}
        onCloseAutoFocus={(event) => {
          if (movedFocus.current) event.preventDefault();
          movedFocus.current = false;
        }}
      >
        <PickerList
          {...list}
          onPick={(id) => {
            // 하나만 고르는 창에서 이미 고른 줄은 닫기만 한다(같은 값을 다시 쓰지 않는다).
            if (multiple || !value.includes(id)) onPick(id);
            if (!multiple) setOpen(false);
          }}
          clear={clear && { label: clear.label, onClear: () => { if (value.length > 0) clear.onClear(); setOpen(false); } }}
          onCreate={onCreate && ((name) => { onCreate(name); setOpen(false); })}
        />
        {foot}
      </PopoverContent>
    </Popover>
  );
}
