import { describe, expect, it } from "vitest";
import type { ServerWorkArrival } from "./serverInbox";
import { arrivalTake, keepArrivalPlaces, mayRelease, withTaken, workArrivalKey } from "./workArrivals";

const from = { projectId: "P", projectName: "겨울 꾸러미", byMemberId: "m" };
const given = (number: number, textVersion: string | null = "v1", hasDescription = textVersion === null): ServerWorkArrival =>
  ({ ...from, kind: "assigned", number, title: `업무 ${number}`, hasDescription, textVersion });
const back = (number: number, extra: { hasDescription?: boolean; textVersion?: string } = {}): ServerWorkArrival =>
  ({ ...from, kind: "returned", number, title: `업무 ${number}`, reason: "글이 길어요", hasDescription: extra.hasDescription ?? null, textVersion: extra.textVersion ?? null });
const joined: ServerWorkArrival = { ...from, kind: "joined" };
const keys = (stood: ReturnType<typeof keepArrivalPlaces>) => stood.map((s) => s.key);

describe("나에게 온 업무의 줄 (#8202)", () => {
  it("선 줄은 자리를 지키고 새 줄은 아래에 붙는다. 서버의 차례가 뒤집혀도 그대로다", () => {
    const first = keepArrivalPlaces([], [given(1), joined]);
    expect(keys(first)).toEqual(["item:1", "project:p"]);
    expect(keys(keepArrivalPlaces(first, [given(2), given(1), joined]))).toEqual(["item:1", "project:p", "item:2"]);
    // 떠났다 다시 열면 서버의 차례대로다.
    expect(keys(keepArrivalPlaces([], [given(2), given(1), joined]))).toEqual(["item:2", "item:1", "project:p"]);
  });

  it("받아서 되돌아옴으로 바뀐 줄은 같은 줄이다", () => {
    const stood = keepArrivalPlaces([], [given(1), given(2)]);
    const after = keepArrivalPlaces(stood, [given(2), back(1)]);
    expect(keys(after)).toEqual(["item:1", "item:2"]);
    expect(after[0]!.row.kind).toBe("returned");
    expect(workArrivalKey(given(1))).toBe(workArrivalKey(back(1)));
  });

  it("줄에서 바로 받는 것은 처음 선 때의 글뿐이다", () => {
    const [stand] = keepArrivalPlaces([], [given(1)]);
    expect(arrivalTake(stand!)).toBe("take");
    // 신호로 바뀐 글이 먼저 왔다. 새 판이 함께 와도 받지 않고 열어 읽는다. 옛 판이 돌아와야 다시 받는다.
    const [changed] = keepArrivalPlaces([stand!], [given(1, "v2")]);
    expect(arrivalTake(changed!)).toBe("read");
    expect(arrivalTake(keepArrivalPlaces([changed!], [given(1, "v3")])[0]!)).toBe("read");
  });

  it("처음에 판이 없던 줄은 뒤에 판이 와도 열어 읽는다: 설명이 있던 맡음과, 이미 받았던 되돌아옴", () => {
    for (const before of [given(1, null), back(1)]) {
      const stood = keepArrivalPlaces([], [before]);
      expect(arrivalTake(keepArrivalPlaces(stood, [given(1, "v2")])[0]!)).toBe("read");
      expect(arrivalTake(keepArrivalPlaces(stood, [back(1, { hasDescription: false, textVersion: "v2" })])[0]!)).toBe("read");
    }
  });

  it("되돌아온 줄도 아직 받지 않았으면 받고, 이미 받은 것과 들어감은 받을 것이 없다", () => {
    const take = (row: ServerWorkArrival) => arrivalTake(keepArrivalPlaces([], [row])[0]!);
    expect(take(back(1, { hasDescription: false, textVersion: "v1" }))).toBe("take");
    expect(take(back(1, { hasDescription: true }))).toBe("read");
    expect([take(back(1)), take(joined)]).toEqual([null, null]);
    // 설명이 있다는데 판이 함께 왔으면 어긋난 답이다. 보이지 않은 글을 받지 않는다.
    expect(take(given(1, "v1", true))).toBe("read");
  });

  it("받은 줄은 말할 시간이 지나고, 목록에서 빠졌거나 받을 것이 없어졌거나 받은 뒤의 답이 왔을 때 놓는다", () => {
    const mine = { row: given(1), said: 100, over: true };
    expect(mayRelease(mine, given(1), 100)).toBe(false);
    expect(mayRelease(mine, given(1), 101)).toBe(true);
    expect([mayRelease(mine, undefined, 100), mayRelease(mine, back(1), 100)]).toEqual([true, true]);
    for (const held of [{ ...mine, over: false }, { ...mine, said: null }]) expect(mayRelease(held, undefined, 101)).toBe(false);
  });

  it("받은 업무는 받아 둔 목록에서도 맡음이면 빠지고, 되돌아옴이면 까닭과 함께 남아 받을 것만 없어진다", () => {
    const waiting = { confirmations: [], arrivals: [given(1), back(2, { hasDescription: false, textVersion: "v1" }), given(3), joined] };
    expect(withTaken(waiting, [1, 2])).toEqual({ confirmations: [], arrivals: [back(2), given(3), joined] });
  });

  it("빠졌다 다시 선 줄은 새로 선 줄이라 그때의 글을 받는다", () => {
    const gone = keepArrivalPlaces(keepArrivalPlaces([], [given(1), given(2)]), [given(2)]);
    expect(keys(gone)).toEqual(["item:2"]);
    const again = keepArrivalPlaces(gone, [given(1, "v2"), given(2)]);
    expect(keys(again)).toEqual(["item:2", "item:1"]);
    expect(arrivalTake(again[1]!)).toBe("take");
  });
});
