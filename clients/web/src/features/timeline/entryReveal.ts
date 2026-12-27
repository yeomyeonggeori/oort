import { openBox } from "./talkInsets";

/**
 * 대화에 들어갈 때의 첫 그림 (#5678).
 *
 * 타임라인의 가상 목록은 새로 설 때 줄을 맨 위(scrollTop 0)부터 그리고, 그 뒤 따라가기(`followOutput`)가 두 걸음에 나눠 바닥으로 간다.
 * 실측(수리 전, 그리기 직전 표본): 첫 쪽이 붙은 프레임은 목록 맨 위(바닥까지 2,038px — Chromium 1280), 다음 프레임은 바닥이지만 가장
 * 새 줄이 아직 없음, 그다음에야 자리 잡음 — 두 엔진 세 폭 모두 1~2프레임, WebKit 은 가끔 3~6프레임. 그 프레임들이 실제로 그려졌다
 * (화소: 누른 뒤 72~79ms 에 첫 쪽의 맨 위).
 *
 * 그래서 새로 선 스크롤 상자는 **자리 잡기 전까지 그리지 않는다.** 상자에 `data-placed` 가 없으면 보이지 않고(클래스는
 * `Timeline.tsx`), 가장 새 줄이 붙고 바닥에 닿은(바닥 거리 ≤ `REVEAL_GAP_PX`) 때 이 모듈이 그 속성을 단다. 속성은 React 가 모르는 DOM 속성이라
 * 다시 그리기가 지우지 않고, 새 목록(대화를 바꿔 다시 선 상자)은 속성 없이 태어나 저절로 다시 가려진다 — 따로 켜고 끌 상태가 없다.
 *
 * 판정은 크기 · 스크롤이 바뀔 때마다(ResizeObserver 는 그리기 전에 돈다) 다시 한다. 바닥이 목적지가 아닌 움직임(메시지로 이동 같은
 * 스크립트의 스크롤)이 먼저 오면 그때 바로 보인다. 휠 · 터치도 듣지만 가려진(`visibility: hidden`) 상자는 눌림 판정에서 빠져 그 동안
 * 오지 않는다 — 그 몫은 안전판이다. 어느 것도 오지 않아도 `REVEAL_FAILSAFE_MS` 뒤에는, 느린 기계에서도
 * 늦어도 `REVEAL_LIMIT_MS` 에는 보인다 — 가려진 채 남는 일은 없다. 속성 값은 보인 까닭이다(`bottom` · `target` · `empty` · `jump` · `hand` · `timeout`) — 왜 그 프레임에 보였는지 DOM 에서 읽힌다.
 *
 * **목록이 도중에 멈추면 다시 보낸다** (#8183). 따라가기를 기다리기만 했더니 WebKit 이 바쁠 때 목록이 끝까지 못 갔다(실측: 긴 대화 진입 40번
 * 중 8번이 바닥 168~1,577px 위). 가상 목록은 바닥으로 한 번 옮긴 뒤, 줄의 실제 높이가 어림과 달라 바닥이 멀어지는 것을 **100ms 만** 지켜본다
 * (react-virtuoso 4.18.11 `autoscrollToBottom`) — 프레임이 그보다 늦으면 다시 오지 않는다. 안전판은 그 자리를 그대로 보여 줬고 거기 남았다.
 * 그래서 프레임마다 보고, 바닥이 아닌 채 목록이 멈춰 있으면(`STALLED_FRAMES`) `go` 로 다시 보낸다. 스크롤을 직접 옮기지 않고 가상
 * 목록에게 시킨다: 손이 둘이면 목록의 위쪽 보정과 맞붙어 끝없이 다툰다(실측). 목록이 움직이는 동안에는 손대지 않는다. 안전판으로 먼저
 * 보인 뒤에도 바닥에 앉을 때까지 이어 간다. 다른 곳으로 가는 이동(`jump`)이나 사람의 손(휠 · 터치 · 키 ·
 * 누름)이 오면 그 자리에서 그만둔다: 그때부터는 그쪽의 자리다.
 *
 * **가는 곳은 둘이다**: 바닥, 또는 들어온 까닭인 글(메시지 링크 · 검색 결과 · 알림 — `EntryDestination`). 글이면 그 줄이 화면 가운데에 선 뒤에
 * 처음 보인다: 맨 위나 바닥을 보였다가 튀지 않는다.
 */
export const PLACED_ATTRIBUTE = "data-placed";

/** 자리를 끝내 못 잡아도 이만큼 뒤에는 그린다. 수리 전 자리 잡기는 첫 쪽이 붙고 20~110ms 였다. */
export const REVEAL_FAILSAFE_MS = 600;

/**
 * 느린 기계에서는 그 600ms 가 프레임 두세 장이다(#8126 — 클라우드의 WebKit 에서 두 장에 844ms). 목록이 자리를 잡을 만큼의 프레임을 먼저 준다: 그 전에 보이면
 * 옛 글이 보였다가 바닥으로 튄다. 그래도 `REVEAL_LIMIT_MS` 를 넘겨 가리지는 않는다.
 */
