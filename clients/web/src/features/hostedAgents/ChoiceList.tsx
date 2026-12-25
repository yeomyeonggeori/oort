import type { KeyboardEvent } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { StatusChip } from "@/design/ui/status-chip";

// =============================================================================
// 결과 문장을 상시 노출하는 선택 목록 — 라디오와 체크박스 한 벌.
//
// 형태는 `features/settings/SettingsFields.tsx` 의 `ChoiceRadios` 관용구 그대로다
// (테두리 하나 + 헤어라인 행, 줄마다 label + detail, fieldset/legend). 그것을
// import 하지 않고 여기 한 벌 두는 이유는 하나뿐이다: 이 표면이 필요로 하는 두
// 가지를 그 컴포넌트가 갖고 있지 않다.
//
//   1. **줄 단위 잠금과 사유.** `ChoiceRadios` 의 `disabled` 는 fieldset 통째이고
//      사유 채널은 그룹 `hint` 하나뿐이다. 이 화면은 "1:1 대화는 승인 대상이
//      아닙니다" 를 그 줄 옆에 적어야 한다(ADR-0162 승인은 사람의 결정이고,
//      고를 수 없는 이유가 다른 줄에 있으면 그것은 답이 아니다). 같은 요구를
//      `SelectField` 의 `SelectChoice.disabled` 와 `RoutingFields` 의
//      `*DisabledReason` 이 이미 각자 풀고 있고, 이것은 그 둘을 목록 형태로
//      합친 것이다.
//   2. **다중 선택.** 채널과 권한은 여러 개를 고르는 결정이라 라디오가 아니다.
//
// 두 형태를 한 컴포넌트에 둔 이유: 이 화면에 라디오 목록(인증 방식)과 체크박스
// 목록(채널·권한)이 함께 서고, 둘의 유일한 차이가 `type` 과 "몇 개를 들 수
// 있는가"이다. 형태가 갈리면 같은 화면의 두 목록이 서로 다른 여백과 서로 다른
// 잠금 표시를 갖게 된다.
//
// 잠긴 줄을 흐리게 만들지 않는 이유는 이 레포가 이미 정한 것이다(에이전트 허브의
// 오프라인 지시문 상자, design-review 2R High): 못 고르는 표시는 바탕이 지고,
// 글자는 읽을 수 있어야 한다. 사유가 안 읽히면 사유가 아니다.
//
// 그룹 잠금의 기본은 native `fieldset disabled` 다. 위저드·동의·정리 목록이
// 그 동작을 그대로 쓴다. 퍼널만 `lockMode="aria"` 로 옵트인한다: native
// disabled 는 라디오를 탭 순서에서 지우고 초점을 `<body>` 로 떨어뜨리므로
// (SH-6a-w R4 M-1), 그 자리는 `aria-disabled` + 보이는 잠금(컨트롤만
// `opacity-50`·`cursor-default`, 이름은 `text-ink-muted`, hover 채움 없음,
// 사유 글자는 그대로) + 클릭/Enter 가드다.
// =============================================================================

export interface ChoiceListItem {
  id: string;
  label: string;
  /** 이 줄을 고르면 무슨 일이 생기는가, 또는 왜 고를 수 없는가. 상시 노출된다. */
  detail: string;
  /** 고를 수 없다. 숨기지 않고 세운다. */
  disabled?: boolean;
  /**
   * 켜져 있고 끌 수 없다. 잠긴 채로 체크된 줄이며, `detail` 이 왜인지 말한다.
   * 서버가 반드시 요구하는 권한이 이 자리다.
   */
  locked?: boolean;
  /** 이름 옆 칩 한 마디(「먼저 권해요」 등). 없으면 줄은 예전 그대로다. */
  tag?: string;
  /** `look="card"`의 머리 아이콘 칸. */
  icon?: LucideIcon;
}

