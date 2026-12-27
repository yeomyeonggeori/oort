import { useEffect, useSyncExternalStore } from "react";

/** 화면에 선 줄이 가리키는 run을 센다: 같은 run의 줄이 두 표면에 서도 마지막 줄이 내려갈 때만 빠져요. */
function tally() {
  const counts = new Map<string, number>();
  let runs: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const snapshot = () => runs;
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const add = (key: string, by: number) => {
    const next = (counts.get(key) ?? 0) + by;
    if (next > 0) counts.set(key, next); else counts.delete(key);
    runs = new Set(counts.keys());
    for (const listener of listeners) listener();
  };
  return { snapshot, subscribe, add };
}
const visible = tally();
const spoken = tally();

function useStanding({ add }: ReturnType<typeof tally>, runId: string | null) {
  useEffect(() => {
    if (runId === null) return;
    const key = runId.toLowerCase();
    add(key, 1);
    return () => add(key, -1);
  }, [add, runId]);
}

/** 이 run의 줄이 글 아래에 서 있는 동안 입력창 위 줄은 그 일을 말하지 않아요. */
export const useVisibleThoughtRun = (runId: string) => useStanding(visible, runId);
export const useVisibleThoughtRuns = (): ReadonlySet<string> => useSyncExternalStore(visible.subscribe, visible.snapshot, visible.snapshot);

/** 이 run의 진행을 소리 내어 읽는 줄이 서 있어요(스레드 판). 그동안 1:1의 입력창 위 줄은 낭독을 되풀이하지 않아요(#8126). */
export const useSpokenThoughtRun = (runId: string | null) => useStanding(spoken, runId);
export const useSpokenThoughtRuns = (): ReadonlySet<string> => useSyncExternalStore(spoken.subscribe, spoken.snapshot, spoken.snapshot);
