// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ADR-0227 D5 · I-3 (#6176): 첨부 미리보기는 계정마다 따로다. 같은 첨부 id 가 두 계정에 있어도, 전환 전에 떠난 앞 계정의
// 요청이 늦게 돌아와 다음 계정의 화면을 바꾸지 않는다. 사람 · 서버는 가상이다.

const SERVER = "https://oort.example.com";
const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";
const SAME_ID = "00000000-0000-7000-8000-0000000000f1";

function memberOf(id: string, workspaceId: string) {
  return { id, workspaceId, kind: "human", displayName: "김도현", handle: "dohyeon" };
}

const pending: Array<{ bearer: string | null; answer: (bytes: string) => void }> = [];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  pending.length = 0;
  localStorage.setItem("momo.web.server.v1", SERVER);
  localStorage.setItem(
    "momo.web.session.v1",
    JSON.stringify({ refreshToken: "rt-1", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-1", WS1) })
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/login")) {
        return new Response(
          JSON.stringify({ accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/auth/refresh")) {
        return new Response(JSON.stringify({ accessToken: "at-1", refreshToken: "rt-1b" }), { status: 200 });
      }
      if (url.endsWith("/content")) {
        return new Promise<Response>((resolve) =>
          pending.push({
            bearer: new Headers(init?.headers).get("Authorization"),
            answer: (bytes) => resolve(new Response(bytes, { status: 200 })),
          })
        );
      }
      return new Response("{}", { status: 200 });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("attachment previews per account", () => {
  it("the previous account's late bytes do not reach the next account's preview of the same id", async () => {
    vi.resetModules();
    const session = await import("@/lib/session");
    await import("@/lib/coreHost");
    const { useAttachmentPreview } = await import("./content");
    await session.initSessionStore();
    await session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    session.switchAccount(1);

    const { result, rerender } = renderHook(({ ws }) => useAttachmentPreview(ws, "c1", SAME_ID, true), { initialProps: { ws: WS1 } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    act(() => {
      session.switchAccount(2);
    });
    rerender({ ws: WS2 });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(result.current.status).toBe("loading");

    await act(async () => {
      pending[0]!.answer("A");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.current.status).toBe("loading");

    await act(async () => {
      pending[1]!.answer("B");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.current.status).toBe("ready");
    // B's own bytes, never A's.
    const shown = (result.current as { dataUrl: string }).dataUrl;
    expect(atob(shown.slice(shown.indexOf("base64,") + "base64,".length))).toBe("B");
  });
});
