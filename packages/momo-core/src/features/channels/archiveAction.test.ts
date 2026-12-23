import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel } from "../../lib/api";
import { channelActionAvailability, channelActionItemsForSurface } from "./actionModel";
import { NetworkError } from "../../lib/http";
import { installCoreHost, resetCoreHost } from "../../runtime/host";
import { canArchiveChannel, canUnarchiveChannel, channelArchiveFailure, readChannelArchiveSwitch } from "./archive";

// 채널 보관 문과 거절의 말 (ADR-0229 R19 · R22, #8100).
const live: Pick<Channel, "kind" | "archivedAtMs" | "isDefault"> = { kind: "public" };
const keys = (archived: boolean) =>
  channelActionItemsForSurface(
    "header",
    channelActionAvailability({ channel: { kind: "public", topic: "일정" }, selfRole: "owner", unreadCount: 0, canArchive: !archived, canRename: !archived, hasMemorySettings: true, archived }),
    { muted: false, copiedLink: false, copiedName: false },
    ((key: string) => key) as never
  ).map((item) => item.key);

describe("채널 보관", () => {
  it("관리자의 살아 있는 채널에만 보관이, 보관된 채널에만 되살리기가 선다", () => {
    expect(canArchiveChannel(live, "admin")).toBe(true);
    for (const role of ["member", "guest", undefined] as const) expect(canArchiveChannel(live, role)).toBe(false);
    expect(canArchiveChannel({ ...live, isDefault: true }, "owner")).toBe(false);
    expect(canArchiveChannel({ kind: "dm" }, "owner")).toBe(false);
    expect(canArchiveChannel({ ...live, archivedAtMs: 1 }, "owner")).toBe(false);
    expect(canUnarchiveChannel({ ...live, archivedAtMs: 1 }, "owner")).toBe(true);
    expect(canUnarchiveChannel({ ...live, archivedAtMs: 1 }, "member")).toBe(false);
    expect(canUnarchiveChannel(live, "owner")).toBe(false);
  });

  it("머리 메뉴: 살아 있으면 나가기 바로 위에 보관, 보관됐으면 주제만 남는다", () => {
    expect(keys(false)).toEqual(["topic", "rename", "mute", "memory", "archive", "leave"]);
    expect(keys(true)).toEqual(["topic"]);
  });

  it("서버의 거절을 까닭마다 가른다", () => {
    const kind = (status: number, code?: string) => channelArchiveFailure(new ApiError(status, "x", code)).kind;
    expect(kind(409, "default_channel_not_archivable")).toBe("defaultLocked");
    expect(kind(409, "channel_name_conflict")).toBe("nameTaken");
    expect(kind(409, "general_channel_locked")).toBe("generalLocked");
    expect([kind(404), kind(403), kind(429), kind(500)]).toEqual(["unavailable", "forbidden", "rateLimited", "generic"]);
  });
});

describe("보관 스위치 묻기 (#8126, v0.1.50 화면 검수 H1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCoreHost();
  });
  const ask = (answer: () => Promise<Response>) => {
    installCoreHost({
      apiBase: () => "https://oort.test",
      absoluteApiBase: () => "https://oort.test",
      buildMode: () => "test",
      session: { getAccessToken: () => "access-token", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {} },
    });
    const fetchMock = vi.fn(answer);
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, result: readChannelArchiveSwitch("ws-1") };
  };
  const status = (code: number) => async () => new Response(JSON.stringify({ error: { code: "x", message: "x" } }), { status: code, headers: { "content-type": "application/json" } });

  it("가리키는 채널이 없는 주소로 한 번만, 본문 없이 묻는다", async () => {
    const { fetchMock, result } = ask(status(400));
    expect(await result).toBe("on");
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url, init]) => [url, init.method, init.body])).toEqual([["https://oort.test/v1/workspaces/ws-1/channels/-/unarchive", "POST", undefined]]);
  });

  it("404 · 405 · 501은 꺼짐이고, 한도 · 5xx · 끊김 · 200은 답이 아니다", async () => {
    for (const code of [404, 405, 501]) expect(await ask(status(code)).result).toBe("off");
    for (const code of [403, 429, 503, 200]) await expect(ask(status(code)).result).rejects.toBeTruthy();
    await expect(ask(() => Promise.reject(new TypeError("down"))).result).rejects.toBeInstanceOf(NetworkError);
  });
});
