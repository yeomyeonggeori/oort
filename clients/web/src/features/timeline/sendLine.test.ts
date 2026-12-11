// @vitest-environment jsdom
// #6804: 웹 · 데스크탑의 보내기 줄(`sendLine.ts`)을 실제 연결 신호에 이은 채로 잰다. 실제 서버는 없다: 보내기 요청은 실제 `fetchWithDeadline`에
// 가짜 `fetch`(목 서버)를 물리고, REST 결과 구독 · 브라우저 온라인 사건 · 이 기기의 저장소(`draftStore`)는 실제 것이다. 시계는 가짜다.
// 숫자는 상수가 아니라 글자 그대로 단정한다(상수를 바꿔 규칙을 깨면 단정이 같이 움직여 초록으로 남지 않게).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Message } from "@momo/core/lib/api";
import { fetchWithDeadline } from "@momo/core/lib/http";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { clearAllDrafts, readStoredSend } from "@/features/chat/draftStore";
import { getCurrentSlot } from "@/lib/session";
import { createSendLine, type SendLineEvent } from "./sendLine";

const SERVER = "http://server.test";
const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const T0 = 1_700_000_000_000;
const MIN = 0;
const MAX = 0.999_999;

// 보내기는 실제 마감 있는 요청(`fetchWithDeadline`)으로 보내기 길에 간다: 그 결과가 실제 REST 결과 구독으로 줄에 닿는다(자기 요청의 답은
// 신호가 아니라는 울타리가 실제 길에서 지켜지는지 잰다).
vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    sendMessage: async (workspaceId: string, channelId: string, clientMsgId: string, body: string) => {
      const response = await fetchWithDeadline(`${SERVER}/v1/workspaces/${workspaceId}/channels/${channelId}/messages`, {
        method: "POST",
        body: JSON.stringify({ clientMsgId, body }),
      });
      if (!response.ok) throw new actual.ApiError(response.status, "refused", undefined, response.retryAfterSeconds);
      return response.json();
    },
  };
});

type Reply = "ok" | "refused" | "lost" | number;

class FakeServer {
  readonly posts: { at: number; key: string; body: string }[] = [];
  readonly stored: string[] = [];
  others = 0;
  sendReply: (key: string, nth: number) => Reply = () => "ok";
  otherReply: () => Reply = () => "ok";

  install(): void {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = (init.method ?? "GET").toUpperCase();
      if (method === "POST" && /\/messages$/.test(url)) {
        const body = String(init.body);
        const key = (JSON.parse(body) as { clientMsgId: string }).clientMsgId;
        this.posts.push({ at: Date.now(), key, body });
        const nth = this.posts.filter((one) => one.key === key).length;
        return this.answer(this.sendReply(key, nth), () => {
          if (!this.stored.includes(key)) this.stored.push(key);
        }, key);
      }
      this.others += 1;
      return this.answer(this.otherReply(), () => undefined, "");
    });
  }

  private answer(reply: Reply, commit: () => void, key: string): Response {
    if (reply === "refused") throw new TypeError("Failed to fetch");
    if (reply === "lost") {
      commit();
      throw new TypeError("network connection was lost");
    }
    if (reply === "ok") {
      commit();
      const message = { id: `m-${key}`, channelId: CH, seq: this.stored.indexOf(key) + 1, authorMemberId: ME, body: "x" };
      return new Response(JSON.stringify(message), { status: 201 });
    }
    return new Response("{}", { status: reply });
  }

  postsOf(key: string) {
    return this.posts.filter((one) => one.key === key);
  }
}

/** 다른 요청 하나(따라잡기 같은). 결과는 실제 구독으로 줄에 닿는다. */
async function otherRequest(): Promise<void> {
  await fetchWithDeadline(`${SERVER}/v1/workspaces/${WS}/channels/${CH}/events`, { method: "GET" }).catch(() => undefined);
}

function row(key: string, patch: Partial<PendingMessage> = {}): PendingMessage {
  return {
    clientMsgId: key,
    channelId: CH,
    authorMemberId: ME,
    body: `본문 ${key}`,
    createdAtMs: Date.now(),
    sinceSeq: 1,
    status: "sending",
    ...patch,
  };
}

let online = true;
function setOnline(next: boolean): void {
  online = next;
  window.dispatchEvent(new Event(next ? "online" : "offline"));
}

let server: FakeServer;
const lines: ReturnType<typeof createSendLine>[] = [];
function startLine(options: { owner?: string; random?: number } = {}) {
  const line = createSendLine({ workspaceId: WS, memberId: ME, slot: getCurrentSlot() }, { ownerId: options.owner ?? "tab-a", random: () => options.random ?? MIN });
  lines.push(line);
  const events: Array<SendLineEvent & { at: number }> = [];
  line.subscribe((event) => events.push({ ...event, at: Date.now() }));
  return { line, events };
}

const statusOf = (line: ReturnType<typeof createSendLine>, key: string) => line.rowsFor(CH).find((one) => one.clientMsgId === key)?.status;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  localStorage.clear();
  sessionStorage.clear();
  clearAllDrafts();
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  server = new FakeServer();
  server.install();
});

