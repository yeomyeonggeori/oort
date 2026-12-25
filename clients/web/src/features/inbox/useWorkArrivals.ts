import { useEffect, useRef, useState } from "react";
import type { ServerWorkArrival } from "@momo/core/features/inbox/serverInbox";
import { keepArrivalPlaces, mayRelease, workArrivalKey, type ArrivalStand, type HeldArrival } from "@momo/core/features/inbox/workArrivals";
import { acceptAssignmentOf } from "@momo/core/features/projects/steps";
import { useSession } from "@/app/session";
import type { WorkMoves } from "@/features/projects/useWorkSteps";

// 인박스에 선 「나에게 온 업무」의 줄 (#8202, ADR-0236 증보 `#work-arrivals`). 줄은 보이는 동안 자리를 지키고, 여기서 받은 줄은 서버의 답에서 빠진
// 뒤에도 잠깐 남아 「받았어요」를 말한다. 바로 걷으면 방금 누른 자리로 다음 줄이 올라온다. 답이 늦으면 올 때까지 말한다.

/** 받은 줄이 「받았어요」를 말하고 걷히기까지, 적어도. */
export const TAKEN_SAYS_MS = 1300;
/** 걷히는 줄을 쥐고 있는 때. 접힘(`.fold-away`, 사다리의 180)이 이 안에 끝나 있고, 끝난 줄은 높이 0으로 남아 빼도 아무것도 움직이지 않는다. */
export const FOLD_MS = 240;

export interface ArrivalOnScreen extends ArrivalStand {
  /** 방금 여기서 받았다. */
  taken: boolean;
  /** 말을 다 했다. 접히는 중이다. */
  folding: boolean;
}

/**
 * `readAt`은 `rows`가 온 때다. `visible`이 거짓이면 지킨 자리와 처음 본 글을 함께 버린다. 다시 보이면 서버의 차례대로 선다.
 */
export function useWorkArrivals(rows: readonly ServerWorkArrival[], readAt: number, visible: boolean, moves: WorkMoves) {
  const { workspaceId } = useSession();
  const latest = useRef(readAt);
  latest.current = readAt;
  const stood = useRef<ArrivalStand[]>([]);
  const [held, setHeld] = useState<ReadonlyMap<string, HeldArrival>>(new Map());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const running = timers.current;
    return () => running.forEach(clearTimeout);
  }, []);

  const here = new Map(rows.map((row) => [workArrivalKey(row), row] as const));
  const free = new Set([...held].flatMap(([key, mine]) => (mayRelease(mine, here.get(key), readAt) ? [key] : [])));
  const over = [...free].join(" ");
  // 목록에서 빠진 줄은 접힌 뒤에 놓는다(#8126). 남는 줄(되돌아온 업무)은 말만 걷는다.
  const folds = visible && [...free].some((key) => !here.has(key));
  useEffect(() => {
    if (over === "") return;
    const release = () => setHeld((prev) => new Map([...prev].filter(([key]) => !over.split(" ").includes(key))));
    if (!folds) {
      release();
      return;
    }
    const timer = setTimeout(release, FOLD_MS);
    return () => clearTimeout(timer);
  }, [over, folds]);
  const gone = [...held].flatMap(([key, { row }]) => (here.has(key) ? [] : [row]));
  stood.current = visible ? keepArrivalPlaces(stood.current, [...rows, ...gone]) : [];
  const shown = stood.current.map((stand): ArrivalOnScreen => {
    const mine = held.get(stand.key);
    // 받은 뒤 글이 또 바뀌어 다시 온 줄이면 「받았어요」는 옛말이다.
    const same = stand.row.kind !== "joined" && mine !== undefined && mine.row.kind !== "joined" && (stand.row.hasDescription === null || stand.row.textVersion === mine.row.textVersion);
    return { ...stand, taken: mine !== undefined && mine.said !== null && same, folding: free.has(stand.key) && !here.has(stand.key) };
  });

  /** 쥔 줄의 차례가 받은 차례다: 새로 쥐면 끝에 선다. */
  const hold = (key: string, mine: HeldArrival | null) => setHeld((prev) => {
    const next = new Map(prev);
    next.delete(key);
    return mine === null ? next : next.set(key, mine);
  });
  /** 이 줄이 처음 선 때의 글을 받는다. */
  const take = async ({ key, row, firstText }: ArrivalStand) => {
    if (row.kind === "joined" || firstText === null || held.has(key)) return;
    hold(key, { row, said: null, over: false });
    if (!(await moves.run({ number: row.number, projectId: row.projectId }, "take", () => acceptAssignmentOf(workspaceId, row.number, firstText)))) {
      hold(key, null);
      return;
    }
    const mine = { row, said: latest.current, over: false };
    hold(key, mine);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setHeld((prev) => (prev.get(key) === mine ? new Map(prev).set(key, { ...mine, over: true }) : prev));
    }, TAKEN_SAYS_MS);
    timers.current.add(timer);
  };
  /** 마지막으로 받은 업무의 이름. 이어서 둘을 받아도 낭독이 저마다 말한다. */
  const told = [...held.values()].filter((mine) => mine.said !== null).at(-1)?.row;
  return { shown, take, told: told === undefined || told.kind === "joined" ? null : told.title };
}
