// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetHeaderReserveHints,
  headerReserveStorageKey,
  readHeaderHuddleHint,
  readHeaderRoomKindHint,
  writeHeaderHuddleHint,
  writeHeaderRoomKindHint,
} from "./headerReserveStore";

const WS1 = "00000000-0000-7000-8000-000000000001";
const WS2 = "00000000-0000-7000-8000-000000000002";
const SERVER = "https://oort.example.test";
const LEGACY_SESSION_KEY = "momo.web.session.v1";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("headerReserveStore (#6644)", () => {
  it("방 종류와 허들 유무를 워크스페이스별로 기억하고 대소문자를 가리지 않는다", () => {
    expect(readHeaderRoomKindHint(WS1, 1)).toBeNull();
    expect(readHeaderHuddleHint(WS1, 1)).toBeNull();

    writeHeaderRoomKindHint(WS1.toUpperCase(), "dm", 1);
    writeHeaderHuddleHint(WS1, "unconfigured", 1);

    expect(readHeaderRoomKindHint(WS1.toLowerCase(), 1)).toBe("dm");
    expect(readHeaderHuddleHint(WS1.toUpperCase(), 1)).toBe("unconfigured");
    expect(readHeaderRoomKindHint(WS2, 1)).toBeNull();

    writeHeaderRoomKindHint(WS1, "group-dm", 1);
    expect(readHeaderRoomKindHint(WS1, 1)).toBe("group-dm");
    // 방 종류만 바꿔도 허들 기억은 그대로 남는다.
    expect(readHeaderHuddleHint(WS1, 1)).toBe("unconfigured");

    writeHeaderRoomKindHint(WS2, "empty", 1);
    writeHeaderHuddleHint(WS2, "available", 1);
    expect(readHeaderRoomKindHint(WS2, 1)).toBe("empty");
    expect(readHeaderHuddleHint(WS2, 1)).toBe("available");
  });

  it("손상된 JSON이나 알 수 없는 값은 안전하게 무시한다", () => {
    localStorage.setItem(headerReserveStorageKey(1), "{broken-json");
    expect(readHeaderRoomKindHint(WS1, 1)).toBeNull();
    expect(readHeaderHuddleHint(WS1, 1)).toBeNull();

    localStorage.setItem(
      headerReserveStorageKey(1),
      JSON.stringify({ [WS1]: { roomKind: "unknown", huddle: "maybe" } })
    );
    expect(readHeaderRoomKindHint(WS1, 1)).toBeNull();
    expect(readHeaderHuddleHint(WS1, 1)).toBeNull();
  });

  it("계정 슬롯별로 저장이 분리되고, 한 칸을 지워도 다른 칸이나 다른 워크스페이스는 남는다 (ADR-0227 D5)", () => {
    writeHeaderRoomKindHint(WS1, "dm", 1);
    writeHeaderRoomKindHint(WS2, "empty", 1);
    writeHeaderRoomKindHint(WS1, "group-dm", 2);
    writeHeaderHuddleHint(WS1, "unconfigured", 2);

    // 둘째 칸 삭제 → 둘째 칸 키만 제거, 첫 칸은 유지.
    forgetHeaderReserveHints(2, WS1);
    expect(localStorage.getItem(headerReserveStorageKey(2))).toBeNull();
    expect(readHeaderRoomKindHint(WS1, 1)).toBe("dm");
    expect(readHeaderRoomKindHint(WS2, 1)).toBe("empty");

    // 첫 칸의 WS1만 삭제 → WS2는 유지.
    forgetHeaderReserveHints(1, WS1);
    expect(readHeaderRoomKindHint(WS1, 1)).toBeNull();
    expect(readHeaderRoomKindHint(WS2, 1)).toBe("empty");

    // 마지막 WS2까지 지우면 저장소 키 자체를 비운다.
    forgetHeaderReserveHints(1, WS2);
    expect(localStorage.getItem(headerReserveStorageKey(1))).toBeNull();
  });

  it("계정 전환과 로그아웃 때 남의 방 종류 · 허들 기억이 넘어가지 않는다 (ADR-0227 D5)", async () => {
    localStorage.setItem("momo.web.server.v1", SERVER);
    localStorage.setItem(
      LEGACY_SESSION_KEY,
      JSON.stringify({
        refreshToken: "rt-1",
        realtimeWebSocketUrl: "wss://oort.example.test/ws",
        member: { id: "m-1", workspaceId: WS1, kind: "human", displayName: "사용자 하나", handle: "alpha" },
      })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith("/v1/auth/login")
          ? new Response(
              JSON.stringify({
                accessToken: "at-2",
                refreshToken: "rt-2",
                realtimeWebSocketUrl: "wss://oort.example.test/ws",
                // 같은 서버의 다른 워크스페이스(WS2)로 둘째 계정을 추가한다.
                member: { id: "m-2", workspaceId: WS2, kind: "human", displayName: "사용자 둘", handle: "beta" },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            )
          : new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
      )
    );

    vi.resetModules();
    const session = await import("@/lib/session");
    await import("@/lib/coreHost");
    await import("@/app/accountData");
    const store = await import("./headerReserveStore");
    await session.initSessionStore();

    // 첫 계정(칸 1)이 WS1에 1:1 DM · 허들 꺼짐을 기억한다.
    expect(session.getCurrentSlot()).toBe(1);
    store.writeHeaderRoomKindHint(WS1, "dm");
    store.writeHeaderHuddleHint(WS1, "unconfigured");
    expect(store.readHeaderRoomKindHint(WS1)).toBe("dm");
    expect(store.readHeaderHuddleHint(WS1)).toBe("unconfigured");

    // 둘째 계정(칸 2)을 추가해 전환하면 칸 1의 기억(WS1 포함)이 넘어오지 않는다.
    await session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
    expect(session.getCurrentSlot()).toBe(2);
    expect(store.readHeaderRoomKindHint(WS1)).toBeNull();
    expect(store.readHeaderRoomKindHint(WS2)).toBeNull();
    expect(store.readHeaderHuddleHint(WS1)).toBeNull();

    // 둘째 계정이 자기 방 종류를 기억하고 첫 계정으로 돌아가도 서로 섞이지 않는다.
    store.writeHeaderRoomKindHint(WS2, "group-dm");
    store.writeHeaderHuddleHint(WS2, "available");
    session.switchAccount(1);
    expect(store.readHeaderRoomKindHint(WS1)).toBe("dm");
    expect(store.readHeaderHuddleHint(WS1)).toBe("unconfigured");
    expect(store.readHeaderRoomKindHint(WS2)).toBeNull();

    // 둘째 계정 로그아웃: 칸 2 기억만 지워지고 칸 1은 남는다.
    session.forgetAccount(2);
    expect(localStorage.getItem(store.headerReserveStorageKey(2))).toBeNull();
    expect(store.readHeaderRoomKindHint(WS2, 2)).toBeNull();
    expect(store.readHeaderRoomKindHint(WS1, 1)).toBe("dm");

    // 첫 계정 로그아웃: 칸 1 기억도 0이 되어 다음 로그인으로 넘어가지 않는다.
    session.clearSession();
    expect(localStorage.getItem(store.headerReserveStorageKey(1))).toBeNull();
    expect(store.readHeaderRoomKindHint(WS1, 1)).toBeNull();
    expect(store.readHeaderHuddleHint(WS1, 1)).toBeNull();
  }, 15_000);
});
