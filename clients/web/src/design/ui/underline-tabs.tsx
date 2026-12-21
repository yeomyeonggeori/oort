import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
} from "react";
import { ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";
import {
  revealStripItem,
  stripChevronWidth,
  stripFadeWidth,
  useStripFade,
  useStripWheel,
  type StripFade,
} from "@/design/hooks/useStripFade";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 관리 화면 공용 「한 줄 밑줄 탭」 부품 (시안 10 H1, ADR-0198 증보 3, #6488).
//
// 주소가 바뀌는 탭(링크)으로 쓰는 꼴이다: `<nav>` 안에 `<Link>` 목록을 두고, 고른
// 탭 하나에만 `aria-current="page"`와 아래 잉크 밑줄(2px)·굵기 600을 준다. 알약 꼴
// (완전 둥근 모서리 + 면 채움)이나 단추·칩 클래스를 쓰지 않는다.
//
// 기하(시안 10 H1):
//   높이         36px (`underline-tab-height` = `--spacing-tab`, 손가락 기기는 44px)
//   좌우 안쪽    12px (`px-3`)
//   밑줄         고른 탭 `border-b-2 border-ink`(2px) / 안 고른 탭 `border-b-0`(0px)
//                안 고른 탭에 `pb-marker`(2px)를 두어 두 상태의 글자 세로 중심을 맞춘다.
//   글자         14px (`text-label`), 굵기 500 / 고른 탭 600
//   올림·눌림    `hover:bg-surface-hover` · `active:bg-surface-pressed`
//   초점         `focus-visible:focus-ring` (안쪽 2px 인셋 고리)
//   챙길 것 점   지름 6px (`size-tab-dot`), 신호색(`bg-signal`) + `sr-only` 낭독 이름
//   줄 끝 칸     구분선 뒤 아이콘과 함께 서는 탭 하나(개인 전용 영역을 자리로 구분)
//   좁은 폭      줄바꿈 없이 탭 줄(`underline-tab-strip`)만 가로로 밀며, 넘치는 쪽 가장자리에
//                투명 갈매기 구획(16px) + 흐림 띠(24px까지)와 꾸밈 갈매기(`ChevronLeft`/`ChevronRight`)를
//                띄운다. 갈매기는 눌림 영역 밖(`pointer-events-auto`)에 두어 눌러도 밑의 탭으로 이동하지 않는다.
// =============================================================================

export interface UnderlineTabItem<V extends string = string> {
  /** 탭을 가르는 고유 값. `activeId`와 대조한다. */
  id: V;
  /** 이동할 라우트 주소. */
  to: string;
  /** 화면에 보이는 탭 이름(사전 키로 풀어 넘긴다). */
  label: string;
  /** 탭 이름 앞 아이콘(lucide-react 정적 named import, ADR-0172). */
  Icon?: LucideIcon;
  /** 탭 이름 옆 「챙길 것」 점(지름 6px) 표시 여부. */
  attention?: boolean;
  /** 점이 켜졌을 때 낭독 이름에 덧붙일 뜻. 비우면 기본 사전 문구를 쓴다. */
  attentionLabel?: string;
  /** 시험용 `data-testid`. */
  testId?: string;
}

export interface UnderlineTabsProps<V extends string = string> {
  /** 보조기술이 읽는 `<nav>` 랜드마크 이름. */
  label: string;
  /** 왼쪽부터 차례로 서는 탭 목록. */
  items: readonly UnderlineTabItem<V>[];
  /** 현재 고른 탭의 `id`. 목록(또는 줄 끝 칸)에서 정확히 하나가 `aria-current="page"`를 진다. */
  activeId: V;
  /** 구분선 뒤에 아이콘과 함께 서는 줄 끝 탭(예: 개인 전용 영역). */
  trailing?: UnderlineTabItem<V>;
  /** 탭을 눌렀을 때 호출되는 선택적 콜백. */
  onSelect?: (id: V, event: MouseEvent<HTMLAnchorElement>) => void;
  className?: string;
  testId?: string;
}

const TAB_BASE_CLASS =
  "underline-tab-height relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap px-3 text-label hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring";

const TAB_ACTIVE_CLASS = "border-b-2 border-ink pb-0 font-semibold text-ink";
const TAB_INACTIVE_CLASS = "border-b-0 pb-marker font-medium text-ink-muted hover:text-ink";
const OVERFLOW_CHEVRON_CLASS =
  "pointer-events-auto absolute inset-y-0 z-10 flex w-4 touch-pan-y cursor-default select-none items-center justify-center text-ink-muted";

export type StripFadeTight = "start" | "end" | "both" | undefined;

const DOT_FADE_SLACK_PX = 1;

/**
 * 넘치는 쪽 흐림 띠(`clearWidth..fadeWidth`)에 「챙길 것」 점이 걸리면
 * 해당 쪽 흐림만 한 단계(`--strip-chevron`)로 물려 점이 옅어지지 않게 한다(#6582).
 */
export function computeFadeTight(
  strip: HTMLElement,
  fade: StripFade,
  fadeWidth = stripFadeWidth(strip),
  clearWidth = stripChevronWidth(strip)
): StripFadeTight {
  if (fade === "none" || fadeWidth <= clearWidth) return undefined;
  const stripRect = strip.getBoundingClientRect();
  if (stripRect.width <= 0) return undefined;
  const dots = strip.querySelectorAll<HTMLElement>("[data-underline-tab-dot]");
  if (dots.length === 0) return undefined;

  let tightStart = false;
  let tightEnd = false;
  const checkStart = fade === "start" || fade === "both";
  const checkEnd = fade === "end" || fade === "both";

  for (const dot of dots) {
    const r = dot.getBoundingClientRect();
    if (r.width <= 0) continue;
    if (
      checkStart &&
      r.left < stripRect.left + fadeWidth + DOT_FADE_SLACK_PX &&
      r.right > stripRect.left + clearWidth
    ) {
      tightStart = true;
    }
    if (
      checkEnd &&
      r.right > stripRect.right - fadeWidth - DOT_FADE_SLACK_PX &&
      r.left < stripRect.right - clearWidth
    ) {
      tightEnd = true;
    }
  }
  if (tightStart && tightEnd) return "both";
  if (tightStart) return "start";
  if (tightEnd) return "end";
  return undefined;
}

function isKeyboardFocus(target: HTMLElement): boolean {
  try {
    return target.matches(":focus-visible");
  } catch {
    return false;
  }
}

export function UnderlineTabs<V extends string>({
  label,
  items,
  activeId,
  trailing,
  onSelect,
  className,
  testId,
}: UnderlineTabsProps<V>) {
  const formatMessage = useFormatMessage();
  const defaultAttentionLabel = formatMessage("common.tabs.needsAttention");
  const navRef = useRef<HTMLElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const [fadeTight, setFadeTight] = useState<StripFadeTight>(undefined);
  // 탭 구성·이름 키(점 상태 제외): 「챙길 것」 점이 켜지거나 꺼질 때 사용자가 밀어 둔
  // 스크롤이 고른 탭으로 끌려가지 않게 한다.
  const structureKey = `${items
    .map((item) => `${item.id}:${item.label}`)
    .join("\x00")}\x00${trailing ? `${trailing.id}:${trailing.label}` : ""}`;
  // 흐림 다시 세기 키(점 상태 포함): 점이 생기거나 사라지면 줄 너비가 바뀌어 흐림을 다시 잰다.
  const fadeKey = `${items
    .map((item) => `${item.id}:${item.label}:${item.attention ? 1 : 0}`)
    .join("\x00")}\x00${trailing ? `${trailing.id}:${trailing.label}:${trailing.attention ? 1 : 0}` : ""}`;
  const handleMeasureFade = useCallback((nextFade: StripFade) => {
    const strip = stripRef.current;
    const nextTight = strip === null ? undefined : computeFadeTight(strip, nextFade);
    setFadeTight((prev) => (prev === nextTight ? prev : nextTight));
  }, []);
  const { fade, fadeAttr, syncFade } = useStripFade(stripRef, fadeKey, handleMeasureFade);
  const hasStartOverflow = fade === "start" || fade === "both";
  const hasEndOverflow = fade === "end" || fade === "both";
  useStripWheel(stripRef, undefined, syncFade, navRef);

  // 갈매기 자리 위에서 시작한 손가락 가로 밀기가 탭 줄을 움직이게 한다(#6582).
  // 갈매기는 마스크 바깥 형제라 기본 터치 스크롤이 바깥으로 샐 수 있으므로
  // nav에서 touch/touch-pointer 가로 끌기를 받아 strip.scrollLeft로 잇는다.
  useEffect(() => {
    const nav = navRef.current;
    const strip = stripRef.current;
    if (nav === null || strip === null) return;

    let drag: {
      startX: number;
      startY: number;
      startScrollLeft: number;
      locked: "x" | "y" | null;
    } | null = null;

    const isChevronTarget = (target: EventTarget | null) =>
      target instanceof Element && target.closest("[data-underline-tab-overflow]") !== null;

    const beginDrag = (clientX: number, clientY: number) => {
      if (drag !== null) return;
      if (strip.scrollWidth - strip.clientWidth <= 0) return;
      drag = {
        startX: clientX,
        startY: clientY,
        startScrollLeft: strip.scrollLeft,
        locked: null,
      };
    };

    const moveDrag = (clientX: number, clientY: number): boolean => {
      if (drag === null) return false;
      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;
      if (drag.locked === null) {
        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return false;
        drag.locked = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
      }
      if (drag.locked !== "x") return false;
      const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
      const next = Math.max(0, Math.min(max, drag.startScrollLeft - dx));
      if (next !== strip.scrollLeft) {
        strip.scrollLeft = next;
        syncFade();
      }
      return true;
    };

    const endDrag = () => {
      drag = null;
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || !isChevronTarget(event.target)) return;
      const touch = event.touches[0];
      if (touch) beginDrag(touch.clientX, touch.clientY);
    };

    const onTouchMove = (event: TouchEvent) => {
      if (drag === null || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (touch && moveDrag(touch.clientX, touch.clientY) && event.cancelable) {
        event.preventDefault();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || !isChevronTarget(event.target)) return;
      beginDrag(event.clientX, event.clientY);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (drag === null || event.pointerType !== "touch") return;
      moveDrag(event.clientX, event.clientY);
    };

    nav.addEventListener("touchstart", onTouchStart, { passive: true });
    nav.addEventListener("touchmove", onTouchMove, { passive: false });
    nav.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("touchend", endDrag);
    window.addEventListener("touchcancel", endDrag);
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      nav.removeEventListener("touchstart", onTouchStart);
      nav.removeEventListener("touchmove", onTouchMove);
      nav.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("touchend", endDrag);
      window.removeEventListener("touchcancel", endDrag);
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
    };
  }, [syncFade]);

  // 고른 탭이 넘친 쪽이나 흐림 띠에 걸려 있으면 처음 그릴 때와 고른 탭이 바뀔 때
  // 즉시 흐림 폭까지 비켜 통째로 보이게 민다. `scrollIntoView` 대신 가로 `scrollLeft`만
  // 직접 움직여 세로 페이지 스크롤이나 부드러운 애니메이션(동작 줄이기 설정 포함)을 건드리지 않는다.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip === null) return;
    const active = strip.querySelector<HTMLElement>('[aria-current="page"]');
    if (active !== null) {
      revealStripItem(strip, active);
    }
    syncFade();
  }, [activeId, structureKey, syncFade]);

  // 키보드로 옮긴 초점(`:focus-visible`)에서만 흐림·갈매기 폭까지 비켜 통째로 보이게 즉시 민다.
  // 마우스·터치 누름 초점은 여기서 밀지 않고 클릭이 끝난 뒤 고른 탭(`activeId`) 효과에 맡겨
  // 첫 클릭이 밀린 옆 탭이나 줄로 새지 않게 한다(B2).
  const handleStripFocus = (event: FocusEvent<HTMLDivElement>) => {
    const strip = stripRef.current;
    if (strip === null) return;
    const tab =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>("a[data-underline-tab]")
        : null;
    if (tab === null || !strip.contains(tab) || !isKeyboardFocus(tab)) return;
    if (revealStripItem(strip, tab)) {
      syncFade();
    }
  };

  // 이미 고른 탭이 사용자가 민 스크롤 때문에 흐림 밑에 들어가 있으면, 다시 눌렀을 때
  // `activeId`가 바뀌지 않아 효과가 다시 돌지 않으므로 여기서 즉시 통째로 보이게 민다(#6528).
  const handleTabClick = (item: UnderlineTabItem<V>, event: MouseEvent<HTMLAnchorElement>) => {
    onSelect?.(item.id, event);
    if (
      item.id !== activeId ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const strip = stripRef.current;
    if (strip === null) return;
    if (revealStripItem(strip, event.currentTarget)) {
      syncFade();
    }
  };

  const renderTab = (item: UnderlineTabItem<V>, role: "main" | "trailing") => {
    const selected = item.id === activeId;
    const attentionText = item.attentionLabel ?? defaultAttentionLabel;
    const Icon = item.Icon;
    return (
      <Link
        key={item.id}
        to={item.to}
        aria-current={selected ? "page" : undefined}
        data-underline-tab={item.id}
        data-underline-tab-role={role}
        data-testid={item.testId}
        onClick={(event) => handleTabClick(item, event)}
        className={cn(TAB_BASE_CLASS, selected ? TAB_ACTIVE_CLASS : TAB_INACTIVE_CLASS)}
      >
        {Icon ? <Icon aria-hidden="true" className="size-4 shrink-0" /> : null}
        <span data-underline-tab-label="">{item.label}</span>
        {item.attention ? (
          <>
            <span
              aria-hidden="true"
              data-underline-tab-dot=""
              className="size-tab-dot shrink-0 rounded-full bg-signal"
            />
            <span className="sr-only"> {attentionText}</span>
          </>
        ) : null}
      </Link>
    );
  };

  return (
    <nav
      ref={navRef}
      aria-label={label}
      data-testid={testId}
      className={cn(
        "relative isolate min-w-0 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:h-px before:bg-line",
        className
      )}
    >
      <div
        ref={stripRef}
        data-underline-tab-strip=""
        data-scroll-x=""
        data-fade={fadeAttr}
        data-fade-tight={fadeTight}
        onFocus={handleStripFocus}
        onScroll={syncFade}
        className="underline-tab-strip flex min-w-0 flex-nowrap items-stretch"
      >
        {items.map((item) => renderTab(item, "main"))}
        {trailing ? (
          <span
            data-underline-tab-end=""
            className="ml-auto flex shrink-0 items-stretch"
          >
            <span
              aria-hidden="true"
              data-underline-tab-divider=""
              className="mx-2 my-2 w-px shrink-0 self-stretch bg-line"
            />
            {renderTab(trailing, "trailing")}
          </span>
        ) : null}
      </div>
      {hasStartOverflow ? (
        <span
          aria-hidden="true"
          data-underline-tab-overflow="start"
          className={cn(OVERFLOW_CHEVRON_CLASS, "left-0")}
        >
          <ChevronLeft aria-hidden="true" className="size-4 shrink-0" />
        </span>
      ) : null}
      {hasEndOverflow ? (
        <span
          aria-hidden="true"
          data-underline-tab-overflow="end"
          className={cn(OVERFLOW_CHEVRON_CLASS, "right-0")}
        >
          <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
        </span>
      ) : null}
    </nav>
  );
}
