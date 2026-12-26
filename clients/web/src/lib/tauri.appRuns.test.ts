import { afterEach, describe, expect, it, vi } from "vitest";

// #8174: `desktopAppRuns` 는 셸(`app_runs.rs`)의 명령 여덟을 정해진 이름과 인자로만 부르고, 브라우저에서는 셸을 찾지도 않는다.

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./env");
  vi.doUnmock("@tauri-apps/api/core");
});

async function load(tauri: boolean, invoke: Invoke = () => Promise.resolve(null)) {
  vi.resetModules();
  const call = vi.fn<Invoke>(invoke);
  const core = vi.fn(() => ({ invoke: call }));
  vi.doMock("@tauri-apps/api/core", core);
  vi.doMock("./env", async (original) => ({ ...(await original<typeof import("./env")>()), IS_TAURI: tauri }));
  return { shell: (await import("./tauri")).desktopAppRuns, call, core };
}

describe("desktopAppRuns (#8174)", () => {
  it("브라우저 탭은 세지 않는다고 답하고 셸을 찾지 않는다", async () => {
    const { shell, core } = await load(false);
    expect(await shell.read()).toEqual({ counts: false, on: false });
    expect(core).not.toHaveBeenCalled();
  });

  it("맥이 아닌 셸은 권한이 없어 거절하고, 그것은 세지 않는다는 답이다", async () => {
    const { shell } = await load(true, () => Promise.reject(new Error("not allowed")));
    expect(await shell.read()).toEqual({ counts: false, on: false });
  });

  it("셸의 답을 그대로 읽고, 다른 꼴로 답하면 세지 않는 것이다", async () => {
    // 이 값은 화면이 그려지는 동안 읽힌다. 모르는 답을 그대로 넘기면 카드 하나 때문에 앱 전체가 하얘진다.
    for (const said of [{ counts: true, on: true }, { counts: true, on: false }, { counts: false, on: false }]) {
      expect(await (await load(true, () => Promise.resolve(said))).shell.read()).toEqual(said);
    }
    for (const said of [null, undefined, "on", {}, { counts: "yes", on: 1 }]) {
      expect(await (await load(true, () => Promise.resolve(said))).shell.read()).toEqual({ counts: false, on: false });
    }
  });

  it("맥 셸에는 이 이름과 이 인자로 간다", async () => {
    const { shell, call } = await load(true);
    const line = { day: "2026-12-24", appVersion: "0.1.52", build: "0.1.52", sessions: 1, crashed: 0, endedUnknown: 0, screenLost: 0 };
    await shell.read();
    await shell.setOn(false);
    await shell.openServer(null);
    await shell.forgetServer("a");
    await shell.dropUnsent("a");
    await shell.unsent("a");
    await shell.seal("a", "b", [line]);
    await shell.keepPending("b", [], 5);
    expect(call.mock.calls).toEqual([
      ["app_runs_switch", undefined],
      ["app_runs_set_on", { on: false }],
      ["app_runs_open_server", { server: null }],
      ["app_runs_forget_server", { server: "a" }],
      ["app_runs_drop_unsent", { server: "a" }],
      ["app_runs_unsent", { server: "a" }],
      ["app_runs_seal", { server: "a", batch: "b", lines: [line] }],
      ["app_runs_keep_pending", { batch: "b", lines: [], notBefore: 5 }],
    ]);
  });

  it("끄기를 적지 못한 것은 숨기지 않는다", async () => {
    const { shell } = await load(true, () => Promise.reject("app-runs-write-failed"));
    await expect(shell.setOn(false)).rejects.toBe("app-runs-write-failed");
  });
});
