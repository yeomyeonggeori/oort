import { useCallback, useEffect, useLayoutEffect, type RefObject } from "react";
import { ROW_ACTIONS_SHORTCUT } from "@/app/keyboardShortcuts";
import type { DialogFocusTarget } from "@/design/ui/dialog";

// =============================================================================
// 한 행 = 탭 스톱 하나 (B11 R2 H1).
//
// **왜.** 1라운드는 액션 바를 `opacity-0`으로만 숨겼다. 투명한 버튼은 여전히
// 포커스를 받으므로, 화면에 아무것도 없는 행마다 최대 여섯 개의 탭 스톱이
// 깔려 있었다. 반응 칩과 스레드 앵커까지 세면 가상 목록 20행에서 타임라인을
// 지나 컴포저에 닿는 데 100번 가까이 Tab을 눌러야 했다. MOMO-626 R1 M8은
// **에이전트 그룹마다 탭 스톱이 하나 느는 것만으로** 되돌린 판정이다.
//
// **그래서 무엇을.** 행 안의 컨트롤들은 하나의 로빙 그룹이 된다. 그 중 정확히
// 하나만 `tabIndex=0`이고 나머지는 `-1`이다. Tab은 행을 한 번에 지나가고,
// 행 안에서는 ←/→가 컨트롤 사이를 돈다. 툴바 항목도 이 그룹의 구성원이다
// (#1743 M-2: 툴바 안 별도 링 금지).
//
// **actionable 포인터 행의 rest 정거장은 행 자신이다** (W-4, #1743 B-2/H-1).
// 아바타를 승격하지 않는다. 행이 **키보드** 포커스(`:focus-visible`)를 받으면
// 툴바가 마운트되고, 포커스는 preferred 항목(⋯)으로 핸드오프된다. 마우스
// mousedown이 행을 포커스해도 핸드오프하지 않는다 — `focus({focusVisible})`
// 강제는 클릭에 호박색 링을 그리고 본문 드래그 선택을 접는다 (#1743 B-4).
// `normalizeRow`는 그 핸드오프가 끝나기 전에 행의 tabindex를 떼지 않는다.
// 순회 중 재실행해도 행당 정거장은 1이다.
//
// **왜 ↑/↓가 아니라 ←/→인가.** 위아래는 이미 타임라인을 스크롤한다. 그것을
// 가로채면 메시지를 읽으려는 사람에게서 스크롤을 빼앗는 셈이다.
//
// **왜 `tabIndex`를 JSX가 아니라 DOM에 쓰는가.** 그룹의 구성원이 행마다 다르고
// (반응이 없는 행에는 칩이 없다) 시간에 따라 변한다(반응이 하나 달리면 컨트롤
// 이 생긴다). 각 컴포넌트에 인덱스를 내려보내면 세 파일이 서로의 순서를 알아야
// 하는데, 그건 DOM이 이미 정확히 알고 있는 사실이다. React가 관리하지 않는
// 속성만 건드리므로(JSX에 `tabIndex`를 쓰지 않는다) 리렌더가 이 값을 되돌려
// 놓지도 않는다.
// =============================================================================

/**
 * 로빙 그룹의 구성원임을 선언하는 속성. 값이 `"primary"`인 요소가 있으면 그것이
 * 기본 진입점이 된다 — 행의 액션 진입점(⋯)은 DOM 순서로는 마지막이지만
 * 사람이 이 행에서 가장 먼저 찾는 것이기 때문이다.
 */
export const ROW_ACTION_SELECTOR = "[data-row-action]";

/** 순환하는 다음 인덱스. 처리하지 않는 키에는 `null`. */
export function nextRovingIndex(
  current: number,
  count: number,
  key: string
): number | null {
  if (count === 0) return null;
  if (!ROW_ACTIONS_SHORTCUT.matches({ key })) return null;
  if (key === "ArrowRight") return (current + 1) % count;
  return (current - 1 + count) % count;
}

