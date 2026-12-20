// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { login, logout } from "@momo/core/lib/api";
import { EXPRESSION_LIMITS } from "@momo/core/features/expressions/types";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";

import { expressionHttpTransport } from "./transport";

// #5816 — 표현 그림을 나르는 요청도 401 뒤에는 그 요청을 시작한 세션으로만 다시 보낸다.

const WS = "00000000-0000-0000-0000-000000000001";
const dohyeon = { id: "00000000-0000-0000-0000-0000000000d1", workspaceId: WS, kind: "human", displayName: "김도현", handle: "dohyeon" };
const seoyeon = { id: "00000000-0000-0000-0000-0000000000e1", workspaceId: WS, kind: "human", displayName: "이서연", handle: "seoyeon" };

afterEach(() => {
  resetCoreHost();
  vi.unstubAllGlobals();
});

describe("표현 그림 요청의 401", () => {
  it("다른 세션이 저장돼 있으면 그 자격으로 갱신하지도 다시 받지도 않는다", async () => {
    let access: string | null = "at-D0";
    let refresh: string | null = "rt-D0";
    let member: unknown = dohyeon;
    let expired = 0;
    const port: SessionPort = {
      getAccessToken: () => access,
      getRefreshToken: () => refresh,
      getPersistedSession: () => (refresh ? ({ refreshToken: refresh, realtimeWebSocketUrl: "wss://x.test/ws", member } as never) : null),
      applyLogin: (r) => {
        access = r.accessToken;
        refresh = r.refreshToken;
        member = r.member;
      },
      applyRotation: (a, r) => {
        access = a;
        refresh = r;
      },
      markAuthExpired: () => {
        expired += 1;
      },
      clearSession: () => {
        access = null;
        refresh = null;
        member = null;
      },
    };
    installCoreHost({ apiBase: () => "http://oort.test", absoluteApiBase: () => "http://oort.test", buildMode: () => "test", session: port });
    const sent: { path: string; authorization: string | null; body: string }[] = [];
    let answerImage = () => {};
    const imageAnswered = new Promise<void>((resolve) => {
      answerImage = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        sent.push({ path, authorization: new Headers(init?.headers).get("Authorization"), body: typeof init?.body === "string" ? init.body : "" });
        if (path === "/v1/auth/login") {
          return new Response(JSON.stringify({ accessToken: "at-S1", refreshToken: "rt-S1", realtimeWebSocketUrl: "wss://x.test/ws", member: seoyeon }), { status: 200 });
        }
        if (path.endsWith("/image")) {
          await imageAnswered;
          return new Response("{}", { status: 401 });
        }
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      })
    );

    const image = expressionHttpTransport.image(`/v1/workspaces/${WS}/expressions/e1/image`).then(
      () => "fetched",
      () => "failed"
    );
    await vi.waitFor(() => expect(sent.some((s) => s.path.endsWith("/image"))).toBe(true));
    void logout();
    await login("seoyeon@example.test", "pw");
    answerImage();

    expect(await image).toBe("failed");
    expect(sent.filter((s) => /-S1/.test(s.authorization ?? "") || /-S1/.test(s.body)).map((s) => s.path)).toEqual([]);
    expect(sent.filter((s) => s.path.endsWith("/image"))).toHaveLength(1);
    expect(expired).toBe(0);
  });

  it("코어 상한의 large와 still 그림을 웹·데스크탑 공용 전송층이 끝까지 읽는다", async () => {
    const port: SessionPort = {
      getAccessToken: () => "at-D0",
      getRefreshToken: () => null,
      getPersistedSession: () => null,
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "http://oort.test", absoluteApiBase: () => "http://oort.test", buildMode: () => "test", session: port });
    let answerBytes = 0;
    const sent = vi.fn(async () => new Response(new Uint8Array(answerBytes), {
      status: 200,
      headers: { "Content-Type": "image/png" },
    }));
    vi.stubGlobal("fetch", sent);

    for (const [size, limit] of [
      ["large", EXPRESSION_LIMITS.largeBytes],
      ["still", EXPRESSION_LIMITS.stillBytes],
    ] as const) {
      answerBytes = limit;
      const dataUrl = await expressionHttpTransport.image(
        `/v1/workspaces/${WS}/expressions/e1/image?size=${size}&v=${"a".repeat(64)}`
      );
      expect(dataUrl).toMatch(/^data:image\/png;base64,/);
      expect(dataUrl.length).toBeGreaterThan(limit);
    }
    expect(sent).toHaveBeenCalledTimes(2);
  });
});