const FAILSAFE_FRAMES = 6;
export const REVEAL_LIMIT_MS = 2_000;

/**
 * 바닥에 「닿았다」로 치는 거리(px). 진입 뒤 바닥이 몇 px 모자란 채 서는 일(#5679 — `itemSize` 없이 4px)이 다시 생겨도 안전판까지
 * 빈 화면으로 기다리지 않고 그 자리에서 그린다(모자람 자체는 게이트의 바닥 거리 판정이 잡는다). 가상 목록이 바닥으로 가는 중간 걸음은
 * 수백 px 라 여기 들지 않는다(실측 815 · 2,038px).
 */
export const REVEAL_GAP_PX = 8;

/** 바닥에 앉은 뒤 자리를 더 확인하는 프레임 수(`scrollHold` 의 `settleFrames` 와 같은 까닭 · 같은 값). */
const SEATED_FRAMES = 3;

/** 갈 곳이 아닌 채 스크롤 · 높이가 그대로인 프레임이 이만큼 이어지면 목록이 멈춘 것이다. */
const STALLED_FRAMES = 2;

/** 다시 보내는 횟수의 끝. 마지막 줄이 끝내 서지 않는 목록에서 영영 돌지 않게 한다. */
const RESEND_LIMIT = 20;

/** 보인 까닭. */
export type RevealReason = "bottom" | "target" | "empty" | "jump" | "hand" | "timeout";

/** 들어가며 갈 곳. */
export interface EntryDestination {
  /** `bottom` 은 가장 새 줄이 붙은 바닥, `target` 은 그 줄이 가운데(맨 위 · 맨 아래 가까운 글이면 끝까지 밀린 자리). */
  readonly kind: "bottom" | "target";
  /** 그 줄의 `data-index`(가상 목록의 배열 첨자). 줄이 없으면 `null`. */
  row(): number | null;
  /** 가상 목록을 그리로 보낸다(`scrollToIndex`). */
  go(): void;
}

export interface EntryReveal {
  /** 바닥이 목적지가 아닌 스크립트의 스크롤이 곧 온다(메시지로 이동 · 안 읽은 곳으로 이동): 기다리지 않고 지금 그리고, 바닥으로 데려가지 않는다. */
  reveal(reason: RevealReason): void;
  /** 관찰을 멈춘다(보이게 하지는 않는다 — 상자가 떠나는 때다). */
  stop(): void;
}

/**
 * @param scroller  가상 목록의 스크롤 상자
 * @param to        들어가며 갈 곳
 * @param onSettled 데려가기가 끝났다(앉음 · 손 · 이동 · 포기). `stop` 으로 떠날 때는 부르지 않는다.
 */
