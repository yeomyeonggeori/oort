import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { reelEdges, reelKeyTarget, revealScrollLeft, type ReelEdges } from "./onboardingLook";

// =============================================================================
// 모양 장(O2, #6839)의 테마 줄 틀. 목록 · 타일은 부르는 쪽(지연 청크의 `OnboardingThemeReel` 또는 청크를 받지
// 못했을 때의 기본 셋)이 넘기고, 이 틀은 줄의 머리(「테마 · 고른 이름 · 수」) · 옆으로 넘기기 · 키보드 · 양 끝
// 단추만 맡는다. 이 파일은 메인 번들에 실리므로 카탈로그 · 파생 엔진 · 갤러리 타일을 가져오지 않는다.
//
// - 넘기기: 끌기(트랙패드 · 터치는 브라우저의 가로 스크롤, 마우스는 아래 끌기 손) · 양 끝 단추 · 키보드.
// - 키보드: 줄 안의 ← → (↑ ↓도 같은 뜻) · Home · End가 고르고, 끝에서 돌아 나가지 않는다.
// - 양 끝 단추는 그쪽 끝에 닿으면 꺼진다(`disabled`).
// - 고른 타일이 줄 밖이면 처음 설 때 · 목록이 바뀔 때 · 고를 때 줄 **안쪽만** 옮겨 보이는 자리로 데려온다
//   (`scrollIntoView`는 바깥 장까지 움직인다).
// - 낭독: 줄은 라디오 묶음이고 이름은 「테마 고르기」다. 타일은 라디오라 이름과 고름 여부를 읽는다.
// =============================================================================

export interface ReelItem {
  readonly ref: string;
  readonly label: string;
}

/** 줄 머리: 「테마」 · 고른 테마 이름 · 줄에 있는 테마 수. 자리 표시도 같은 줄 높이로 선다. */
function ReelHead({ selectedLabel, count }: { selectedLabel: string | null; count: number | null }) {
  const formatMessage = useFormatMessage();
  return (
    <div className="onboarding-look-label" data-testid="onboarding-look-theme-head">
      <span>{formatMessage("onboarding.look.themeLabel")}</span>
      {selectedLabel !== null && (
        <span className="onboarding-look-label-value" data-testid="onboarding-look-theme-name">
          {selectedLabel}
        </span>
      )}
      {count !== null && (
        <span className="onboarding-look-label-count" data-testid="onboarding-look-theme-count">
          {formatMessage("onboarding.look.themeCount", { count })}
        </span>
      )}
    </div>
  );
}

/** 테마 목록 청크를 받는 동안의 자리. 줄과 같은 높이의 중립 판이라 청크가 와도 아래가 밀리지 않는다. */
export function OnboardingThemeReelPending() {
  return (
    <div className="onboarding-look-themes" data-testid="onboarding-look-themes" data-status="loading" aria-busy="true">
      <ReelHead selectedLabel={null} count={null} />
      <div className="onboarding-look-reel-wrap">
        <span aria-hidden="true" className="onboarding-look-reel onboarding-look-reel-skeleton" data-testid="onboarding-look-reel" />
      </div>
    </div>
  );
}

const DRAG_SLOP_PX = 4;

