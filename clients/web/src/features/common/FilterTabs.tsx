import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { revealStripItem, useStripFade, useStripWheel } from "@/design/hooks/useStripFade";
import { cn } from "@/design/lib/cn";
import type { FilterTabsSpec, FilterTabText } from "@momo/core/features/common/filterTabs";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// N개의 값 중 하나를 고르는 세그먼트 컨트롤 (R-1 §2).
//
// Hand-built rather than a primitive: @radix-ui/react-tabs is not a dependency
// of this client and P1 wave2 adds no packages, so this implements the WAI-ARIA
// tabs pattern directly (roving tabindex, aria-selected, ←/→ traversal) and the
// route owns the panel it controls.
//
// 인박스의 세 필터를 위해 지어졌고, 작업 흐름의 다섯 필터가 두 번째 호출자다.
// 두 번째 표면이 이걸 쓰지 않고 role="group" + aria-pressed 버튼을 손으로 다시
// 만들었을 때 실제로 잃은 것: 탭 정거장이 1개가 아니라 5개가 되고, ←/→ 이동이
// 없어지고, 선택 알약이 그 표면의 상태칩과 같은 배지가 됐다(MOMO-677 1R H2).
// 그래서 값의 집합·이름·id 규칙만 호출자의 spec으로 빼고 키보드 계약과 기하는
// 이 파일 한 곳에 남긴다. 두 번째 구현이 아니라 두 번째 호출자여야 한다.
//
// 값을 열거하지 않고 제네릭으로 받는 이유: 필터 값은 서버의 어휘이고
// (`?filter=`, `?status=`), 그 어휘를 이 컴포넌트가 알면 표면이 하나 늘 때마다
// 여기를 고쳐야 한다. 그래서 inbox/ 가 아니라 common/ 에 산다.
//
// 늘 한 줄이다 (#8126). 줄이 접히면 끝의 한 칸만 둘째 줄에 떨어져 다른 묶음처럼 읽힌다. 자리가 모자라면 칸의 좌우 여백부터
// 줄이고(`data-tight`), 그래도 모자라면 이 줄만 옆으로 민다: 잘린 쪽 끝이 옅어지고(`tray-strip`) 고른 칸은 늘 보인다. 화면
// 폭이 아니라 이 줄의 폭으로 재므로 옆에 다른 판이 서도 같다.
// =============================================================================

export type { FilterTabsSpec } from "@momo/core/features/common/filterTabs";

const BASE =
  "inline-flex h-control-sm shrink-0 items-center gap-2 whitespace-nowrap rounded-sm px-3 text-body press focus-visible:focus-ring group-data-tight/tabs:px-2";
/** 소수점 폭이 만드는 가짜 넘침. */
const SLACK_PX = 1;

export function FilterTabs<T extends string>({
  spec,
  value,
  onChange,
  counts,
}: {
  spec: FilterTabsSpec<T>;
  value: T;
  onChange: (value: T) => void;
  /** Rendered only where a server projection actually supplies a number. */
  counts?: Partial<Record<T, number>>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const formatMessage = useFormatMessage();
  // 사전 키를 옮긴 표면은 키(와 값)를, 아직 옮기지 않은 표면은 글을 그대로 준다 — 여기서 한 번에 푼다.
  const text = (value: FilterTabText): string =>
    typeof value === "string"
      ? value
      : (formatMessage as (key: string, values?: object) => string)(
          value.key,
          "values" in value ? value.values : undefined
        );

  /** 이 컨트롤이 마지막으로 맞춘 자리. 지금 자리가 여기가 아니면 사람이 민 것이라, 수가 바뀌어도 끌고 오지 않는다. */
  const placed = useRef(0);
  const fit = useCallback((follow: boolean) => {
    const strip = listRef.current;
    if (strip === null) return;
    const left = strip.scrollLeft;
    // 넓은 여백으로 먼저 잰다. 좁힌 모습에서 재면 자리가 생겨도 돌아오지 못한다(그리기 전이라 보이지 않는다).
    strip.removeAttribute("data-tight");
    strip.toggleAttribute("data-tight", strip.scrollWidth > strip.clientWidth + SLACK_PX);
    strip.scrollLeft = left;
    if (!follow && left !== placed.current) return;
    const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]');
    if (tab !== null) revealStripItem(strip, tab);
    placed.current = strip.scrollLeft;
  }, []);
  // 칸이 늘거나 수가 붙으면 폭이 바뀐다.
  const look = spec.values.map((filter) => [filter, text(spec.labelFor(filter)), counts?.[filter] ?? 0].join()).join("|");
  useLayoutEffect(() => fit(true), [value, fit]);
  useLayoutEffect(() => fit(false), [look, fit]);
  useEffect(() => {
    const strip = listRef.current;
    if (strip === null || typeof ResizeObserver === "undefined") return;
    // 좁힌 줄은 제 글만큼만 넓다. 자리가 넓어진 것은 담은 칸이 안다.
    const observer = new ResizeObserver(() => fit(false));
    observer.observe(strip);
    if (strip.parentElement !== null) observer.observe(strip.parentElement);
    return () => observer.disconnect();
  }, [fit]);
  const { fadeAttr, syncFade } = useStripFade(listRef, `${value} ${look}`);
  useStripWheel(listRef, undefined, syncFade);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const step = event.key === "ArrowRight" ? 1 : -1;
      const index = spec.values.indexOf(value);
      const next =
        spec.values[(index + step + spec.values.length) % spec.values.length];
      onChange(next);
      listRef.current
        ?.querySelector<HTMLElement>(`#${spec.tabId(next)}`)
        ?.focus();
    },
    [spec, value, onChange]
  );

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={text(spec.label)}
      onKeyDown={onKeyDown}
      onScroll={syncFade}
      data-fade={fadeAttr}
      // 문서는 옆으로 밀지 않는다(MOMO-610). 넘치는 것은 이 줄 안에서만 민다.
      className="group/tabs tray-strip flex min-w-0 max-w-full items-center gap-1"
    >
      {spec.values.map((filter) => {
        const selected = filter === value;
        const count = counts?.[filter] ?? 0;
        return (
          <button
            key={filter}
            type="button"
            role="tab"
            id={spec.tabId(filter)}
            // 선택된 탭만 자기 패널을 가리킨다. 이 위젯의 호출자는 활성 패널
            // 하나만 렌더하므로(인박스도 작업 흐름도 그렇다) 비활성 탭의
            // `aria-controls`는 문서에 없는 id를 가리키는 참조였다: 따라가면
            // 아무 데도 가지 않고, 검사 도구에는 깨진 참조로 잡힌다. 워크스트림만
            // 고치면 형제 표면과 갈라지므로, 두 호출자가 공유하는 이 컨트롤에서
            // 한 번 고친다(PR 918 R1 "함께 볼 것"). 관계를 아예 지우지 않고 선택된
            // 탭에만 두는 이유는 그 하나가 지금 실제로 화면에 있는 관계이기
            // 때문이고, 같은 형태를 이 레포가 이미 두 곳에서 쓴다
            // (WorkPanel의 peek, WorkSessionDetail의 발췌 폼).
            {...(selected ? { "aria-controls": spec.panelId(filter) } : {})}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            data-testid={spec.testId(filter)}
            onClick={() => onChange(filter)}
            className={cn(
              BASE,
              selected
                ? "bg-accent-soft font-medium text-ink active:bg-surface-pressed"
                : "text-ink-muted hover:bg-surface-hover"
            )}
          >
            {text(spec.labelFor(filter))}
            {count > 0 && (
              <span className="text-timestamp text-ink-muted" data-numeric>
                {count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
