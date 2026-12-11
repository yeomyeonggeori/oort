// #5757 · #5763: 서버는 글이 든 쪽에는 언제나 `nextBefore` 숫자를 주고(대화 맨 처음이 든 쪽 포함),
// 더 옛 글이 없어 빈 쪽을 줄 때만 `nextBefore: null` 을 준다(키는 늘 실린다).
// 코어 `fetchMessages` 는 빈 쪽의 `null` 에서 키를 지워 `undefined` 로 맞추고, 숫자와 나머지 키는 보존한다.
import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { fetchMessages, type Message } from "./api";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const AUTHOR = "00000000-0000-7000-8000-000000000101";

function installHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "access-token",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

function wireMessage(seq: number): Message {
  return {
    id: `0199aaaa-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    channelId: CH,
    seq,
    hlcTs: 1_700_000_000_000 + seq * 1_000,
    hlcCount: 0,
    authorMemberId: AUTHOR,
    type: "text",
    body: `메시지 ${seq}`,
    state: "sent",
    createdAtMs: 1_700_000_000_000 + seq * 1_000,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("fetchMessages — 실제 서버 응답 모양 (#5763)", () => {
  it("빈 쪽의 nextBefore: null 은 키 자체를 지우고 다른 키는 보존한다", async () => {
    installHost();
    vi.stubGlobal("fetch", async () =>
      jsonResponse({
        messages: [],
        nextBefore: null,
        extraTag: "keep-empty",
        cursorMeta: { source: "history" },
      })
    );

    const page = await fetchMessages(WS, CH, { before: 1, limit: 50 });

    expect(page.messages).toEqual([]);
    expect(page.nextBefore).toBeUndefined();
    expect("nextBefore" in page).toBe(false);
    expect(page).toMatchObject({
      extraTag: "keep-empty",
      cursorMeta: { source: "history" },
    });
  });

  it("글이 든 쪽의 nextBefore 숫자는 그대로 두고 다른 키와 유효 메시지도 보존한다", async () => {
    installHost();
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return jsonResponse({
        messages: [wireMessage(2), wireMessage(1), { broken: true }],
        nextBefore: 1,
        extraTag: "keep-number",
      });
    });

    const page = await fetchMessages(WS, CH, { before: 3, limit: 50 });

    expect(urls).toEqual([`https://oort.test/v1/workspaces/${WS}/channels/${CH}/messages?limit=50&before=3`]);
    expect(page.nextBefore).toBe(1);
    expect("nextBefore" in page).toBe(true);
    expect(page.messages.map((row) => row.seq)).toEqual([2, 1]);
    expect(page).toMatchObject({ extraTag: "keep-number" });
  });
});
