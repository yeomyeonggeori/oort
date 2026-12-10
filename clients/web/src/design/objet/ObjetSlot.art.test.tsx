// @vitest-environment jsdom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * 오브제 자리 (#6726): 그림이 들어오면 화면 코드를 고치지 않고 선다.
 *
 * 그림 목록과 코어 표를 이 파일 안에서만 바꿔(그림 실은 칸을 흉내 낸다) 같은 `<ObjetSlot name size />`가
 * 그림을 세우는지 잰다. 빨강이 되는 경우: 자리가 목록을 보지 않거나, 표가 거짓인데도 그림을 세우거나,
 * 그림 층이 절대 위치가 아니거나.
 */

vi.mock("@momo/core/design/objets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/design/objets")>();
  // #6727 부터 실제 표는 스무 이름이 모두 참이라, 「표가 거짓」 갈래(bell)는 여기서 거짓으로 둔다.
  const table: Record<string, boolean> = { ...actual.OBJET_TABLE, orbit: true, flag: true, bell: false };
  return { ...actual, objetHasArt: (name: string) => table[name] === true };
});

vi.mock("./objetArt", () => ({
  OBJET_ART: {
    orbit: () => createElement("i", { "data-art": "orbit" }),
    // 표는 false 인데 목록에만 있는 그림: 세우지 않는다.
    bell: () => createElement("i", { "data-art": "bell" }),
  },
}));

const { ObjetSlot } = await import("./ObjetSlot");

function render(name: "orbit" | "flag" | "bell") {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(ObjetSlot, { name, size: "large" }));
  return host.firstElementChild as HTMLElement;
}

describe("오브제 자리 — 그림이 들어온 뒤", () => {
  it("표가 참이고 목록에 그림이 있으면 그림 층에 그림이 선다", () => {
    const slot = render("orbit");
    expect(slot.getAttribute("data-objet-art")).toBe("on");
    const layer = slot.firstElementChild as HTMLElement;
    expect(layer.className.split(/\s+/)).toEqual(expect.arrayContaining(["absolute", "inset-0"]));
    expect(layer.querySelector("[data-art=orbit]")).not.toBeNull();
    expect(slot.getAttribute("aria-hidden")).toBe("true");
  });

  it("표가 참이어도 목록에 그림이 없으면 빈 자리다", () => {
    const slot = render("flag");
    expect(slot.getAttribute("data-objet-art")).toBe("off");
    expect(slot.childElementCount).toBe(0);
  });

  it("목록에 그림이 있어도 표가 거짓이면 빈 자리다", () => {
    const slot = render("bell");
    expect(slot.getAttribute("data-objet-art")).toBe("off");
    expect(slot.childElementCount).toBe(0);
  });
});
