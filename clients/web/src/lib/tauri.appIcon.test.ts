import { afterEach, describe, expect, it, vi } from "vitest";

// #8158: 앱 아이콘을 읽고(`readAppIcon`) 바꾸는(`setAppIcon`) 길의 웹 쪽 다리. 설정 카드의 시험은 이 두 함수를 가짜로 바꾸므로, 셸과
// 맞물리는 글자는 여기서만 본다. Rust 쪽 명령 이름과 인자 모양은 `clients/desktop/src-tauri/src/app_icon.rs` 와 한 짝이다. 이름이
// 어긋나면 앱 안에서만 조용히 죽으므로 문자 그대로 적는다.

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./env");
  vi.doUnmock("@tauri-apps/api/core");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function load(options: { tauri?: boolean; platform?: string; invoke?: Invoke } = {}) {
  vi.resetModules();
  vi.stubGlobal("navigator", { platform: options.platform ?? "MacIntel", userAgent: "" });
  const call = vi.fn<Invoke>(options.invoke ?? (() => Promise.resolve("ring")));
  const core = vi.fn(() => ({ invoke: call }));
  vi.doMock("@tauri-apps/api/core", core);
  vi.doMock("./env", async (original) => ({
    ...(await original<typeof import("./env")>()),
    IS_TAURI: options.tauri ?? true,
  }));
  return { tauri: await import("./tauri"), call, core };
}

const refuses: Invoke = () => Promise.reject(new Error("app-icon-unavailable"));

describe("맥 셸", () => {
  it("`app_icon_read` 를 인자 없이 부르고 셸이 답한 이름을 그대로 준다", async () => {
    const { tauri, call } = await load();
    expect(await tauri.readAppIcon()).toBe("ring");
    expect(call.mock.calls).toEqual([["app_icon_read", undefined]]);
  });

  it("`app_icon_set` 에 `{ icon }` 하나를 보내고 셸이 답하면 참이다", async () => {
    const { tauri, call } = await load();
    expect(await tauri.setAppIcon("ring2")).toBe(true);
    expect(call.mock.calls).toEqual([["app_icon_set", { icon: "ring2" }]]);
  });

  it("셸이 거절하면 던지지 않는다: 바꾸기는 거짓, 읽기는 null", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { tauri, call } = await load({ invoke: refuses });
    expect(await tauri.setAppIcon("light")).toBe(false);
    expect(await tauri.readAppIcon()).toBeNull();
    expect(call).toHaveBeenCalledTimes(2);
  });
});

describe("맥 셸이 아닌 곳", () => {
  it.each([
    ["맥의 브라우저 탭", { tauri: false }],
    ["윈도우 셸", { platform: "Win32" }],
  ])("%s: 거짓과 null이고 셸을 부르지 않는다", async (_name, options) => {
    const { tauri, call, core } = await load(options);
    expect(await tauri.setAppIcon("light")).toBe(false);
    expect(await tauri.readAppIcon()).toBeNull();
    expect(core).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
});