/**
 * 지금 이 행에서 실제로 포커스를 받을 수 있는 컨트롤들.
 *
 * `disabled`와 `display:none`을 빼는 것이 핵심이다. 호버 툴바는 hover가 없는
 * 기기와 비호버 행에서 마운트 자체가 없고, 칩은 삭제된 메시지에서 disabled가
 * 된다. 둘 중 하나를 그룹의 유일한 구성원으로 골라 두면 그 행에는 아예 닿을
 * 수 없는 탭 스톱 하나가 남는다.
 */
function rowActionItems(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(ROW_ACTION_SELECTOR)
  ).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      // `offsetParent === null`은 이 요소나 조상이 `display:none`이라는 뜻이다.
      el.offsetParent !== null
  );
}

function preferredIndex(items: HTMLElement[]): number {
  const primary = items.findIndex(
    (el) => el.getAttribute("data-row-action") === "primary"
  );
  return primary >= 0 ? primary : 0;
}

function hasPrimary(items: HTMLElement[]): boolean {
  return items.some((el) => el.getAttribute("data-row-action") === "primary");
}

function isActionableRow(root: HTMLElement): boolean {
  return root.getAttribute("data-actionable") === "true";
}

function setItemTabStops(items: HTMLElement[], active: number): void {
  for (let i = 0; i < items.length; i++) {
    items[i].tabIndex = i === active ? 0 : -1;
  }
}

function restStationOnRow(root: HTMLElement, items: HTMLElement[]): void {
  root.tabIndex = 0;
  for (const item of items) item.tabIndex = -1;
}

/**
 * 스크립트 착지(`focusRowStation`)가 막 초점을 놓은 행. 그 초점에 이어지는 ⋯ 넘겨주기 한 번은 스크롤을 막는다(#5747).
 *
 * 「최신 메시지로 이동」·「안 읽은 곳으로」는 가상 목록이 부드럽게 스크롤하는 **도중에** 착지 줄에 초점을 놓는다. 그 넘겨주기가 스크롤을
 * 막지 않으면 WebKit 이 반쯤 보이던 ⋯ 를 드러내며 진행 중인 스크롤을 끊어, 바닥 64px 위에서 멈췄다 한 번에 붙었다(#5670 검수 4회차 M1).
 * 사람이 Tab 으로 줄에 들어온 넘겨주기는 그대로 스크롤한다: 화면 밖이거나 반쯤 걸친 ⋯ 를 보이게 하는 길이라 키보드로 줄을 오가는
 * 동작을 바꾸지 않는다. 표시는 넘겨주기가 쓰거나, 초점이 행을 떠나면 지운다.
 */
const quietHandoffRows = new WeakSet<HTMLElement>();

/**
 * 행 요소에 붙인다. 돌려주는 것은 그 행에 걸 `onKeyDown` 하나뿐이다.
 */
