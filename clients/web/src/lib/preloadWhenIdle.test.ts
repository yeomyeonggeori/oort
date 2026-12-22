// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preloadWhenIdle } from "./preloadWhenIdle";

const part = () => ({ preload: vi.fn(async () => {}) });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// jsdom에는 `requestIdleCallback`이 없다: 데스크탑 앱(WKWebView)과 같은 대신 길을 잰다.
describe("preloadWhenIdle (#8029)", () => {
  it("여유를 둔 뒤 차례로 하나씩 받는다", async () => {
    const [first, second] = [part(), part()];
    let release!: () => void;
    first.preload.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    preloadWhenIdle([first, second], 2_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(first.preload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.preload).toHaveBeenCalledOnce();
    expect(second.preload).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.preload).toHaveBeenCalledOnce();
  });

  it("브라우저가 한가하다고 알려 주면 그때 받는다", async () => {
    let idle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (work: () => void) => { idle = work; return 1; });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    const only = part();
    preloadWhenIdle([only], 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(only.preload).not.toHaveBeenCalled();
    idle!();
    expect(only.preload).toHaveBeenCalledOnce();
  });

  it.each([
    ["오프라인", () => vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)],
    ["데이터 아끼기", () => Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } })],
  ])("%s이면 받지 않는다", async (_name, arrange) => {
    arrange();
    const only = part();
    preloadWhenIdle([only], 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(only.preload).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, "connection");
  });

  it("멈추면 남은 것을 받지 않는다", async () => {
    const [first, second] = [part(), part()];
    const stop = preloadWhenIdle([first, second], 0);
    await vi.advanceTimersByTimeAsync(300);
    expect(first.preload).toHaveBeenCalledOnce();
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.preload).not.toHaveBeenCalled();
  });
});
