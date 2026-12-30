import { beforeEach, describe, expect, it, vi } from "vitest";
import { isBrowserLost, keepBrowser, outcome } from "./browser-keeper.mjs";

const CLOSED = "locator.waitFor: Target page, context or browser has been closed";

describe("재는 도중 꺼진 브라우저 (#8126)", () => {
  let launched;
  const launch = async () => {
    const browser = { id: launched.length + 1, up: true, isConnected: () => browser.up, close: async () => void (browser.up = false) };
    launched.push(browser);
    return browser;
  };
  beforeEach(() => {
    launched = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("꺼지면 새로 띄워 그 장면을 처음부터 한 번 더 재고, 다음 장면은 그 브라우저를 이어 쓴다", async () => {
    const keeper = keepBrowser(launch, "gate webkit");
    const seen = [];
    const value = await keeper.run("F", async (browser) => {
      seen.push(browser.id);
      if (browser.id === 1) throw new Error(CLOSED);
      return "잼";
    });
    expect([value, seen, keeper.lost]).toEqual(["잼", [1, 2], []]);
    expect(await keeper.run("R", async (browser) => browser.id)).toBe(2);
    expect(launched[0].up).toBe(false);
  });

  it("두 번 다 꺼지면 null 이고 이름이 남는다", async () => {
    const keeper = keepBrowser(launch, "gate webkit");
    const scene = vi.fn(async () => {
      throw new Error(CLOSED);
    });
    expect(await keeper.run("F", scene)).toBeNull();
    expect([scene.mock.calls.length, keeper.lost]).toEqual([2, ["F"]]);
  });

  it.each(["읽던 자리가 5.0px 움직였다", "page.waitForFunction: Timeout 30000ms exceeded."])("단정 실패와 시간 초과는 다시 재지 않는다: %s", async (message) => {
    const keeper = keepBrowser(launch, "gate webkit");
    const scene = vi.fn(async () => {
      throw new Error(message);
    });
    await expect(keeper.run("F", scene)).rejects.toThrow(message);
    expect([scene.mock.calls.length, keeper.lost]).toEqual([1, []]);
    expect(isBrowserLost(new Error(message))).toBe(false);
  });

  it("실패가 있으면 1, 없고 재지 못한 것이 있으면 3, 둘 다 없을 때만 0이다", () => {
    expect(outcome("g", { failures: ["a"], unmeasured: ["b"] })).toBe(1);
    expect(outcome("g", { failures: [], unmeasured: ["b"] })).toBe(3);
    expect(outcome("g", { failures: [], unmeasured: [] })).toBe(0);
  });
});