export function useRowRovingFocus(
  ref: RefObject<HTMLElement | null>
): (event: React.KeyboardEvent) => void {
  // 의존성 배열이 없는 것은 의도다. 그룹의 구성원은 렌더마다 달라질 수 있고
  // (반응이 하나 달리면 칩이 생긴다), 새로 생긴 버튼의 기본 `tabIndex`는 0이라
  // 정규화하지 않으면 그 순간 탭 스톱이 하나 늘어난다. 하는 일은 작은 서브트리
  // 하나의 querySelectorAll이다.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const normalize = () => {
      normalizeRow(root);
    };
    normalize();
    // 렌더 밖에서 태어나는 구성원(#1718 리뷰 Blocker-1의 뿌리). 언퍼얼 카드와
    // 제거 X는 자기 스토어 구독으로 **행 리렌더 없이** 마운트되는 첫 액세서리라,
    // 위 정규화가 지나간 뒤 기본 tabIndex 0으로 태어나 「행 하나 = 탭 스톱
    // 하나」를 조용히 깬다. 구성원 목록의 정본은 DOM이므로(파일 머리말), DOM의
    // 변화 통지로 같은 정규화를 다시 돈다 — React를 거치지 않는 사실에는 React
    // 를 거치지 않는 귀가 맞다.
    const observer = new MutationObserver(normalize);
    observer.observe(root, { childList: true, subtree: true });
    // 포커스가 행을 **떠나면** 정거장을 기본 진입점(primary)으로 되돌린다.
    // 로빙의 「마지막 방문 기억」은 행 안에 머무는 동안의 예의고, 떠난 뒤의
    // 다음 Tab 진입은 언제나 「사람이 이 행에서 가장 먼저 찾는 것」(파일 머리말)
    // 이어야 한다 — 이 복원이 없으면 앞선 상호작용이 남긴 임의 구성원이
    // 정거장으로 굳어, 행마다 Tab 도착지가 이력에 따라 달라진다(#1718 Blocker-1).
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && root.contains(next)) return;
      // 착지 초점을 넘겨주지 못한 채 떠났다: 다음에 Tab 으로 들어오면 넘겨주기는 평소처럼 스크롤한다(#5747).
      quietHandoffRows.delete(root);
      normalizeRow(root, { resetToPreferred: true });
    };
    root.addEventListener("focusout", onFocusOut);
    return () => {
      observer.disconnect();
      root.removeEventListener("focusout", onFocusOut);
    };
  });

  return useCallback(
    (event: React.KeyboardEvent) => {
      const root = ref.current;
      if (!root) return;
      const items = rowActionItems(root);
      const current = items.indexOf(document.activeElement as HTMLElement);
      // 포커스가 이 그룹 밖(편집기 입력창, 열린 메뉴)에 있으면 남의 키다.
      if (current < 0) return;
      const next = nextRovingIndex(current, items.length, event.key);
      if (next === null) return;
      event.preventDefault();
      items[current].tabIndex = -1;
      items[next].tabIndex = 0;
      items[next].focus();
    },
    [ref]
  );
}

export function normalizeRow(
  root: HTMLElement,
  options?: { resetToPreferred?: boolean }
): void {
  const items = rowActionItems(root);
  const activeEl = document.activeElement;
  const rowHoldsFocus = activeEl === root;
  const focusedItem = options?.resetToPreferred
    ? -1
    : items.findIndex((el) => el === activeEl);
  const actionable = isActionableRow(root);

  if (items.length === 0) {
    // **컨트롤이 하나도 없는 행은 자기 자신이 정거장이 된다** (리뷰 W-4).
    //
    // 이 규칙이 지키는 것은 「행 하나 = 탭 스톱 하나」의 나머지 절반이다. 위
    // 문단은 여섯 개를 하나로 줄이는 이야기였고, 여기는 **0개를 하나로 올리는**
    // 이야기다. 액션 없이 마운트되는 표면(작업 세션 이벤트 로그, 읽기 전용
    // 스레드)과 액션을 내놓지 않는 행(삭제된 메시지)에는 포커스 받을 자식이
    // 없어서, 거터의 시각을 드러내는 `group-focus-within`이 걸릴 자리가 아예
    // 없었다 — 눈으로 읽으며 키보드만 쓰는 사람에게는 시각으로 가는 길이
    // 하나도 없었다는 뜻이다(보조기술은 `<time>`이 DOM에 있어 영향 없다).
    //
    // 예산은 늘지 않는다: 이 갈래가 도는 행은 정의상 다른 정거장이 0개다.
    // `:focus-within`은 **자기 자신이 포커스일 때도** 참이므로 시각을 드러내는
    // 규칙은 이미 있는 그것을 그대로 쓴다.
    root.tabIndex = 0;
    return;
  }

  // 행이 포커스를 들고 있는 동안에는 정거장을 빼앗지 않는다 (#1743 B-2).
  // 툴바 마운트 → MutationObserver → 여기서 tabindex를 떼면 Chrome이 포커스를
  // BODY로 떨어뜨린다. 핸드오프가 ⋯에 옮긴 뒤에야 행에서 뗀다.
  if (rowHoldsFocus) {
    restStationOnRow(root, items);
    return;
  }

  if (focusedItem >= 0) {
    if (root.hasAttribute("tabindex")) root.removeAttribute("tabindex");
    setItemTabStops(items, focusedItem);
    return;
  }

  // 로빙 그룹 밖(링크·카드·디스클로저)에 포커스가 있다. 아바타를 승격하지
  // 않는다. 툴바가 떠 있으면 ⋯만 구성원 정거장으로 두어 Tab이 닿게 한다.
  const inside =
    activeEl instanceof Node && root.contains(activeEl) && !options?.resetToPreferred;
  if (actionable && inside) {
    if (root.hasAttribute("tabindex")) root.removeAttribute("tabindex");
    if (hasPrimary(items)) {
      setItemTabStops(items, preferredIndex(items));
    } else {
      for (const item of items) item.tabIndex = -1;
    }
    return;
  }

  // Rest, 또는 행을 떠난 뒤의 복원. actionable 행은 행 자신이 정거장이다.
  if (actionable) {
    restStationOnRow(root, items);
    return;
  }

  if (root.hasAttribute("tabindex")) root.removeAttribute("tabindex");
  setItemTabStops(items, preferredIndex(items));
}

