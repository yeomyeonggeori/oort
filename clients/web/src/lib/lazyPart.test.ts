import { afterEach, describe, expect, it, vi } from "vitest";
import { createLazyPart, warmOn } from "./lazyPart";

const Part = () => null;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createLazyPart (#8029)", () => {
  it("한 번만 받는다: 미리 받기 · 필요 · 겹친 요청이 한 요청에 합류한다", async () => {
    const load = vi.fn(async () => Part);
    const part = createLazyPart(load);
    void part.preload();
    part.need();
    await settle();
    part.need();
    await part.preload();
    expect(load).toHaveBeenCalledOnce();
    expect(part.getState()).toEqual({ status: "ready", Part });
  });

  it("미리 받기의 실패는 알리지 않고, 필요해지면 다시 받는다", async () => {
    const load = vi.fn(async () => Part).mockRejectedValueOnce(new TypeError("offline"));
    const part = createLazyPart(load);
    await part.preload();
    expect(part.getState().status).toBe("waiting");
    part.need();
    await settle();
    expect(part.getState().status).toBe("ready");
  });

  it("다시 시도: 제자리에서 되면 새 문서로 가지 않는다", async () => {
    const reload = vi.fn(async () => true);
    const load = vi.fn(async () => Part).mockRejectedValueOnce(new TypeError("offline"));
    const part = createLazyPart(load, reload);
    part.need();
    await settle();
    expect(part.getState()).toMatchObject({ status: "failed", busy: false });
    const retrying = part.retry();
    expect(part.getState()).toMatchObject({ status: "failed", busy: true });
    await retrying;
    expect(part.getState().status).toBe("ready");
    expect(reload).not.toHaveBeenCalled();
  });

  it("또 거절되면 새 문서로 간다. 가지 못하면 그 자리에서 다시 누를 수 있다", async () => {
    const reload = vi.fn(async () => false);
    const part = createLazyPart(async () => Promise.reject(new TypeError("refused")), reload);
    part.need();
    await settle();
    await part.retry();
    expect(reload).toHaveBeenCalledOnce();
    expect(part.getState()).toMatchObject({ status: "failed", busy: false });
  });

  it("실패한 자리를 다시 열면 앞 실패를 보이지 않고 새로 받는다", async () => {
    const load = vi.fn(async () => Part).mockRejectedValueOnce(new TypeError("offline"));
    const part = createLazyPart(load);
    part.need();
    await settle();
    part.need();
    expect(part.getState().status).toBe("waiting");
    await settle();
    expect(part.getState().status).toBe("ready");
  });
});

describe("warmOn (#8029)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("마우스가 올라오거나 초점이 오면 받아 두고, 끊겨 있으면 받지 않는다", () => {
    const [first, second] = [{ preload: vi.fn(async () => {}) }, { preload: vi.fn(async () => {}) }];
    const warm = warmOn(first, second);
    vi.stubGlobal("navigator", { onLine: false });
    warm.onPointerEnter();
    warm.onFocus();
    expect(first.preload).not.toHaveBeenCalled();
    vi.stubGlobal("navigator", { onLine: true });
    warm.onPointerEnter();
    warm.onFocus();
    expect(first.preload).toHaveBeenCalledTimes(2);
    expect(second.preload).toHaveBeenCalledTimes(2);
  });
});
