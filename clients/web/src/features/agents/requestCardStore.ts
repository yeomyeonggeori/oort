import { createContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { AgentRunProgress } from "@momo/core/lib/api";
import type { ChannelAsk } from "@momo/core/features/approvals/channelAsks";
import { nextUncollectedDeadlineMs } from "@momo/core/features/agents/runException";
import { requestCardStands } from "@momo/core/features/agents/requestCard";
import { useRerenderAt } from "./useRerenderAt";

// =============================================================================
// 부른 글 아래 한 장(#8075)의 두 기억. 행 state가 아니라 여기 두는 것은 가상 목록이 행을 내렸다 올리기 때문이다.
//
//   선 장    한 번 선 장은 이 앱이 떠 있는 동안 내려가지 않는다: 「아직 받지 않았어요」로 섰다가 가져가면 신호가 하나도 없는
//            run이 되는데, 그때 장을 걷으면 대화가 장 높이만큼 움직인다.
//   보이는 장  화면에 **다 보이는** 장의 run과, 에이전트와의 1:1에서 다 보이는 승인 카드의 승인(#8126)은 입력창 위 줄이 비켜 준다. 모르면(판정 전 ·
//            판정할 수 없는 환경) 보이지 않는 것이다: 답할 자리가 둘 다 사라지지 않는다.
// =============================================================================

/** 이 대화의 물음들(`RequestCardAsksProvider`). 없는 자리에서는 장이 진행의 `bundle`만 읽는다. */
export const RequestCardAsks = createContext<readonly ChannelAsk[]>([]);

function runIdSet() {
  let ids: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const emit = (next: ReadonlySet<string>) => {
    ids = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    snapshot: () => ids,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    add(id: string) {
      const key = id.toLowerCase();
      if (!ids.has(key)) emit(new Set([...ids, key]));
    },
    delete(id: string) {
      const key = id.toLowerCase();
      if (ids.has(key)) emit(new Set([...ids].filter((other) => other !== key)));
    },
    clear: () => emit(new Set()),
  };
}

const stood = runIdSet();
const visible = runIdSet();

/** 이 run의 장을 세우고 그대로 둔다. */
export const standRequestCard = stood.add;

export function setRequestCardVisible(id: string, shown: boolean): void {
  if (shown) visible.add(id);
  else visible.delete(id);
}

/** 다 보이는 장의 run id와 승인 카드의 승인 id(소문자). */
export function useVisibleRequestCards(): ReadonlySet<string> {
  return useSyncExternalStore(visible.subscribe, visible.snapshot, visible.snapshot);
}

const NONE: ReadonlySet<string> = new Set();

/** 이 대화에서 장이 서는 run들(소문자 id). 타임라인이 한 번 셈해 행에 내려준다. */
export function useStandingRequestCards(runs: readonly AgentRunProgress[], enabled: boolean): ReadonlySet<string> {
  const kept = useSyncExternalStore(stood.subscribe, stood.snapshot, stood.snapshot);
  const nowMs = useRerenderAt(enabled ? nextUncollectedDeadlineMs(runs, Date.now()) : null);
  const key = enabled
    ? runs.filter((run) => kept.has(run.id.toLowerCase()) || requestCardStands(run, nowMs)).map((run) => run.id.toLowerCase()).join()
    : "";
  useEffect(() => {
    if (key !== "") for (const id of key.split(",")) stood.add(id);
  }, [key]);
  return useMemo(() => (key === "" ? NONE : new Set(key.split(","))), [key]);
}

/** 시험 전용. */
export function resetRequestCardsForTest(): void {
  stood.clear();
  visible.clear();
}