/**
 * 필 실행 뒤 착지 행의 로빙 정거장으로 포커스를 옮긴다 (design-review M-2).
 *
 * 필은 실행과 함께 언마운트되므로, 옮기지 않으면 브라우저가 BODY로 떨어뜨린다.
 * 정거장은 `normalizeRow`가 이미 아는 것: 컨트롤 없는 행·actionable rest는 행
 * 자신, 그 외는 tabIndex 0인 구성원. `preventScroll` — 스크롤은 virtuoso가
 * 방금 했고, 포커스가 한 번 더 밀면 바닥 판정이 흔들린다.
 */
export function focusRowStation(root: HTMLElement): void {
  normalizeRow(root);
  const station =
    root.tabIndex === 0
      ? root
      : (rowActionItems(root).find((el) => el.tabIndex === 0) ?? root);
  // 이 초점에 이어지는 ⋯ 넘겨주기도 스크롤하지 않는다(#5747). 넘겨주기가 초점 이벤트 안에서 곧바로 돌 수도 있어 초점보다 먼저 적고,
  // 넘겨주기가 오지 않을 초점(키보드 초점이 아님)이면 바로 지운다.
  quietHandoffRows.add(root);
  station.focus({ preventScroll: true });
  if (!isKeyboardRowFocus(root)) quietHandoffRows.delete(root);
}

/** 타임라인 행의 공개 신원(`data-seq`). 착지 정거장을 seq로 고른다. */
export function focusRowStationBySeq(
  seq: number,
  doc: Document = document
): boolean {
  const row = doc.querySelector<HTMLElement>(
    `[data-testid="timeline-message"][data-seq="${String(seq)}"]`
  );
  if (!row) return false;
  focusRowStation(row);
  return true;
}

/**
 * 가상 목록은 스크롤이 끝난 뒤에야 행을 마운트한다. `scrollToIndex`에는
 * `done`이 없으므로(virtuoso `LocationOptions`), 짧은 재시도로 같은 착지를 닫는다.
 */
export function scheduleFocusRowStationBySeq(
  seq: number,
  options?: {
    doc?: Document;
    now?: () => number;
    schedule?: (fn: () => void, ms: number) => number;
    untilMs?: number;
  }
): void {
  const doc = options?.doc ?? document;
  const now = options?.now ?? Date.now;
  const schedule =
    options?.schedule ?? ((fn, ms) => window.setTimeout(fn, ms));
  const deadline = now() + (options?.untilMs ?? 1_500);
  const tick = () => {
    if (focusRowStationBySeq(seq, doc)) return;
    if (now() >= deadline) return;
    schedule(tick, 50);
  };
  tick();
}

/**
 * 행이 키보드로 포커스를 들고 있는가. 마우스 mousedown 포커스는
 * `:focus-visible`이 아니라서 여기서 거짓이다.
 */
