// @vitest-environment jsdom
// 고르는 창에서 깨지기 쉬운 셋 (#8146): 한글을 짓는 동안의 Enter(두 엔진의 차례), 못 고르는 줄, 첫소리와 덜 친 글자.

import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Picker, type PickerItem } from "./ui/picker";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = () => undefined;
});
afterEach(cleanup);

const ITEMS: PickerItem[] = [
  { id: "doyun", label: "도윤", group: "비어 있어요", digit: 1 },
  { id: "dodam", label: "도담", group: "일하고 있어요", digit: 2 },
  { id: "garam", label: "가람", group: "일하고 있어요" },
  { id: "codex", label: "코덱스", group: "지금은 못 맡겨요", locked: "맥 앱이 꺼져 있어요" },
  { id: "geul", label: "글샘", group: "지금은 못 맡겨요", locked: "이 프로젝트에 없어요", unlock: "넣고 맡기기" },
];

function open(props: { items?: PickerItem[]; value?: string[]; multiple?: boolean } = {}) {
  const onPick = vi.fn();
  function Host() {
    const [items] = useState(props.items ?? ITEMS);
    return <Picker label="맡길 에이전트" items={items} value={props.value ?? []} multiple={props.multiple} onPick={onPick} trigger={<button type="button">열기</button>} />;
  }
  render(<Host />);
  fireEvent.click(screen.getByText("열기"));
  return { onPick, input: screen.getByRole("combobox") as HTMLInputElement };
}
const names = () => screen.queryAllByRole("option").map((row) => row.getAttribute("data-value"));
const active = (input: HTMLElement) => document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.getAttribute("data-value");
const key = (input: HTMLElement, name: string, init: object = {}) => fireEvent.keyDown(input, { key: name, ...init });

it("한글을 확정하는 Enter는 고르지 않고, 그다음 Enter가 고른다 (크로미엄 · WebKit의 차례)", () => {
  const { onPick, input } = open();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "도" } });
  key(input, "Enter", { isComposing: true, keyCode: 229 });
  fireEvent.compositionEnd(input);
  fireEvent.keyUp(input, { key: "Enter" });
  expect(onPick).not.toHaveBeenCalled();

  // WebKit(맥 앱): 조합이 끝난 뒤 표시 없는 Enter가 온다.
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "도다" } });
  fireEvent.compositionEnd(input);
  key(input, "Enter");
  fireEvent.keyUp(input, { key: "Enter" });
  expect(onPick).not.toHaveBeenCalled();

  key(input, "Enter");
  expect(onPick.mock.calls).toEqual([["dodam"]]);
});

it("조합 중의 Esc는 창을 닫지 않는다", async () => {
  const { input } = open();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "ㄷ" } });
  key(input, "Escape", { isComposing: true, keyCode: 229 });
  fireEvent.compositionEnd(input);
  fireEvent.keyUp(input, { key: "Escape" });
  expect(screen.queryByRole("combobox")).not.toBeNull();
  key(input, "Escape");
  await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
});

it("화살표는 못 고르는 줄에도 닿고, 까닭이 그 줄의 글로 읽히며, 고르지 않는다", () => {
  const { onPick, input } = open();
  expect(active(input)).toBe("doyun");
  key(input, "End");
  key(input, "ArrowDown");
  expect(active(input)).toBe("geul");
  key(input, "ArrowUp");
  expect(active(input)).toBe("codex");
  const row = document.getElementById(input.getAttribute("aria-activedescendant")!)!;
  expect(row.getAttribute("aria-disabled")).toBe("true");
  expect(row.textContent).toContain("맥 앱이 꺼져 있어요");
  key(input, "Enter");
  expect(onPick).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toBe("코덱스, 맥 앱이 꺼져 있어요");
  // 그 자리에서 풀 수 있는 줄은 고른다.
  key(input, "End");
  key(input, "Enter");
  expect(onPick.mock.calls).toEqual([["geul"]]);
});

it("첫소리와 덜 친 글자로 걸러지고, 찾는 동안에는 숫자가 글자다", () => {
  const { onPick, input } = open();
  const type = (value: string) => fireEvent.change(input, { target: { value } });
  type("ㄷ");
  expect(names()).toEqual(["doyun", "dodam"]);
  type("ㄷㄷ");
  expect(names()).toEqual(["dodam"]);
  type("도ㄷ");
  expect(names()).toEqual(["dodam"]);
  type("가라");
  expect(names()).toEqual(["garam"]);
  // 입력기가 두 첫소리를 한 글자로 붙여도(ㄱㅅ → ㄳ) 같은 줄이다.
  type("ㄳ");
  expect(names()).toEqual(["geul"]);
  key(input, "2");
  expect(onPick).not.toHaveBeenCalled();
  type("");
  key(input, "2");
  expect(onPick.mock.calls).toEqual([["dodam"]]);
});
