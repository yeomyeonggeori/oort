// @vitest-environment jsdom
import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARRIVAL_GUARD_MS, useMovedGuard } from "./arrivalGuard";

// 줄이 움직인 바로 뒤의 누름 (#8202). jsdom은 자리를 재지 않아서 줄마다의 자리와 바깥 틀의 알림을 손으로 준다. 진짜 자리는 브라우저에서 쟀다.

let shift = 0;
let now = 0;
let framesChanged: (() => void)[] = [];
let watched: Element[] = [];

beforeEach(() => {
  shift = 0;
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  framesChanged = [];
  watched = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(changed: () => void) { framesChanged.push(changed); }
    observe(at: Element) { watched.push(at); }
    disconnect() { watched = []; }
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, shift + 80 * Number(this.getAttribute("data-row") ?? 0), 60, 28);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function List({ onTake, late = false }: { onTake: (row: number) => void; late?: boolean }) {
  const list = useRef<HTMLUListElement>(null);
  const moved = useMovedGuard(list);
  const [open, setOpen] = useState(!late);
  return (
    <main data-testid="frame">
      <button type="button" onClick={() => setOpen(true)}>세우기</button>
      {open ? (
        <ul ref={list} {...moved}>
          {[0, 1].map((row) => <li key={row}><button type="button" data-decision="yes" data-row={row} onClick={() => onTake(row)}>받기 {row}</button></li>)}
        </ul>
      ) : null}
    </main>
  );
}
const press = (name: string) => {
  const at = screen.getByRole("button", { name });
  fireEvent.pointerDown(at);
  fireEvent.click(at, { detail: 1 });
};
const wait = (ms: number) => { now += ms; };

describe("useMovedGuard: 목록 바깥에서 줄이 밀렸을 때", () => {
  it("바깥 틀이 바뀌었다고 알려 오면 1초 동안 누름을 버리고, 지나면 다시 받는다", () => {
    const onTake = vi.fn();
    render(<List onTake={onTake} />);
    wait(ARRIVAL_GUARD_MS + 1);
    expect(watched).toContain(screen.getByTestId("frame"));
    expect(watched).toContain(document.body);
    shift = 80;
    act(() => framesChanged.at(-1)!());
    wait(ARRIVAL_GUARD_MS - 100);
    press("받기 0");
    expect(onTake).not.toHaveBeenCalled();
    wait(101);
    press("받기 0");
    expect(onTake.mock.calls).toEqual([[0]]);
  });

  it("알림이 오기 전의 누름도 버린다: 누를 때 한 번 더 잰다", () => {
    const onTake = vi.fn();
    render(<List onTake={onTake} />);
    wait(ARRIVAL_GUARD_MS + 1);
    shift = 80;
    press("받기 0");
    expect(onTake).not.toHaveBeenCalled();
  });

  it("틀만 바뀌고 줄은 그대로면 막지 않는다", () => {
    const onTake = vi.fn();
    render(<List onTake={onTake} />);
    wait(ARRIVAL_GUARD_MS + 1);
    act(() => framesChanged.at(-1)!());
    press("받기 1");
    expect(onTake.mock.calls).toEqual([[1]]);
  });

  it("비었다가 나중에 선 목록도 그 바깥을 본다", () => {
    render(<List onTake={vi.fn()} late />);
    expect(watched).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "세우기" }));
    expect(watched).toContain(screen.getByTestId("frame"));
  });
});
