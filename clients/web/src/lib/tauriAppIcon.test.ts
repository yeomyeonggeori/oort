import { afterEach, describe, expect, it, vi } from "vitest";

// #8158: 앱 아이콘을 읽고 바꾸고 만드는 길의 웹 쪽 다리. 화면의 시험은 이 함수들을 가짜로 바꾸므로, 셸과 맞물리는 글자는 여기서만 본다. Rust 쪽 명령 이름과 인자 모양은 `clients/desktop/src-tauri/src/app_icon.rs` 와 한 짝이다. 이름이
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
  return { shell: await import("./tauriAppIcon"), call, core };
}

const refuses: Invoke = () => Promise.reject(new Error("app-icon-unavailable"));

describe("맥 셸", () => {
  it.each([
    ["읽기", "app_icon_read", undefined, "ring"],
    ["앱에 든 것 입기", "app_icon_set", { icon: "ring2" }, "ring2"],
    ["되돌리기", "app_icon_undo", undefined, "night"],
    ["그림으로 만들기", "app_icon_add", { id: "p1", picture: "iVBO" }, "p1"],
  ])("%s: 셸의 명령을 이름과 인자 그대로 부르고, 그때 입은 것을 받는다", async (_name, command, args, worn) => {
    const { shell, call } = await load({ invoke: () => Promise.resolve(worn) });
    const ask: Record<string, () => Promise<string | null>> = {
      app_icon_read: shell.readAppIcon,
      app_icon_set: () => shell.setAppIcon("ring2"),
      app_icon_undo: shell.undoAppIcon,
      app_icon_add: () => shell.addAppIcon("p1", "iVBO"),
    };
    expect(await ask[command]!()).toBe(worn);
    expect(call.mock.calls).toEqual([[command, args]]);
  });

  it("만든 것의 목록은 셸이 준 차례 그대로다", async () => {
    const made = [{ id: "a", picture: "data:image/png;base64,AA==" }, { id: "b", picture: "data:image/png;base64,AQ==" }];
    const { shell, call } = await load({ invoke: () => Promise.resolve(made) });
    expect(await shell.listMadeAppIcons()).toEqual(made);
    expect(call.mock.calls).toEqual([["app_icon_made", undefined]]);
  });

  it("셸이 거절하면 던지지 않는다: 바꾸기도 읽기도 null, 목록은 비어 있다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { shell, call } = await load({ invoke: refuses });
    const answers = [await shell.setAppIcon("light"), await shell.undoAppIcon(), await shell.addAppIcon("p1", "x"), await shell.readAppIcon()];
    expect(answers).toEqual([null, null, null, null]);
    expect(await shell.listMadeAppIcons()).toEqual([]);
    expect(call).toHaveBeenCalledTimes(5);
  });
});

describe("맥 셸이 아닌 곳", () => {
  it.each([
    ["맥의 브라우저 탭", { tauri: false }],
    ["윈도우 셸", { platform: "Win32" }],
  ])("%s: 셸을 부르지 않는다", async (_name, options) => {
    const { shell, call, core } = await load(options);
    expect(await shell.setAppIcon("light")).toBeNull();
    expect(await shell.addAppIcon("p1", "x")).toBeNull();
    expect(await shell.readAppIcon()).toBeNull();
    expect(await shell.listMadeAppIcons()).toEqual([]);
    expect(core).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
});
