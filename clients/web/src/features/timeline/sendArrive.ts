import { useLayoutEffect, type RefObject } from "react";
import { prefersReducedMotion } from "@/app/sidebarPane";
import {
  SEND_ARRIVE_HOLD_SLACK_MS,
  SEND_ARRIVE_MS,
  SEND_ARRIVE_RISE_FACTOR,
  SEND_ARRIVE_RISE_FACTOR_HEAD,
  SEND_ARRIVE_WINDOW_MS,
} from "@/design/motion";

// =============================================================================
// 내 글 등장(ADR-0189 증보 8 S-3, #7006) — 말풍선 꼴의 내 글이 입력창 밑에서 올라와 앉고 말풍선만 살짝 튄다. 값과 모양은
// `motion.ts` · `motion.css`(`[data-send-arrive]`), 여기는 「누가 언제 움직이나」만 진다. 장부의 열쇠는 보낸 글의 `clientMsgId` 다:
//
//   - 보내는 중인 줄(`PendingRow`)이 자기 보낸 시각으로 스스로 시작한다. 보낸 지 `SEND_ARRIVE_WINDOW_MS` 안에 처음 그려질 때만.
//   - 확정된 줄(`MessageRow`)은 스스로 시작하지 않는다. 메아리가 오름 도중에 확정본으로 바뀌면 같은 열쇠로 남은 만큼을 이어 받는다
//     (음수 늦춤): 바뀌는 순간 자리로 뛰거나 처음부터 다시 오르지 않는다.
//   - 시작한 열쇠는 다시 시작하지 않는다. 가상 목록이 줄을 다시 붙여도 · 다시 보내기도 오름이 끝났으면 0번이다.
//   - 동작 줄이기: 시작하지 않는다(처음부터 자리에 선다).
// =============================================================================

/** 기억하는 열쇠 수. 목록은 최근 줄만 다시 붙이므로 오래된 열쇠는 버려도 된다. */
const MAX_KEYS = 256;

const started = new Map<string, number>();

/** 시험 전용: 장부를 비운다. */
export function resetSendArriveLedger(): void {
  started.clear();
}

/**
 * 이 줄의 오름이 이미 몇 ms 지난 자리에서 그려지는지. `null` 이면 움직이지 않는다. 장부에 없는 열쇠는 `selfGrantAtMs`(보낸 시각)가
 * 있고 자격 창 안일 때만 지금 시작한다(0).
 */
export function claimSendArrive(key: string, nowMs: number, selfGrantAtMs?: number): number | null {
  const k = key.toLowerCase();
  const at = started.get(k);
  if (at !== undefined) {
    const elapsed = nowMs - at;
    return elapsed >= 0 && elapsed < SEND_ARRIVE_MS ? elapsed : null;
  }
  if (selfGrantAtMs === undefined || !Number.isFinite(selfGrantAtMs)) return null;
  if (nowMs - selfGrantAtMs > SEND_ARRIVE_WINDOW_MS) return null;
  started.set(k, nowMs);
  while (started.size > MAX_KEYS) {
    const oldest = started.keys().next().value;
    if (oldest === undefined) break;
    started.delete(oldest);
  }
  return 0;
}

/**
 * 줄(`rowRef`, 안에 `[data-row-body]` 와 `.bubble-shape` 가 있는 말풍선 줄)에 등장을 단다. `key` 가 없으면(말풍선 꼴이 아니거나 내 글이
 * 아니면) 아무것도 하지 않는다. 칠하기 전에 표지와 변수를 CSSOM 으로 달고, 오름이 끝나고 여유가 지나면 걷는다.
 */
export function useSendArrive(
  rowRef: RefObject<HTMLElement | null>,
  key: string | undefined,
  selfGrantAtMs?: number,
  head = false
): void {
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (key === undefined || row === null || prefersReducedMotion()) return undefined;
    const offset = claimSendArrive(key, Date.now(), selfGrantAtMs);
    if (offset === null) return undefined;
    row.style.setProperty("--send-arrive-rise", `${(head ? SEND_ARRIVE_RISE_FACTOR_HEAD : SEND_ARRIVE_RISE_FACTOR) * 100}%`);
    row.style.setProperty("--send-arrive-delay", `${-offset}ms`);
    row.setAttribute("data-send-arrive", "");
    const clear = () => {
      row.removeAttribute("data-send-arrive");
      row.style.removeProperty("--send-arrive-rise");
      row.style.removeProperty("--send-arrive-delay");
    };
    const timer = setTimeout(clear, SEND_ARRIVE_MS - offset + SEND_ARRIVE_HOLD_SLACK_MS);
    return () => {
      clearTimeout(timer);
      clear();
    };
  }, [rowRef, key, selfGrantAtMs, head]);
}