export function isKeyboardRowFocus(root: HTMLElement): boolean {
  if (document.activeElement !== root) return false;
  try {
    return root.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * 행이 키보드 포커스를 들고 있고 툴바가 마운트됐으면 ⋯로 옮긴다.
 * 포인터 hover 마운트는 activeElement가 행이 아니므로 포커스를 훔치지 않는다.
 * 마우스 mousedown 포커스는 `:focus-visible`이 아니라서 아무것도 하지 않는다
 * (#1743 B-4). 키보드 경로의 모달리티는 평범한 `focus()`로 승계된다.
 */
export function handoffRowFocusToPreferred(root: HTMLElement): void {
  if (!isKeyboardRowFocus(root)) return;
  const quiet = quietHandoffRows.delete(root);
  const items = rowActionItems(root);
  const primary = items.find(
    (el) => el.getAttribute("data-row-action") === "primary"
  );
  const target = primary ?? items[0];
  if (!target) return;
  target.focus(quiet ? { preventScroll: true } : undefined);
  normalizeRow(root);
}

/** 행이 키보드 포커스를 들고 툴바가 떠 있으면 ⋯로 핸드오프한다. */
export function useHoverToolbarFocusHandoff(
  ref: RefObject<HTMLElement | null>,
  toolbarMounted: boolean,
  rowFocused = toolbarMounted
): void {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !toolbarMounted || !rowFocused) return;
    if (!isKeyboardRowFocus(root)) return;
    handoffRowFocusToPreferred(root);
  }, [ref, toolbarMounted, rowFocused]);
}

export interface RowDialogFocusFallbackOptions {
  /** 닫히는 순간 그 줄이 다시 그려졌으면 `data-seq`로 새 DOM 줄을 찾는다. */
  readonly seq?: number;
  /** 줄이 그려져 있지 않을 때 초점을 돌려줄 대화 목록 그릇(`tabIndex=-1`). */
  readonly listContainer?: { readonly current: HTMLElement | null };
  readonly doc?: Document;
}

/**
 * 닫히는 순간에 문서에 붙어 있는 대상을 고르는 초점 대상.
 * 1) 우선 대상(예: 호버 도구 줄의 ⋯ 단추)이 살아 있으면 그 단추로,
 * 2) 문서에서 떨어졌으면 원래 메시지 줄로,
 * 3) 그 줄이 언마운트됐다가 다시 그려졌으면 `data-seq`로 찾은 새 줄(`focusRowStation`)로,
 * 4) 아직 그려지지 않았으면 대화 목록 그릇(`listContainer`)으로 초점을 돌려준다.
 * 모두 사라졌으면 `isConnected`가 거짓이라 공용 `restoreDialogOpenerFocus` 계약을 그대로 따른다.
 */
export function createRowDialogFocusTarget(
  primary: { readonly current: DialogFocusTarget | null },
  fallback: { readonly current: DialogFocusTarget | null },
  options?: RowDialogFocusFallbackOptions
): DialogFocusTarget {
  type Resolved =
    | { kind: "direct"; el: DialogFocusTarget }
    | { kind: "remountedRow"; el: HTMLElement }
    | { kind: "list"; el: HTMLElement };

  const resolve = (): Resolved | null => {
    const first = primary.current;
    if (first?.isConnected) return { kind: "direct", el: first };
    const second = fallback.current;
    if (second?.isConnected) return { kind: "direct", el: second };
    const list = options?.listContainer?.current ?? null;
    const listConnected = list !== null && list.isConnected;
    if (options?.seq !== undefined) {
      const root: ParentNode | null = listConnected
        ? list
        : (options.doc ?? (typeof document !== "undefined" ? document : null));
      // 방금 신고한 글이 옆의 가린 글에 겹쳐 들어갔으면 대신 서 있는 줄이다(`moderation/HiddenRow`).
      const remounted = root?.querySelector<HTMLElement>(
        `[data-testid="timeline-message"]:is([data-seq="${String(options.seq)}"], [data-hidden-seqs~="${String(options.seq)}"])`
      );
      if (remounted?.isConnected) {
        return { kind: "remountedRow", el: remounted };
      }
    }
    if (listConnected) return { kind: "list", el: list };
    return null;
  };
  return {
    get isConnected() {
      return resolve() !== null;
    },
    focus(focusOptions?: FocusOptions) {
      const target = resolve();
      if (!target) return;
      if (target.kind === "remountedRow") {
        focusRowStation(target.el);
        return;
      }
      if (target.kind === "list") {
        target.el.focus({ preventScroll: true, ...focusOptions });
        return;
      }
      target.el.focus(focusOptions);
    },
  };
}