export function revealWhenPlaced(
  scroller: HTMLElement,
  to: EntryDestination,
  { failsafeMs = REVEAL_FAILSAFE_MS, onSettled }: { failsafeMs?: number; onSettled?: () => void } = {}
): EntryReveal {
  let done = false;
  if (scroller.hasAttribute(PLACED_ATTRIBUTE) || typeof ResizeObserver === "undefined") {
    if (!scroller.hasAttribute(PLACED_ATTRIBUTE)) scroller.setAttribute(PLACED_ATTRIBUTE, "bottom");
    onSettled?.();
    return { reveal: () => {}, stop: () => {} };
  }

  const gap = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  /** 줄이 가운데 절반에 걸치거나, 더 밀 데가 없어 그 끝에 다 보인다. */
  const centred = (row: Element): boolean => {
    const box = openBox(scroller);
    const at = row.getBoundingClientRect();
    if (at.height <= 0) return false;
    if (at.top <= box.top + box.height * 0.75 && at.bottom >= box.top + box.height * 0.25) return true;
    if (scroller.scrollTop <= 1) return at.top < box.top + box.height / 2;
    return gap() <= REVEAL_GAP_PX && at.bottom > box.top + box.height / 2;
  };
  const placed = (): RevealReason | null => {
    const index = to.row();
    if (index === null) return "empty";
    const row = scroller.querySelector(`[data-index="${index}"]`);
    if (row === null) return null;
    if (to.kind === "target") return centred(row) ? "target" : null;
    return gap() <= REVEAL_GAP_PX ? "bottom" : null;
  };
  const show = (reason: RevealReason) => {
    // 안전판이 먼저 보였으면 그 까닭을 남긴다.
    if (!scroller.hasAttribute(PLACED_ATTRIBUTE)) scroller.setAttribute(PLACED_ATTRIBUTE, reason);
  };
  const check = () => {
    if (done) return;
    const why = placed();
    // 바닥에서 몇 px 모자라면 목록이 다음 프레임에 메운다(실측: WebKit 2px). 프레임이 온전히 지났는데도 그대로면 그 자리에서 보인다. `seated` 1은 아직 이 프레임이다:
    // 크기 알림은 같은 프레임에서 뒤이어 온다.
    if (why === to.kind) {
      if (why !== "bottom" || gap() <= 1 || seated > 1) show(why);
    } else if (why !== null) reveal(why);
  };
  const onHand = () => reveal("hand");
  // 관찰자가 붙자마자 콜백을 부르는 환경(시험의 가짜 ResizeObserver)에서도 아래 정리가 아직 없는 타이머를 건드리지 않게 먼저 둔다.
  let failsafe = 0;
  let frame = 0;
  let frames = 0;
  /** 안전판의 시간은 지났고, 프레임이 아직 모자라다. */
  let expired = false;
  /** 갈 곳에 앉은 채 지나간 프레임 수. */
  let seated = 0;
  /** 갈 곳이 아닌 채 그대로인 프레임 수와, 그때 견준 자리. */
  let stalled = 0;
  let seenTop = -1;
  let seenHeight = -1;
  let resent = 0;
  // 목록이 멈추면 크기도 구조도 바뀌지 않아 위 관찰자들이 오지 않는다. 프레임마다 본다. 앉자마자 놓지는 않는다: 가상 목록이 위에 새로 그린
  // 줄의 높이 차를 다음 프레임에 메우며 방금 앉은 자리를 되밀 수 있다(실측 12px).
  const watchFrame = () => {
    frames += 1;
    check();
    if (done) return;
    if (expired && frames >= FAILSAFE_FRAMES) show("timeout");
    if (placed() === to.kind) {
      stalled = 0;
      seated += 1;
      if (seated > SEATED_FRAMES) return finish();
    } else {
      seated = 0;
      const still = scroller.scrollTop === seenTop && scroller.scrollHeight === seenHeight;
      stalled = still ? stalled + 1 : 0;
      if (stalled >= STALLED_FRAMES) {
        if (resent >= RESEND_LIMIT) return reveal("timeout");
        resent += 1;
        stalled = 0;
        to.go();
      }
    }
    seenTop = scroller.scrollTop;
    seenHeight = scroller.scrollHeight;
    // 목록은 이 뒤의 프레임 콜백에서 바닥으로 마저 가기도 한다(크기는 그대로라 알림이 없다). 다시 보기 시작한 상자는 이 프레임을 그리기 직전에 반드시 알려 오므로,
    // 닿은 바로 그 프레임에 보인다.
    if ((window as unknown as { __n3NoReobserve?: boolean }).__n3NoReobserve !== true) {
      observer.unobserve(scroller);
      observer.observe(scroller);
    }
    frame = requestAnimationFrame(watchFrame);
  };

  const observer = new ResizeObserver(check);
  const watched = new Set<Element>();
  const watch = () => {
    // 스크롤 상자 · 그 안의 상자 · 줄 목록. 줄 목록은 늦게 붙을 수 있어 구조가 바뀔 때마다 다시 본다(`scrollHold` 와 같은 상자들).
    for (const box of [scroller, scroller.firstElementChild, scroller.querySelector('[data-testid="virtuoso-item-list"]')]) {
      if (box && !watched.has(box)) {
        watched.add(box);
        observer.observe(box);
      }
    }
  };
  const structure = new MutationObserver(() => {
    watch();
    check();
  });
  structure.observe(scroller, { childList: true, subtree: true });
  watch();
  scroller.addEventListener("scroll", check, { passive: true });
  scroller.addEventListener("wheel", onHand, { passive: true });
  scroller.addEventListener("touchmove", onHand, { passive: true });
  scroller.addEventListener("keydown", onHand);
  scroller.addEventListener("pointerdown", onHand, { passive: true });
  // 보이기만 하고 그만두지 않는다: 갈 곳에 앉거나 손 · 이동이 올 때까지 이어 간다.
  const expire = () => {
    check();
    if (done) return;
    if (expired || frames >= FAILSAFE_FRAMES) return show("timeout");
    expired = true;
    failsafe = window.setTimeout(expire, REVEAL_LIMIT_MS - failsafeMs);
  };
  failsafe = window.setTimeout(expire, failsafeMs);

  function stop() {
    done = true;
    window.clearTimeout(failsafe);
    cancelAnimationFrame(frame);
    observer.disconnect();
    structure.disconnect();
    scroller.removeEventListener("scroll", check);
    scroller.removeEventListener("wheel", onHand);
    scroller.removeEventListener("touchmove", onHand);
    scroller.removeEventListener("keydown", onHand);
    scroller.removeEventListener("pointerdown", onHand);
  }
  function reveal(reason: RevealReason) {
    if (done) return;
    show(reason);
    finish();
  }
  function finish() {
    stop();
    onSettled?.();
  }

  // 바닥은 목록이 스스로 따라가지만, 다른 글로는 아무도 데려가지 않는다.
  if (to.kind === "target") to.go();
  watchFrame();
  // 붙이는 사이에 이미 보였으면(관찰자가 곧바로 부름) 그 뒤에 붙인 것까지 걷는다.
  if (done) stop();
  return { reveal, stop };
}
