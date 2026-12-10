import { useLayoutEffect, useRef, useState, type AnimationEvent, type RefObject } from "react";
import { prefersReducedMotion } from "@/app/sidebarPane";
import {
  BIG_EMOJI_ARRIVE_ANIMATION_NAME,
  BIG_EMOJI_ARRIVE_CLASS,
  BIG_EMOJI_ARRIVE_DELAY_MS,
  BIG_EMOJI_RECENT_WINDOW_MS,
} from "@/design/motion";

// =============================================================================
// 큰 이모지의 튐(R-9, #6768) — 한 글에 한 번, 방금 도착한 글에서만.
//
// 줄이 뜨는 도착 움직임(ADR-0179 D3, `conversationEntrance.ts`)과 장부를 나누지 않는다. 그 장부는 내 글을 늘 0으로 보고 「언제」를
// 모른다. 이 장부는 열쇠마다 허락된 때를 들고, 처음 칠해진 프레임에서 그 열쇠를 써 버린다:
//
//   - 남의 글: 실시간 `message.new` 가 도착 움직임을 허락받는 바로 그 자리(`useTimeline` `applyBatch`)에서 허락한다. 대화를 열 때 ·
//     올려 읽을 때 · 다시 맞출 때(REST · 되쏘기)는 허락이 없다.
//   - 내 글(대화 목록): 보내는 중인 줄(`PendingRow`)이 자기 보낸 시각으로 스스로 허락한다. 확정된 줄은 다른 열쇠(글 id)이고
//     허락이 없으므로 교체 때 다시 튀지 않는다. 다시 보내기는 같은 열쇠라 이미 써 버렸다.
//   - 내 글(스레드): 스레드 입력칸은 보내는 중인 줄을 두지 않아서 서버가 돌려준 글 id 로 허락한다.
//   - 써 버린 열쇠는 다시 허락받지 못한다. 가상 목록이 줄을 다시 붙여도 0번이다. 처음 프레임 전에 떨어진 순간 붙음은 쓰지 않은
//     것으로 둔다(`useConversationEntrance` 와 같은 규칙).
//   - 동작 줄이기: 허락하지도 재생하지도 않는다(크게만 보인다).
// =============================================================================

/** 기억하는 열쇠 수. 목록은 최근 줄만 다시 붙이므로 오래된 열쇠는 버려도 된다. */
const MAX_KEYS = 256;

const grants = new Map<string, number>();
const spent = new Set<string>();

const keyOf = (id: string) => id.toLowerCase();

function trim<T>(store: Map<string, T> | Set<string>): void {
  while (store.size > MAX_KEYS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** 이 글(id)이 방금 도착했다. `atMs` 부터 `BIG_EMOJI_RECENT_WINDOW_MS` 안에 처음 그려지면 한 번 튄다. */
export function grantBigEmojiPop(id: string, atMs: number = Date.now()): void {
  if (prefersReducedMotion()) return;
  const key = keyOf(id);
  if (spent.has(key)) return;
  grants.set(key, atMs);
  trim(grants);
}

function eligible(key: string, nowMs: number, selfGrantAtMs: number | undefined): boolean {
  if (spent.has(key)) return false;
  const at = grants.get(key) ?? selfGrantAtMs;
  if (at === undefined || !Number.isFinite(at)) return false;
  return nowMs - at <= BIG_EMOJI_RECENT_WINDOW_MS;
}

/** 시험 전용: 장부를 비운다. */
export function resetBigEmojiPopLedger(): void {
  grants.clear();
  spent.clear();
}

/**
 * 큰 이모지 글자 한 덩어리의 튐. `id` 가 없으면 튀지 않는다. `selfGrantAtMs` 는 보내는 중인 줄이 자기 보낸 시각을 넘기는 자리다.
 * 돌려준 `ref` · `className` · `onAnimationEnd` 를 글자를 싼 `inline-block` 상자에 단다.
 */
export function useBigEmojiPop(
  id: string | undefined,
  selfGrantAtMs?: number
): {
  playing: boolean;
  ref: RefObject<HTMLSpanElement>;
  className: string | undefined;
  onAnimationEnd: (event: AnimationEvent<HTMLElement>) => void;
} {
  const key = id === undefined ? null : keyOf(id);
  const ref = useRef<HTMLSpanElement>(null);
  const [playing, setPlaying] = useState(
    () => key !== null && !prefersReducedMotion() && eligible(key, Date.now(), selfGrantAtMs)
  );

  useLayoutEffect(() => {
    if (!playing || key === null) return;
    // 늦춤은 CSSOM 으로 내려 쓴다(속성 문자열의 인라인 스타일이 아니다). 칠하기 전이라 첫 프레임부터 늦춤이 선다.
    ref.current?.style.setProperty("--motion-delay", `${BIG_EMOJI_ARRIVE_DELAY_MS}ms`);
    const frame = requestAnimationFrame(() => {
      spent.add(key);
      grants.delete(key);
      trim(spent);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, key]);

  const onAnimationEnd = (event: AnimationEvent<HTMLElement>) => {
    if (event.animationName !== BIG_EMOJI_ARRIVE_ANIMATION_NAME) return;
    setPlaying(false);
  };

  return {
    playing,
    ref,
    className: playing ? `${BIG_EMOJI_ARRIVE_CLASS} motion-reduce:animate-none` : undefined,
    onAnimationEnd,
  };
}