export function OnboardingThemeReelFrame({
  items,
  selectedRef,
  onPick,
  status,
  children,
}: {
  items: readonly ReelItem[];
  selectedRef: string;
  onPick: (ref: string) => void;
  /** `failed`: 목록 청크를 받지 못해 기본 셋만 선다(한 줄 안내). */
  status: "ready" | "failed";
  children: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const reducedMotion = usePrefersReducedMotion();
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<ReelEdges>({ atStart: true, atEnd: true });
  const drag = useRef<{ id: number; x: number; left: number; moved: boolean } | null>(null);
  const swallowClick = useRef(false);

  const measure = useCallback(() => {
    const box = scroller.current;
    if (!box) return;
    const next = reelEdges(box);
    setEdges((prev) => (prev.atStart === next.atStart && prev.atEnd === next.atEnd ? prev : next));
  }, []);

  /** 고른 타일을 줄 안에서만 보이는 자리로 옮긴다(이미 보이면 그대로). 바깥 장은 움직이지 않는다. */
  const reveal = useCallback(() => {
    const box = scroller.current;
    const tile = box?.querySelector<HTMLElement>("[data-selected]");
    if (!box || !tile) return;
    const outer = box.getBoundingClientRect();
    const inner = tile.getBoundingClientRect();
    const start = inner.left - outer.left + box.scrollLeft;
    const pad = Number.parseFloat(getComputedStyle(box).scrollPaddingInlineStart) || 0;
    const next = revealScrollLeft(box, { start, end: start + inner.width }, pad);
    if (next !== null) box.scrollLeft = next;
  }, []);

  const listKey = items.map((item) => item.ref).join("|");
  useLayoutEffect(() => {
    reveal();
    measure();
  }, [listKey, selectedRef, reveal, measure]);

  useEffect(() => {
    const box = scroller.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(box);
    return () => observer.disconnect();
  }, [measure]);

  const page = useCallback(
    (direction: -1 | 1) => {
      const box = scroller.current;
      if (!box) return;
      const delta = direction * Math.max(1, Math.round(box.clientWidth * 0.8));
      if (typeof box.scrollBy === "function") {
        box.scrollBy({ left: delta, behavior: reducedMotion ? "auto" : "smooth" });
      } else {
        box.scrollLeft += delta;
      }
      measure();
    },
    [measure, reducedMotion]
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const index = items.findIndex((item) => item.ref === selectedRef);
      const target = reelKeyTarget(event.key, index, items.length);
      if (target === null) return;
      event.preventDefault();
      const ref = items[target]!.ref;
      if (ref !== selectedRef) onPick(ref);
      const input = [...(scroller.current?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? [])].find(
        (candidate) => candidate.value === ref
      );
      input?.focus({ preventScroll: true });
    },
    [items, onPick, selectedRef]
  );

  // 마우스 끌기. 트랙패드 · 터치는 브라우저의 가로 스크롤이 이미 맡는다. 조금(4px) 넘게 끌었으면 놓을 때의
  // 클릭을 삼켜서 끌다 놓은 자리의 타일이 골라지지 않게 한다.
  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    swallowClick.current = false;
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const box = scroller.current;
    if (!box) return;
    drag.current = { id: event.pointerId, x: event.clientX, left: box.scrollLeft, moved: false };
  }, []);
  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const state = drag.current;
      const box = scroller.current;
      if (!state || !box || state.id !== event.pointerId) return;
      const dx = event.clientX - state.x;
      if (!state.moved) {
        if (Math.abs(dx) < DRAG_SLOP_PX) return;
        state.moved = true;
        box.setPointerCapture?.(event.pointerId);
      }
      box.scrollLeft = state.left - dx;
      measure();
    },
    [measure]
  );
  const endDrag = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    drag.current = null;
    if (state.moved) {
      // 놓을 때의 클릭은 같은 차례 안에서 온다. 클릭이 오지 않은 경우(타일 밖에서 놓음)에도 다음 누름 · 스페이스를
      // 삼키지 않게 차례가 끝나면 걷는다.
      swallowClick.current = true;
      setTimeout(() => {
        swallowClick.current = false;
      }, 0);
      scroller.current?.releasePointerCapture?.(event.pointerId);
    }
  }, []);
  const onClickCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!swallowClick.current) return;
    swallowClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const selected = items.find((item) => item.ref === selectedRef);
  return (
    <div className="onboarding-look-themes" data-testid="onboarding-look-themes" data-status={status}>
      <ReelHead selectedLabel={selected?.label ?? null} count={items.length} />
      <div className="onboarding-look-reel-wrap">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="onboarding-look-reel-button bg-surface shadow-sm"
          data-edge="start"
          aria-label={formatMessage("onboarding.look.reelPrev")}
          disabled={edges.atStart}
          onClick={() => page(-1)}
          data-testid="onboarding-look-reel-prev"
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <div
          ref={scroller}
          role="radiogroup"
          aria-label={formatMessage("onboarding.look.reelLabel")}
          className="onboarding-look-reel"
          data-testid="onboarding-look-reel"
          data-at-start={edges.atStart ? "" : undefined}
          data-at-end={edges.atEnd ? "" : undefined}
          data-count={items.length}
          onScroll={measure}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onClickCapture={onClickCapture}
        >
          {children}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="onboarding-look-reel-button bg-surface shadow-sm"
          data-edge="end"
          aria-label={formatMessage("onboarding.look.reelNext")}
          disabled={edges.atEnd}
          onClick={() => page(1)}
          data-testid="onboarding-look-reel-next"
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
      {status === "failed" && (
        <p className="onboarding-look-failed" data-testid="onboarding-look-themes-failed">
          {formatMessage("onboarding.look.loadFailed")}
        </p>
      )}
    </div>
  );
}