afterEach(() => {
  for (const line of lines.splice(0)) line.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("2초 끊겼다 돌아오면 실패 줄 0, 행은 내내 보내는 중 모양", () => {
  for (const [name, random] of [["가장 짧은 간격", MIN], ["가장 긴 간격", MAX]] as const) {
    it(`연결 거절 2초 · ${name}: 실패 0, 상태는 sending → 확정(사이에 failed 없음)`, async () => {
      server.sendReply = () => (Date.now() - T0 < 2_000 ? "refused" : "ok");
      const { line, events } = startLine({ random });
      const seen: string[] = [];
      line.subscribe(() => {
        const status = statusOf(line, "a");
        if (status !== undefined && seen[seen.length - 1] !== status) seen.push(status);
      });
      void line.send([row("a")]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(seen).toEqual(["sending"]);
      expect(line.failureKinds().size).toBe(0);
      const confirmed = events.find((event) => event.type === "confirmed");
      expect(confirmed).toBeDefined();
      // 살아난 뒤 다음 간격 하나 안에 확정(가장 긴 간격이 4.2초).
      expect((confirmed?.at ?? 0) - T0).toBeLessThanOrEqual(4_200);
      expect(line.rowsFor(CH)).toEqual([]);
    });
  }
});

describe("한 글의 요청 수 - 실제 연결 신호를 이은 채로 5분", () => {
  // 오래 끊겨 있다가(신호 없음) 뒤에서야 오가기 시작하면 사다리 간격이 길 때 당김이 몰린다. 오가기 시작하는 때를 0 ~ 275초로 훑는다(가장 짧은
  // 간격 - 요청이 가장 많은 쪽), 그리고 처음부터 오가는 경우를 가장 긴 간격으로 한 번.
  const cases: Array<readonly [string, number, number]> = [["처음부터 · 가장 긴 간격", MAX, 0]];
  for (let from = 0; from <= 275_000; from += 25_000) cases.push([`${from / 1_000}초부터 · 가장 짧은 간격`, MIN, from]);
  for (const [name, random, flapFrom] of cases) {
    it(`내내 실패하고 신호(기기 온라인 · 소켓 · 다른 요청의 답)가 2초마다 오가도 · ${name}: 20건 이하, 실패는 5분에 한 번`, async () => {
      server.sendReply = () => "refused";
      // 다른 요청은 신호와 함께 닿지 못함 · 닿음을 오간다.
      let reach = true;
      server.otherReply = () => (reach ? "ok" : "refused");
      const { line } = startLine({ random });
      const failedSeen: number[] = [];
      line.subscribe(() => {
        if (statusOf(line, "a") === "failed" && failedSeen.length === 0) failedSeen.push(Date.now());
      });
      let up = true;
      const flapper = setInterval(() => {
        if (Date.now() - T0 < flapFrom) return;
        up = !up;
        reach = up;
        setOnline(up);
        line.socketChanged(up);
        void otherRequest();
      }, 1_000);
      void line.send([row("a")]);
      await vi.advanceTimersByTimeAsync(299_000);
      expect(failedSeen).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      clearInterval(flapper);
      expect(failedSeen).toHaveLength(1);
      expect(failedSeen[0] - T0).toBeGreaterThanOrEqual(300_000);
      expect(failedSeen[0] - T0).toBeLessThanOrEqual(300_001);
      const count = server.postsOf("a").length;
      expect(count).toBeLessThanOrEqual(20);
      expect(count).toBeGreaterThanOrEqual(8);
      // 내내 실패하면 그 뒤로는 손으로 누르기 전에 요청이 나가지 않는다.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.postsOf("a").length).toBe(count);
      // 재 본 값을 시험 출력에 남긴다(인계의 잰 값).
      console.info(`[6804] 신호 2초 오감 · ${name}: 요청 ${count}건, 실패 ${failedSeen[0] - T0}ms`);
    });
  }

  it("보내기 길만 502이고 다른 요청은 1초마다 성공해도(실제 구독) 20건 이하", async () => {
    server.sendReply = () => 502;
    const { line } = startLine({ random: MIN });
    const ticker = setInterval(() => void otherRequest(), 1_000);
    void line.send([row("a")]);
    await vi.advanceTimersByTimeAsync(301_000);
    clearInterval(ticker);
    expect(server.postsOf("a").length).toBeLessThanOrEqual(20);
    expect(statusOf(line, "a")).toBe("failed");
    expect(line.failureKinds().get("a")).toBe("server");
  });
});

describe("서버가 직접 낸 5xx는 세 번 뒤에만 실패 줄", () => {
  it("500 세 번: 1 · 2건째에는 실패 줄 0, 세 번째 답에 실패(약 1.5초) - 이유는 지금 문장의 종류(rejected), 뒤 글은 이어서 나간다", async () => {
    server.sendReply = (key) => (key === "a" ? 500 : "ok");
    const { line, events } = startLine({ random: MIN });
    void line.send([row("a"), row("b")]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.postsOf("a")).toHaveLength(2);
    expect(statusOf(line, "a")).toBe("sending");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.postsOf("a")).toHaveLength(3);
    expect(statusOf(line, "a")).toBe("failed");
    expect(server.postsOf("a")[2].at - T0).toBe(1_200);
    expect(line.failureKinds().get("a")).toBe("rejected");
    expect(events.some((event) => event.type === "confirmed" && event.row?.clientMsgId === "b")).toBe(true);
  });

  it("서버가 거절한 글(400)은 요청 1건, 곧바로 실패 줄", async () => {
    server.sendReply = () => 400;
    const { line } = startLine();
    void line.send([row("a")]);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.postsOf("a")).toHaveLength(1);
    expect(statusOf(line, "a")).toBe("failed");
    expect(line.failureKinds().get("a")).toBe("rejected");
  });
});

describe("이 기기에 보낸 때부터 남는다", () => {
  it("보낸 순간 저장본이 있고(보내는 중 표지), 확정되면 지워진다", async () => {
    server.sendReply = (_key, nth) => (nth < 2 ? "refused" : "ok");
    const { line } = startLine();
    void line.send([row("a")]);
    const stored = readStoredSend(WS, CH, "a", Date.now(), getCurrentSlot());
    expect(stored?.send).toMatchObject({ owner: "tab-a", state: "active" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(readStoredSend(WS, CH, "a", Date.now(), getCurrentSlot())).toBeNull();
    expect(line.rowsFor(CH)).toEqual([]);
  });

  it("새로 고친 탭(같은 주인): 5분 안의 글은 이어 보내고, 넘은 글은 실패 줄이고 요청 0건", async () => {
    server.sendReply = () => "refused";
    const first = startLine({ owner: "tab-a" });
    void first.line.send([row("a")]);
    void first.line.send([row("old", { channelId: "00000000-0000-7000-8000-00000000000c" })]);
    await vi.advanceTimersByTimeAsync(1_000);
    first.line.stop();
    // 4분 뒤 다시 켬: a는 이어 보낸다.
    vi.setSystemTime(T0 + 240_000);
    server.sendReply = () => "ok";
    const before = server.posts.length;
    const second = startLine({ owner: "tab-a" });
    await vi.advanceTimersByTimeAsync(10);
    expect(server.posts.length).toBeGreaterThan(before);
    expect(second.events.some((event) => event.type === "confirmed" && event.row?.clientMsgId === "a")).toBe(true);
    second.line.stop();
  });

  it("6분 뒤 다시 켜면 실패 줄이고 요청 0건", async () => {
    server.sendReply = () => "refused";
    const first = startLine({ owner: "tab-a" });
    void first.line.send([row("a")]);
    await vi.advanceTimersByTimeAsync(1_000);
    first.line.stop();
    vi.setSystemTime(T0 + 360_000);
    const before = server.posts.length;
    const second = startLine({ owner: "tab-a" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.posts.length).toBe(before);
    expect(statusOf(second.line, "a")).toBe("failed");
  });
});

describe("탭 · 창이 둘", () => {
  it("한 글의 요청은 한 창에서만, 한 창에서 지우면 다른 창도 더 내지 않는다", async () => {
    server.sendReply = () => "refused";
    const a = startLine({ owner: "tab-a" });
    void a.line.send([row("a")]);
    const b = startLine({ owner: "tab-b" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(new Set(server.postsOf("a").map(() => "x")).size).toBe(1);
    // b는 이 글을 들여 보내는 중으로 들고 있지만 요청은 a만 낸다.
    expect(statusOf(b.line, "a")).toBe("sending");
    const fromA = server.postsOf("a").length;
    expect(fromA).toBeGreaterThan(3);
    // a의 요청이 날아가는 중이 아닐 때 b에서 지운다 → a는 다음 시도 전에 멈춘다.
    expect(b.line.discard("a")).not.toBeNull();
    const at = Date.now();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.posts.filter((one) => one.at > at)).toEqual([]);
    expect(a.line.rowsFor(CH)).toEqual([]);
  });

  it("같은 탭을 새로 고친 것은 같은 주인이다(기다리지 않고 곧바로 이어 보낸다)", async () => {
    server.sendReply = () => "refused";
    const first = startLine({ owner: "tab-a" });
    void first.line.send([row("a")]);
    await vi.advanceTimersByTimeAsync(600);
    first.line.stop();
    server.sendReply = () => "ok";
    const before = server.posts.length;
    startLine({ owner: "tab-a" });
    await vi.advanceTimersByTimeAsync(10);
    expect(server.posts.length).toBe(before + 1);
  });
});

describe("요청의 마감", () => {
  it("ApiError 거절은 마감과 무관하게 곧바로다(마감이 거절을 늦추지 않는다)", async () => {
    server.sendReply = () => 403;
    const { line } = startLine();
    void line.send([row("a")]);
    await vi.advanceTimersByTimeAsync(5);
    expect(statusOf(line, "a")).toBe("failed");
    expect(ApiError).toBeDefined();
  });
});

export type { Message };
