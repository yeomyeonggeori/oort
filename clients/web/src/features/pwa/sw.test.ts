import { describe, expect, it, vi } from "vitest";
import { serviceWorkerSource } from "./swTestKit";

// 서비스 워커가 손대는 요청과 손대지 않는 요청 (ADR-0243 D7 · I-7, #4253). 진짜 엔진에서 끊어 보는 것은 `sw.browser.test.ts`다.

const ORIGIN = "https://oort.example";
const INVITE = `code=${"Ab3-_xYz".repeat(4)}`;

/** 워커를 세우고 요청 하나를 준다. 워커가 답을 맡았는지와, 셸의 열쇠에 무엇을 담았는지를 돌려준다. */
async function ask(path: string, mode: "navigate" | "no-cors" = "navigate") {
  const handlers = new Map<string, (event: unknown) => void>();
  const put = vi.fn(async (_key: unknown, _response: unknown) => undefined);
  const page = new Response("초대 페이지", { status: 200 });
  const self = {
    navigator: { languages: ["ko-KR"] },
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
  };
  const caches = { open: async () => ({ match: async () => undefined, put }) };
  new Function("self", "caches", "fetch", serviceWorkerSource())(self, caches, async () => page);
  let answer: Promise<unknown> | undefined;
  handlers.get("fetch")?.({
    request: { method: "GET", url: ORIGIN + path, mode },
    respondWith: (promise: Promise<unknown>) => (answer = promise),
    waitUntil: () => undefined,
  });
  await answer;
  return { answered: answer !== undefined, saved: put.mock.calls.map(([key]) => key) };
}

describe("서비스 워커와 초대 페이지", () => {
  it.each([`/join?${INVITE}`, "/join", "/join/", `/join/team?${INVITE}`])("%s는 맡지도 담지도 않는다", async (path) => {
    expect(await ask(path)).toEqual({ answered: false, saved: [] });
  });

  it("초대 페이지의 그림도 맡지 않는다", async () => {
    expect(await ask("/join/art/card.png", "no-cors")).toEqual({ answered: false, saved: [] });
  });

  it.each(["/", `/?${INVITE}`, "/claim/AbCdEf", "/joined"])("%s는 전처럼 앱의 셸이다", async (path) => {
    expect(await ask(path)).toEqual({ answered: true, saved: ["/index.html"] });
  });
});
