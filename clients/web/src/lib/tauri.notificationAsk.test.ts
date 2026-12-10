import { afterEach, describe, expect, it, vi } from "vitest";

// #5196: 「창을 닫아도 메뉴 막대에 남아요」 안내는 창이 막 사라진 순간에 뜬다 — OS 알림 권한을 그때 묻지 않는다(`ask: false`).
// 기존 호출(옵션 없음)은 그대로 한 번 묻는다. 둘 다 `notification_*` 명령 이름·인자까지 글자로 잰다.

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./env");
  vi.doUnmock("@tauri-apps/api/core");
});

async function load(permission: "granted" | "denied" | "default") {
  vi.resetModules();
  const call = vi.fn<Invoke>(async (command) => {
    if (command === "notification_permission") return permission;
    // 묻는다면 사용자가 허용한다고 치자: 묻는지 아닌지가 시험의 요점이다.
    if (command === "notification_request_permission") return "granted";
    if (command === "notification_show") return true;
    return undefined;
  });
  vi.doMock("@tauri-apps/api/core", () => ({ invoke: call }));
  vi.doMock("./env", async (original) => ({
    ...(await original<typeof import("./env")>()),
    IS_TAURI: true,
  }));
  const tauri = await import("./tauri");
  const names = () => call.mock.calls.map((c) => c[0]);
  return { tauri, call, names };
}

describe("showNotification 의 권한", () => {
  it("`ask: false`: 결정된 적 없는 권한(default)을 묻지 않고, 보이지도 않는다", async () => {
    const { tauri, names } = await load("default");
    expect(await tauri.showNotification("t", undefined, { ask: false })).toBe(false);
    expect(names()).toEqual(["notification_permission"]);
  });

  it("`ask: false`: 이미 허용이면 보인다", async () => {
    const { tauri, call } = await load("granted");
    expect(await tauri.showNotification("t", undefined, { ask: false })).toBe(true);
    expect(call).toHaveBeenLastCalledWith("notification_show", { title: "t", body: undefined });
  });

  it("옵션이 없으면 예전 그대로다: 결정된 적 없으면 한 번 묻고 허용되면 보인다", async () => {
    const { tauri, names } = await load("default");
    expect(await tauri.showNotification("t")).toBe(true);
    expect(names()).toEqual(["notification_permission", "notification_request_permission", "notification_show"]);
  });
});

// #2684: 셸이 OS의 실제 결정을 알려 준다(허용 안 함 → `denied`, 시스템 설정에서 다시 켜면 `granted`). 그래서 웹은 묻기만 한 번
// 기억하고, 상태는 매번 새로 읽는다.
type Permission = "granted" | "denied" | "default";
type LiveState = { permission: Permission; afterAsk: Permission };

async function loadLive(state: LiveState) {
  vi.resetModules();
  const call = vi.fn<Invoke>(async (command) => {
    if (command === "notification_permission") return state.permission;
    if (command === "notification_request_permission") {
      state.permission = state.afterAsk;
      return state.afterAsk;
    }
    if (command === "notification_show") return true;
    if (command === "notification_settings_open") return undefined;
    return undefined;
  });
  vi.doMock("@tauri-apps/api/core", () => ({ invoke: call }));
  vi.doMock("./env", async (original) => ({
    ...(await original<typeof import("./env")>()),
    IS_TAURI: true,
  }));
  const tauri = await import("./tauri");
  const count = (name: string) => call.mock.calls.filter((c) => c[0] === name).length;
  return { tauri, call, count };
}

describe("권한은 매번 읽고, 묻기는 한 번 (#2684)", () => {
  it("허용 안 함 뒤 시스템 설정에서 다시 켜면, 앱을 다시 열지 않아도 다음 배너가 보인다", async () => {
    const state: LiveState = { permission: "denied", afterAsk: "denied" };
    const { tauri, count } = await loadLive(state);
    expect(await tauri.showNotification("t")).toBe(false);
    state.permission = "granted";
    expect(await tauri.showNotification("t")).toBe(true);
    expect(count("notification_show")).toBe(1);
    // 결정된 상태(denied·granted)는 묻지 않는다.
    expect(count("notification_request_permission")).toBe(0);
  });

  it("켜져 있다가 시스템 설정에서 끄면, 다음 배너를 셸에 보내지 않는다", async () => {
    const state: LiveState = { permission: "granted", afterAsk: "granted" };
    const { tauri, count } = await loadLive(state);
    expect(await tauri.showNotification("t")).toBe(true);
    state.permission = "denied";
    expect(await tauri.showNotification("t")).toBe(false);
    expect(count("notification_show")).toBe(1);
  });

  it("결정 전에 배너 둘이 함께 와도 OS에 한 번만 묻고, 답이 없었으면 그 뒤에도 다시 묻지 않는다", async () => {
    const state: LiveState = { permission: "default", afterAsk: "default" };
    const { tauri, count } = await loadLive(state);
    expect(await Promise.all([tauri.showNotification("a"), tauri.showNotification("b")])).toEqual([false, false]);
    expect(await tauri.showNotification("c")).toBe(false);
    expect(count("notification_request_permission")).toBe(1);
    expect(count("notification_show")).toBe(0);
  });

  it("첫 배너가 물어 허용되면 그 배너가 보인다 — 권한 경고에 쓰이지 않는다", async () => {
    const state: LiveState = { permission: "default", afterAsk: "granted" };
    const { tauri, call } = await loadLive(state);
    expect(await tauri.showNotification("첫 멘션")).toBe(true);
    expect(call.mock.calls.map((c) => c[0])).toEqual([
      "notification_permission",
      "notification_request_permission",
      "notification_show",
    ]);
    expect(call).toHaveBeenLastCalledWith("notification_show", { title: "첫 멘션", body: undefined });
  });

  it("설정의 「알림 켜기」로 이미 물었으면 배너가 OS에 다시 묻지 않는다", async () => {
    const state: LiveState = { permission: "default", afterAsk: "default" };
    const { tauri, count } = await loadLive(state);
    expect(await tauri.requestNotificationPermission()).toBe("default");
    expect(await tauri.showNotification("t")).toBe(false);
    expect(count("notification_request_permission")).toBe(1);
  });
});

describe("openNotificationSettings (#2684)", () => {
  it("셸: 인자 없는 `notification_settings_open` 하나를 부르고 참이다", async () => {
    const { tauri, call } = await loadLive({ permission: "denied", afterAsk: "denied" });
    expect(await tauri.openNotificationSettings()).toBe(true);
    expect(call.mock.calls).toEqual([["notification_settings_open", undefined]]);
  });

  it("명령이 없는 옛 셸·다른 OS: 던지지 않고 거짓이다", async () => {
    vi.resetModules();
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: () => Promise.reject(new Error("notification_settings_open not allowed")),
    }));
    vi.doMock("./env", async (original) => ({
      ...(await original<typeof import("./env")>()),
      IS_TAURI: true,
    }));
    const tauri = await import("./tauri");
    await expect(tauri.openNotificationSettings()).resolves.toBe(false);
  });

  it("브라우저 탭: 거짓이고 셸을 부르지 않는다", async () => {
    vi.resetModules();
    const call = vi.fn();
    vi.doMock("@tauri-apps/api/core", () => ({ invoke: call }));
    vi.doMock("./env", async (original) => ({
      ...(await original<typeof import("./env")>()),
      IS_TAURI: false,
    }));
    const tauri = await import("./tauri");
    expect(await tauri.openNotificationSettings()).toBe(false);
    expect(call).not.toHaveBeenCalled();
  });
});
