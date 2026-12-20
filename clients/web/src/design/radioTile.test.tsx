// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RadioTile, type RadioTileProps } from "./ui/radio-tile";

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(props: Partial<Omit<RadioTileProps, "children">> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onSelect = vi.fn();
  const onKeyDown = vi.fn();
  act(() =>
    root?.render(
      <RadioTile
        name="sample-group"
        value="pill"
        checked={false}
        onSelect={onSelect}
        onKeyDown={onKeyDown}
        inputTestId="tile-input"
        data-testid="tile-label"
        {...props}
      >
        <span>알약</span>
      </RadioTile>
    )
  );
  return {
    label: host.querySelector<HTMLLabelElement>('[data-testid="tile-label"]')!,
    input: host.querySelector<HTMLInputElement>('[data-testid="tile-input"]')!,
    onSelect,
    onKeyDown,
  };
}

describe("RadioTile", () => {
  it("radio-cover · press 라벨과 peer 라디오 입력으로 렌더하고 선택 상태를 data-selected로 말한다", () => {
    const unselected = mount({ checked: false });
    expect(unselected.label.className).toContain("radio-cover");
    expect(unselected.label.className).toContain("press");
    expect(unselected.label.hasAttribute("data-selected")).toBe(false);
    expect(unselected.input.type).toBe("radio");
    expect(unselected.input.className).toContain("peer");
    expect(unselected.input.checked).toBe(false);

    const selected = mount({ checked: true });
    expect(selected.label.hasAttribute("data-selected")).toBe(true);
    expect(selected.input.checked).toBe(true);
  });

  it("클릭과 키 입력을 onSelect · onKeyDown으로 전달한다", () => {
    const { input, onSelect, onKeyDown } = mount({ checked: false });
    act(() => input.click());
    expect(onSelect).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("disabled면 입력이 잠기고 aria-disabled를 세운다", () => {
    const { label, input, onSelect } = mount({ disabled: true });
    expect(label.getAttribute("aria-disabled")).toBe("true");
    expect(input.disabled).toBe(true);
    act(() => input.click());
    expect(onSelect).not.toHaveBeenCalled();
  });
});