// ADR-0227 D4 · D7 (#6176): 자격이 없는 요청은 앞 판과 같은 fetch 옵션(리다이렉트 열쇠 없음)으로 나가고,
// 받아 준 갱신 뒤 그 요청만 다시 401이면 세션의 끝이 아니다.
describe("표현 그림 요청의 자격과 리다이렉트 · 갱신 뒤 401", () => {
  function stage(access: string | null, answers: Response[]) {
    let expired = 0;
    let token = access;
    let refresh: string | null = access ? "rt-1" : null;
    const port: SessionPort = {
      getAccessToken: () => token,
      getRefreshToken: () => refresh,
      getPersistedSession: () => (refresh ? ({ refreshToken: refresh, realtimeWebSocketUrl: "wss://x.test/ws", member: dohyeon } as never) : null),
      applyLogin: () => {},
      applyRotation: (a, r) => {
        token = a;
        refresh = r;
      },
      markAuthExpired: () => {
        expired += 1;
      },
      clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "http://oort.test", absoluteApiBase: () => "http://oort.test", buildMode: () => "test", session: port });
    const inits: { path: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        inits.push({ path: new URL(String(input)).pathname, init });
        return answers.shift() ?? new Response("{}", { status: 500 });
      })
    );
    return { inits, expired: () => expired };
  }
  const IMAGE = `/v1/workspaces/${WS}/expressions/e1/image`;

  it("토큰이 고정된 origin 을 벗어나는 주소로는 아무것도 보내지 않는다", async () => {
    const staged = stage("at-1", []);
    installCoreHost({
      apiBase: () => "http://oort.test",
      absoluteApiBase: () => "http://oort.test",
      buildMode: () => "test",
      session: {
        getAccessToken: () => "at-1",
        getRefreshToken: () => "rt-1",
        getPersistedSession: () => null,
        applyLogin: () => {},
        applyRotation: () => {},
        markAuthExpired: () => {},
        clearSession: () => {},
        accountOrigin: () => "https://another.test",
      },
    });
    await expect(expressionHttpTransport.image(IMAGE)).rejects.toBeTruthy();
    expect(staged.inits).toEqual([]);
  });

  it("토큰이 없으면 redirect 옵션 없이, 있으면 manual 로 보낸다", async () => {
    const without = stage(null, [new Response("{}", { status: 404 })]);
    await expressionHttpTransport.image(IMAGE).catch(() => {});
    expect(without.inits).toHaveLength(1);
    expect("redirect" in (without.inits[0]?.init ?? {})).toBe(false);

    const withToken = stage("at-1", [new Response("{}", { status: 404 })]);
    await expressionHttpTransport.image(IMAGE).catch(() => {});
    expect(withToken.inits[0]?.init?.redirect).toBe("manual");
  });

  it("갱신이 받아들여진 뒤 다시 받은 그림만 401이면 만료를 선언하지 않는다", async () => {
    const staged = stage("at-1", [
      new Response("{}", { status: 401 }),
      new Response(JSON.stringify({ accessToken: "at-2", refreshToken: "rt-2" }), { status: 200 }),
      new Response("{}", { status: 401 }),
    ]);
    await expect(expressionHttpTransport.image(IMAGE)).rejects.toBeTruthy();
    expect(staged.inits.map((s) => s.path)).toEqual([IMAGE, "/v1/auth/refresh", IMAGE]);
    expect(staged.expired()).toBe(0);
  });
});
