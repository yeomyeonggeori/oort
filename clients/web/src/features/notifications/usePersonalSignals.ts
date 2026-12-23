import { useEffect, useRef } from "react";
import { ApiError, fetchMessages } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import type { MessageNewEvent } from "@momo/core/lib/realtimeEvents";
import {
  admitThreadBanner,
  EMPTY_THREAD_BANNER_LEDGER,
} from "@momo/core/features/notifications/model";
import {
  asCreatedSignal,
  signalledMessage,
  type CreatedSignal,
} from "@momo/core/features/notifications/personalSignal";
import type { RealtimeHandle } from "@/lib/realtime";

// =============================================================================
// 개인 통로의 신호 → 그 글 하나를 읽기 → 방에서 온 글과 같은 길로 (#8126, ADR-0206 D17).
//
// 글 하나가 받는 사람 수만큼의 읽기가 되므로 **읽기 전에** 거른다. 거르는 규칙은 부르는 쪽(`wanted`)과 여기의 셋이다: 방마다 60초에 6건(스레드
// 배너의 상한과 같은 셈), 한 앱이 동시에 넷, 첫 읽기의 무작위 늦춤. 늦춤은 방 구독의 같은 글이 먼저 닿을 틈이기도 하다. 상한을 넘은 신호는 읽지도
// 띄우지도 않는다: 스레드 배너와 같고, 안 읽음과 받은함에는 그대로 남는다.
//
// 읽지 못했으면 배너도 없다. 거절은 버리고, 닿지 못한 것(503 · 시간 초과)만 한 번 더 읽는다.
// =============================================================================

/** 첫 읽기 앞의 무작위 늦춤의 끝(ADR-0199 증보 4 N3-4). */
export const SIGNAL_JITTER_MS = 300;
/** 한 앱이 동시에 읽는 글의 수. */
export const SIGNAL_READS_AT_ONCE = 4;
/** 닿지 못한 읽기를 한 번 더 하기까지. */
export const SIGNAL_RETRY_MS = 2_000;

function unreached(error: unknown): boolean {
  return error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
}

interface Input {
  realtime: RealtimeHandle | null | undefined;
  workspaceId: string;
  selfId: string;
  enabled: boolean;
  /** 이 신호를 읽어 볼까. 올 때와 읽기 직전에 묻는다. */
  wanted: (signal: CreatedSignal) => boolean;
  onMessage: (event: MessageNewEvent) => void;
}

export function usePersonalSignals(input: Input): void {
  const { realtime, workspaceId, selfId, enabled } = input;
  const latest = useRef(input);
  latest.current = input;

  useEffect(() => {
    if (!enabled || !realtime?.subscribePersonal) return;
    let live = true;
    let reading = 0;
    let ledger = EMPTY_THREAD_BANNER_LEDGER;
    const waiting: { signal: CreatedSignal; again: boolean }[] = [];
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const later = (signal: CreatedSignal, again: boolean, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        waiting.push({ signal, again });
        drain();
      }, ms);
      timers.add(timer);
    };

    const read = async (signal: CreatedSignal, again: boolean) => {
      try {
        const page = await fetchMessages(workspaceId, signal.channelId.toLowerCase(), {
          after: signal.seq - 1,
          limit: 1,
        });
        const event = live ? signalledMessage(signal, page.messages) : null;
        if (event !== null) latest.current.onMessage(event);
      } catch (error) {
        if (live && !again && unreached(error)) later(signal, true, SIGNAL_RETRY_MS);
      } finally {
        reading -= 1;
        drain();
      }
    };

    function drain(): void {
      while (live && reading < SIGNAL_READS_AT_ONCE) {
        const next = waiting.shift();
        if (next === undefined) return;
        if (!latest.current.wanted(next.signal)) continue;
        if (!next.again) {
          const verdict = admitThreadBanner(ledger, next.signal.channelId, Date.now());
          ledger = verdict.ledger;
          if (!verdict.admitted) continue;
        }
        reading += 1;
        void read(next.signal, next.again);
      }
    }

    const stop = realtime.subscribePersonal(selfId, {
      onFrame: (frame) => {
        const signal = asCreatedSignal(frame);
        if (signal !== null && latest.current.wanted(signal)) {
          later(signal, false, Math.random() * SIGNAL_JITTER_MS);
        }
      },
      // 놓친 신호는 되찾지 않는다: 지난 글은 받은함의 몫이다.
      onResync: () => undefined,
    });
    return () => {
      live = false;
      stop();
      for (const timer of timers) clearTimeout(timer);
    };
  }, [realtime, workspaceId, selfId, enabled]);
}