export function ChoiceList({
  name,
  legend,
  hint,
  describedBy,
  multiple,
  items,
  selected,
  onChange,
  onActivate,
  disabled,
  lockMode = "native",
  look = "list",
  testId,
}: {
  name: string;
  /** 그룹의 이름. 스크린리더가 두 목록을 두 그룹으로 읽게 한다. */
  legend: string;
  /** 그룹 전체에 걸리는 한 문장. 저장 상태나 잠금 사유. */
  hint?: string;
  /**
   * 이미 화면에 있는 사유(배너 `messageId`)를 가리킨다. `hint` 문장을 한 번 더
   * 그리지 않는다.
   */
  describedBy?: string;
  multiple: boolean;
  items: readonly ChoiceListItem[];
  selected: readonly string[];
  /** 다음 선택 전체. 컴포넌트가 토글 규칙을 들고 호출부는 결과만 받는다. */
  onChange: (next: string[]) => void;
  /**
   * 있으면 화살표·클릭은 선택만 옮기고, 커밋은 Enter/Space 다. 호출부의
   * 「계속」도 같은 `onActivate` 를 부른다. 없으면 `onChange` 가 곧 커밋이다
   * (위저드 라디오).
   */
  onActivate?: (id: string) => void;
  /** 그룹 전체가 지금 조작 대상이 아니다(오프라인 등). */
  disabled?: boolean;
  /**
   * `native`(기본) = `<fieldset disabled>`. 다른 소비자는 이 기본값을 그대로 둔다.
   * `aria` = native disabled 없이 `aria-disabled` + 보이는 잠금. 퍼널만 쓴다.
   */
  lockMode?: "native" | "aria";
  /**
   * `list`(기본) = 테두리 하나 + 헤어라인 줄(다른 소비자 그대로).
   * `card` = 따로 선 카드(머리 아이콘 칸 · 오른쪽 라디오 · 고른 카드에 잉크 테두리, 주소 연결 X-1 시안).
   */
  look?: "list" | "card";
  testId?: string;
}) {
  const card = look === "card";
  const hintId = hint ? `${name}-hint` : undefined;
  const groupDescribedBy = [describedBy, hintId].filter(Boolean).join(" ") || undefined;
  const activateOnly = onActivate !== undefined;
  const selectable = items.filter((item) => !item.disabled && !item.locked);
  const ariaLock = lockMode === "aria" && Boolean(disabled);

  function toggle(item: ChoiceListItem) {
    if (disabled) return;
    if (item.disabled || item.locked) return;
    if (!multiple) {
      onChange([item.id]);
      return;
    }
    const has = selected.includes(item.id);
    onChange(
      has ? selected.filter((id) => id !== item.id) : [...selected, item.id]
    );
  }

  function activate(item: ChoiceListItem) {
    if (disabled) return;
    if (item.disabled || item.locked) return;
    onActivate?.(item.id);
  }

  function focusItem(item: ChoiceListItem) {
    const node = document.getElementById(`${name}-${item.id}`);
    if (node instanceof HTMLElement) node.focus();
  }

  function moveRoving(current: ChoiceListItem, direction: 1 | -1) {
    const index = selectable.findIndex((row) => row.id === current.id);
    const from = index < 0 ? (direction === 1 ? -1 : selectable.length) : index;
    const next = selectable[from + direction];
    if (!next) return;
    toggle(next);
    focusItem(next);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>, item: ChoiceListItem) {
    if (!activateOnly) return;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      moveRoving(item, 1);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      moveRoving(item, -1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate(item);
    }
  }

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-1"
      disabled={lockMode === "native" ? disabled : undefined}
      aria-disabled={ariaLock || undefined}
      aria-describedby={groupDescribedBy}
      data-testid={testId}
    >
      <legend className={card ? "sr-only" : "pb-1 text-meta text-ink-muted"}>{legend}</legend>
      <div className={card ? "flex flex-col gap-2" : "flex flex-col overflow-hidden rounded-md border border-line"}>
        {items.map((item) => {
          const checked = item.locked || selected.includes(item.id);
          const inert = Boolean(item.disabled) || Boolean(item.locked);
          const hasDetail = item.detail !== "";
          const detailId = hasDetail ? `${name}-${item.id}-detail` : undefined;
          const described =
            [groupDescribedBy, detailId].filter(Boolean).join(" ") || undefined;
          return (
            <label
              key={item.id}
              htmlFor={`${name}-${item.id}`}
              className={cn(
                card
                  ? "flex min-w-0 items-start gap-3 rounded-lg p-3"
                  : "flex min-w-0 items-start gap-2 border-b border-line px-3 py-2 last:border-b-0",
                card && (checked ? "bg-surface outline-2 -outline-offset-2 outline-ink" : "bg-sheet"),
                ariaLock
                  ? "cursor-default"
                  : item.disabled
                    ? cn("cursor-not-allowed", card ? "bg-surface-hover" : "row-wash row-wash-open")
                    : checked
                      ? cn("cursor-pointer", card ? "active:bg-surface-pressed" : "row-wash row-wash-selected")
                      : cn("cursor-pointer", card ? "hover:bg-surface-hover active:bg-surface-pressed" : "row-wash")
              )}
              data-testid={`${name}-row`}
              data-choice-id={item.id}
              data-choice-disabled={item.disabled ? "" : undefined}
              data-choice-locked={item.locked ? "" : undefined}
            >
              <input
                type={multiple ? "checkbox" : "radio"}
                id={`${name}-${item.id}`}
                name={name}
                value={item.id}
                checked={checked}
                disabled={inert}
                aria-disabled={ariaLock || undefined}
                aria-describedby={described}
                onChange={() => toggle(item)}
                onKeyDown={(event) => handleKeyDown(event, item)}
                className={cn(
                  "focus-visible:focus-ring",
                  multiple ? "mt-1 accent-ink" : "ai-connect-radio",
                  card && "order-last",
                  ariaLock && "opacity-50"
                )}
              />
              {card && item.icon && (
                <span aria-hidden="true" className="flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink [&_svg]:size-4">
                  <item.icon />
                </span>
              )}
              <span className={cn("flex min-w-0 flex-col gap-px", card && "flex-1")}>
                {item.tag ? (
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className={cn("break-keep text-body", card && "font-semibold", ariaLock ? "text-ink-muted" : "text-ink")}>{item.label}</span>
                    <StatusChip tone="agent" testId={`${name}-${item.id}-tag`}>{item.tag}</StatusChip>
                  </span>
                ) : (
                <span
                  className={cn(
                    "break-keep text-body",
                    card && "font-semibold",
                    ariaLock ? "text-ink-muted" : "text-ink"
                  )}
                >
                  {item.label}
                </span>
                )}
                {/* 결과 문장은 hover 뒤가 아니라 언제나 여기 있다. 그룹 잠금은
                    컨트롤만 흐리고 이름은 ink-muted, 사유는 읽힌다. 빈 설명은
                    묶지도 그리지 않는다. */}
                {hasDetail ? (
                  <span id={detailId} className="break-keep text-meta text-ink-muted">
                    {item.detail}
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
      {/* live region 이 아니다. 이 문장은 그룹을 설명하며 처음부터 거기 있고 바뀌지
          않으므로, `role="status"` 는 알릴 것이 없는 자리에 폴라이트 announce 를
          하나 더 만들 뿐이다. 읽히는 길은 이미 `aria-describedby` 다. */}
      {hint && (
        <p id={hintId} className="break-keep text-meta text-ink-muted">
          {hint}
        </p>
      )}
    </fieldset>
  );
}
