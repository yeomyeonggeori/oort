import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost } from "../../runtime/host";
import { readPushTestOffered, runPushTest } from "./pushTest";

const MINE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** `answers`: 물을 때마다 하나씩. 다 쓰면 마지막을 되풀이한다. */
function server(post: [unknown, number], ...answers: [unknown, number][]) {
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session: {
      getAccessToken: () => null, getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {},
    },
  });
  const asked: string[] = [];
  let turn = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    asked.push(`${method} ${new URL(url).pathname}`);
    const [body, status] = method === "POST" ? post : answers[Math.min(turn++, answers.length - 1)];
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
  return asked;
}
const last = (id: string, status: string): [unknown, number] => [{ blockers: [], lastTest: { id, status, atMs: 1 } }, 200];
const QUEUED: [unknown, number] = [{ testId: MINE, deviceCount: 1 }, 202];
const now = async () => {};

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("시험 알림", () => {
  it("보내고, 내 그 한 통이 나갈 때까지 묻는다", async () => {
    const asked = server(QUEUED, last(OTHER, "sent"), last(MINE, "queued"), last(MINE, "sent"));
    await expect(runPushTest("ws", now)).resolves.toBe("sent");
    expect(asked).toEqual([
      "POST /v1/workspaces/ws/notification-diagnostics/test",
      ...Array.from({ length: 3 }, () => "GET /v1/workspaces/ws/notification-diagnostics"),
    ]);
  });

  it.each(["failed", "stalled", "relay_outdated"])("%s 이면 닿지 않은 것이다", async (status) => {
    server(QUEUED, last(MINE, status));
    await expect(runPushTest("ws", now)).resolves.toBe("failed");
  });

  it("끝내 답이 없으면 그만두고, 떠난 화면은 더 묻지 않는다", async () => {
    const asked = server(QUEUED, last(MINE, "queued"));
    await expect(runPushTest("ws", now)).resolves.toBe("failed");
    expect(asked.length).toBeLessThan(40);
    const quiet = server(QUEUED, last(MINE, "queued"));
    await runPushTest("ws", now, () => true);
    expect(quiet).toHaveLength(1);
  });

  it("거절: 기기 없음은 닿지 않음, 너무 잦음은 보내지 않음, 없는 길은 줄도 없음", async () => {
    server([{ error: { code: "no_device" } }, 409]);
    await expect(runPushTest("ws", now)).resolves.toBe("failed");
    server([{ error: { code: "rate_limited" } }, 429]);
    await expect(runPushTest("ws", now)).resolves.toBe("busy");
    server([{}, 404], [{}, 404]);
    await expect(runPushTest("ws", now)).resolves.toBe("unavailable");
    await expect(readPushTestOffered("ws")).resolves.toBe(false);
    server(QUEUED, [{ blockers: [] }, 200]);
    await expect(readPushTestOffered("ws")).resolves.toBe(true);
  });
});
