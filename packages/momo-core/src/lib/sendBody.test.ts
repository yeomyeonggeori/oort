import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { sendMessage, sendThreadReply, type SendMessageOptions } from "./api";

// 글 한 줄은 모델을 싣지 않는다(#8126, ADR-0134 증보 2026-12-28). 서버는 `routing`을 계속 받지만 새 앱은 보내지 않는다.

const bodies: Record<string, unknown>[] = [];
beforeEach(() => {
  bodies.length = 0;
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session: {
      getAccessToken: () => "access-token", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
    } satisfies SessionPort,
  });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ id: "m", channelId: "c", seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: "a", type: "text", createdAtMs: 1 }),
      { status: 201, headers: { "Content-Type": "application/json" } }
    );
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

it("에이전트를 부르는 글도 모델 · 강도 · 실행 등급을 싣지 않는다", async () => {
  // 옛 화면이 넘기던 모양이 남아 있어도 와이어로 새지 않는다.
  const stale = { routing: { model: "gpt-6", effort: "high" }, executionTier: "deep" } as SendMessageOptions;
  await sendMessage("w", "c", "id-1", "@cometto 정리해 주세요");
  await sendMessage("w", "c", "id-2", "@cometto 정리해 주세요", stale);
  await sendThreadReply("w", "c", "root", "id-3", "@cometto 정리해 주세요", stale);
  expect(bodies.map((body) => Object.keys(body).sort())).toEqual([
    ["body", "clientMsgId", "type"],
    ["body", "clientMsgId", "type"],
    ["body", "clientMsgId", "rootId", "type"],
  ]);
});
