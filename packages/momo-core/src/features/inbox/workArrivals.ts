import type { ServerWorkArrival } from "./serverInbox";

// =============================================================================
// 「나에게 온 업무」의 줄 (#8202, ADR-0236 증보 `#work-arrivals` 가7 · 가8). 웹과 폰이 함께 쓰는 순수 판정이다.
//
// - 줄의 열쇠에는 `kind`가 없다. 되돌아온 업무를 받는 순간 줄의 종류가 바뀌어도 같은 줄이라, 자리와 낭독 초점이 그대로다.
// - 선 줄은 자리를 지키고 새 줄은 아래에 붙는다. 서버가 준 차례대로 그리면 「받기」를 누르려는 손 아래로 다른 업무의 「받기」가 내려온다.
// - 줄에서 바로 받는 것은 그 줄이 **처음 선 때의 글**뿐이다. 글이 바뀌었다는 신호가 먼저 오면 판도 새것이라 서버가 거절할 것이 없다.
// =============================================================================

export const workArrivalKey = (row: ServerWorkArrival): string => (row.kind === "joined" ? `project:${row.projectId.toLowerCase()}` : `item:${row.number}`);

/** 화면에 선 줄 하나. */
export interface ArrivalStand {
  key: string;
  row: ServerWorkArrival;
  /** 이 줄이 처음 선 때의 글의 판. 그때 판이 없었으면 null이고, 뒤에 와도 null로 남는다. */
  firstText: string | null;
}

/** 앞의 그리기에서 선 줄(`stood`)에 서버의 새 답을 얹는다. 빠진 줄은 버린다: 다시 서면 새로 선 줄이다. */
export function keepArrivalPlaces(stood: readonly ArrivalStand[], rows: readonly ServerWorkArrival[]): ArrivalStand[] {
  const now = new Map(rows.map((row) => [workArrivalKey(row), row] as const));
  const kept = stood.flatMap((s) => {
    const row = now.get(s.key);
    now.delete(s.key);
    return row === undefined ? [] : [{ ...s, row }];
  });
  return [...kept, ...[...now].map(([key, row]) => ({ key, row, firstText: row.kind === "joined" ? null : row.textVersion }))];
}

/** 받기를 보냈거나 방금 받은 줄. 서버의 답에서 빠진 뒤에도 「받았어요」를 말하는 동안 화면이 쥔다. */
export interface HeldArrival {
  row: ServerWorkArrival;
  /** 받았다는 답을 들었을 때 화면에 있던 목록이 온 때(`dataUpdatedAt`). 보내는 중이면 null이다. */
  said: number | null;
  /** 말할 시간이 지났다. */
  over: boolean;
}

/**
 * 쥔 줄을 놓을 때인가. `now`는 지금 목록의 그 줄이고 `readAt`은 그 목록이 온 때다. 시간만 보고 놓으면, 다시 읽은 답이 늦는 동안 받기 앞의
 * 목록이 드러나 방금 받은 줄에 「받기」가 다시 선다.
 */
export const mayRelease = ({ said, over }: HeldArrival, now: ServerWorkArrival | undefined, readAt: number): boolean =>
  over && said !== null && (now === undefined || now.kind === "joined" || now.hasDescription === null || readAt > said);

/** 받은 업무를 받아 둔 목록에서도 받은 것으로 바꾼다: 맡음은 빠지고, 되돌아옴은 까닭과 함께 남아 받을 것만 없어진다. 인박스로 돌아와도 「받기」가 다시 서지 않고 수도 바로 맞다. */
export const withTaken = <T extends { arrivals: readonly ServerWorkArrival[] }>(waiting: T, numbers: readonly number[]): T => ({
  ...waiting,
  arrivals: waiting.arrivals.flatMap((row) =>
    row.kind === "joined" || !numbers.includes(row.number) ? [row] : row.kind === "returned" ? [{ ...row, hasDescription: null, textVersion: null }] : []),
});

/** 내가 아직 받지 않은 업무인가. 되돌아온 업무도 받지 않았으면 든다. 프로젝트에 들어간 줄과 이미 받은 업무는 답할 것이 없다. */
export const awaitsTake = (row: ServerWorkArrival): row is Exclude<ServerWorkArrival, { kind: "joined" }> => row.kind !== "joined" && row.hasDescription !== null;

/** 이 줄에서 받을 수 있나. `take`는 여기서 바로, `read`는 업무를 열어 읽고, null은 받을 것이 없다. */
export function arrivalTake({ row, firstText }: ArrivalStand): "take" | "read" | null {
  if (!awaitsTake(row)) return null;
  return !row.hasDescription && row.textVersion !== null && row.textVersion === firstText ? "take" : "read";
}
