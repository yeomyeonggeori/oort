import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import type { PendingMessage } from "../timeline/model";
import { parseFailedSend, serializeFailedSend, type StoredFailedSend } from "./failedSendRecord";
import { countDiscardableSends, isActiveStage } from "./sendQueue";
import { startSendQueue, type SendQueueRunner, type SendRunnerEvent, type SendStore } from "./sendQueueRunner";

// =============================================================================
// 스스로 다시 보내는 줄의 실행기 (#6720). 실제 시간 · 실제 서버 없이 잰다: 시계는 가짜(`vi.useFakeTimers`), 요청은 실제 `fetchWithDeadline`에
// 가짜 `fetch`(목 서버)를 물려 REST 결과 구독(`subscribeRestOutcome`)까지 실제 길을 탄다. 숫자는 상수가 아니라 글자 그대로 단정한다(상수를
// 바꿔 규칙을 깨뜨렸을 때 단정이 같이 움직여 초록으로 남지 않게). 난수는 가장 짧게(0) · 가장 길게(0.999999) 두 값으로 고정해 잰다.
// =============================================================================

const SERVER = "http://server.test";
const T0 = 1_700_000_000_000;
const MIN = 0;
const MAX = 0.999_999;

type Reply =
  | { kind: "ok" }
  /** 서버가 글을 저장하고도 답을 잃었다(연결이 끊겼다). */
  | { kind: "lost" }
  /** 연결 자체가 안 된다(아무것도 저장되지 않는다). */
  | { kind: "refused" }
  | { kind: "status"; status: number; retryAfter?: string; code?: string };

interface Seen {
  at: number;
  owner: string;
  key: string;
  body: string;
}

/** 보내기 길을 가진 목 서버. 같은 열쇠는 한 번만 저장한다(서버의 멱등 계약과 같다). */
class FakeServer {
  readonly stored: string[] = [];
  readonly posts: Seen[] = [];
  others = 0;
  sendReply: (seen: Seen, nth: number) => Reply = () => ({ kind: "ok" });
  otherReply: () => Reply = () => ({ kind: "ok" });
  /** 보내기 길의 답이 이만큼 늦게 온다(요청은 그때 서버에 닿은 것으로 센다 - 저장도 그때). 0이면 곧바로. */
  sendDelayMs = 0;

  install(): void {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = (init.method ?? "GET").toUpperCase();
      if (method === "POST" && /\/messages$/.test(url)) {
        const text = String(init.body);
        const parsed = JSON.parse(text) as { client_msg_id: string; owner: string };
        const seen: Seen = { at: Date.now(), owner: parsed.owner, key: parsed.client_msg_id, body: text };
        this.posts.push(seen);
        const nth = this.posts.filter((one) => one.key === seen.key).length;
        const reply = this.sendReply(seen, nth);
        if (this.sendDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.sendDelayMs));
        return this.answer(reply, () => {
          if (!this.stored.includes(seen.key)) this.stored.push(seen.key);
        });
      }
      this.others += 1;
      return this.answer(this.otherReply(), () => {});
    });
  }

  private answer(reply: Reply, commit: () => void): Response {
    if (reply.kind === "refused") throw new TypeError("Failed to fetch");
    if (reply.kind === "lost") {
      commit();
      throw new TypeError("network connection was lost");
    }
    if (reply.kind === "ok") {
      commit();
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    }
    const headers: Record<string, string> = {};
    if (reply.retryAfter !== undefined) headers["Retry-After"] = reply.retryAfter;
    const body = reply.code === undefined ? "{}" : JSON.stringify({ error: { code: reply.code, message: "x" } });
    return new Response(body, { status: reply.status, headers });
  }

  postsOf(key: string): Seen[] {
    return this.posts.filter((one) => one.key === key);
  }
}

/** 웹 · 폰 훅이 할 일과 같은 요청 하나: 같은 행을 그대로 보낸다. */
function postAs(owner: string) {
  return async (row: PendingMessage): Promise<unknown> => {
    const response = await fetchWithDeadline(`${SERVER}/v1/workspaces/w1/channels/${row.channelId}/messages`, {
      method: "POST",
      body: JSON.stringify({ client_msg_id: row.clientMsgId, body: row.body, owner }),
    });
    if (!response.ok) {
      const code = response.jsonOrNull<{ error?: { code?: string } }>()?.error?.code;
      throw new ApiError(response.status, "refused", code, response.retryAfterSeconds);
    }
    return response.json();
  };
}

/** 다른 요청 하나(따라잡기 같은). 결과는 실제 구독으로 실행기에 닿는다. */
async function otherRequest(): Promise<void> {
  await fetchWithDeadline(`${SERVER}/v1/workspaces/w1/channels/c1/events`, { method: "GET" }).catch(() => undefined);
}

/** 문자열로 저장하는 저장소(창 둘이 같은 저장소를 본다). 읽을 때마다 실제 꼴로 되읽는다. */
function memoryStore(): SendStore & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    read: (key) => parseFailedSend(raw.get(key) ?? null),
    write: (entry) => {
      raw.set(entry.row.clientMsgId, serializeFailedSend(entry.row, entry.kind, entry.atMs, entry.send));
      return true;
    },
    remove: (key) => {
      raw.delete(key);
    },
  };
}

function row(key: string, patch: Partial<PendingMessage> = {}): PendingMessage {
  return {
    clientMsgId: key,
    channelId: "c1",
    authorMemberId: "m1",
    body: `본문 ${key}`,
    createdAtMs: Date.now(),
    sinceSeq: 10,
    status: "sending",
    ...patch,
  };
}

interface Harness {
  runner: SendQueueRunner;
  events: Array<SendRunnerEvent & { at: number }>;
  online: { value: boolean | null };
}

const runners: SendQueueRunner[] = [];

function start(options: { owner?: string; random?: number; store?: SendStore | null; online?: boolean | null } = {}): Harness {
  const owner = options.owner ?? "tab-a";
  const events: Harness["events"] = [];
  const online = { value: options.online === undefined ? true : options.online };
  const runner = startSendQueue({
    ownerId: owner,
    now: () => Date.now(),
    random: () => options.random ?? MIN,
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    post: postAs(owner),
    deviceOnline: () => online.value,
    store: options.store ?? null,
    onEvent: (event) => events.push({ ...event, at: Date.now() }),
  });
  runners.push(runner);
  return { runner, events, online };
}

const failedEvents = (h: Harness, key?: string) =>
  h.events.filter((event) => event.type === "failed" && (key === undefined || event.clientMsgId === key));
const confirmedAt = (h: Harness, key: string): number | undefined =>
  h.events.find((event) => event.type === "confirmed" && event.clientMsgId === key)?.at;

let server: FakeServer;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  server = new FakeServer();
  server.install();
});

afterEach(() => {
  while (runners.length > 0) runners.pop()?.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("2초 끊겼다 돌아오면 실패 단계를 한 번도 지나지 않는다", () => {
  for (const mode of ["refused", "502"] as const) {
    for (const [name, random] of [["가장 짧은 간격", MIN], ["가장 긴 간격", MAX]] as const) {
      it(`${mode} · ${name}: 살아난 뒤 2.5초 안에 확정, 실패 0`, async () => {
        server.sendReply = (seen) =>
          seen.at < T0 + 2_000 ? (mode === "refused" ? { kind: "refused" } : { kind: "status", status: 502 }) : { kind: "ok" };
        const h = start({ random });
        h.runner.send(row("a"));
        await vi.advanceTimersByTimeAsync(10_000);
        const at = confirmedAt(h, "a");
        expect(at).toBeDefined();
        expect(failedEvents(h)).toEqual([]);
        expect((at as number) - (T0 + 2_000)).toBeLessThanOrEqual(2_500);
        expect(server.stored).toEqual(["a"]);
      });

      it(`${mode} · ${name}: 소켓이 다시 붙는 신호가 있으면 0.5초 안에 확정`, async () => {
        server.sendReply = (seen) =>
          seen.at < T0 + 2_000 ? (mode === "refused" ? { kind: "refused" } : { kind: "status", status: 502 }) : { kind: "ok" };
        const h = start({ random });
        h.runner.socketChanged(false);
        h.runner.send(row("a"));
        await vi.advanceTimersByTimeAsync(2_000);
        h.runner.socketChanged(true);
        await vi.advanceTimersByTimeAsync(3_000);
        const at = confirmedAt(h, "a");
        expect(at).toBeDefined();
        expect(failedEvents(h)).toEqual([]);
        expect((at as number) - (T0 + 2_000)).toBeLessThanOrEqual(500);
      });
    }
  }
});

describe("내내 실패하면 5분에 실패, 그 전 실패 0, 한 글의 요청 20건 이하", () => {
  for (const [name, random] of [["가장 짧은 간격", MIN], ["가장 긴 간격", MAX]] as const) {
    it(`연결 거절 · ${name}`, async () => {
      server.sendReply = () => ({ kind: "refused" });
      const h = start({ random });
      h.runner.send(row("a"));
      await vi.advanceTimersByTimeAsync(299_999);
      expect(failedEvents(h)).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      const failed = failedEvents(h, "a");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ stage: "failed", reason: "server", at: T0 + 300_000 });
      expect(server.postsOf("a").length).toBeLessThanOrEqual(20);
      expect(server.postsOf("a").length).toBeGreaterThanOrEqual(10);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(server.postsOf("a").length).toBeLessThanOrEqual(20);
    });
  }

  it("보내기 길만 502이고 다른 요청은 1초마다 성공해도 20건 이하(실제 REST 결과 구독을 이은 채로)", async () => {
    server.sendReply = () => ({ kind: "status", status: 502 });
    const h = start({ random: MIN });
    const ticker = setInterval(() => void otherRequest(), 1_000);
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(301_000);
    clearInterval(ticker);
    expect(server.others).toBeGreaterThanOrEqual(300);
    expect(server.postsOf("a").length).toBeLessThanOrEqual(20);
    expect(failedEvents(h, "a")).toHaveLength(1);
  });

  it("다른 요청이 닿지 못함과 닿음을 0.25초마다 오가도 당겨 보내기는 2초에 한 번까지다(20초에 사다리 6건 + 당김 10건 이하)", async () => {
    server.sendReply = () => ({ kind: "refused" });
    let flip = false;
    server.otherReply = () => {
      flip = !flip;
      return flip ? { kind: "refused" } : { kind: "ok" };
    };
    const h = start({ random: MIN });
    const ticker = setInterval(() => void otherRequest(), 250);
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(20_000);
    clearInterval(ticker);
    expect(server.postsOf("a").length).toBeLessThanOrEqual(17);
  });
});

describe("같은 글은 두 번 들어가지 않고, 모든 시도는 같은 열쇠 · 같은 본문이다", () => {
  it("답을 잃은 성공 3번 뒤 성공: 저장된 글 1개, 요청 4건이 모두 같은 글자", async () => {
    server.sendReply = (_seen, nth) => (nth <= 3 ? { kind: "lost" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(server.stored).toEqual(["a"]);
    const posts = server.postsOf("a");
    expect(posts).toHaveLength(4);
    expect(new Set(posts.map((one) => one.body)).size).toBe(1);
    expect(new Set(posts.map((one) => one.key))).toEqual(new Set(["a"]));
    expect(confirmedAt(h, "a")).toBeDefined();
    expect(failedEvents(h)).toEqual([]);
  });
});

describe("한 대화 안의 순서", () => {
  it("A · B · C를 잇달아 보내고 A만 두 번 실패: 서버가 받은 차례 A · B · C, A 확정 전 B의 요청 0건", async () => {
    server.sendReply = (seen, nth) => (seen.key === "a" && nth <= 2 ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(100);
    h.runner.send(row("b"));
    await vi.advanceTimersByTimeAsync(100);
    h.runner.send(row("c"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.stored).toEqual(["a", "b", "c"]);
    const aConfirmed = confirmedAt(h, "a") as number;
    expect(server.postsOf("b").filter((one) => one.at < aConfirmed)).toEqual([]);
    expect(server.posts.map((one) => one.key)).toEqual(["a", "a", "a", "b", "c"]);
  });

  it("채널이 다르면 서로 기다리지 않는다", async () => {
    server.sendReply = (seen) => (seen.key === "a" ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    h.runner.send(row("x", { channelId: "c2" }));
    await vi.advanceTimersByTimeAsync(10);
    expect(confirmedAt(h, "x")).toBe(T0);
  });
});

describe("거절은 다시 보내지 않고, 뒤 글은 이어서 나간다", () => {
  for (const [status, reason] of [
    [403, "forbidden"],
    [404, "notFound"],
    [400, "rejected"],
  ] as const) {
    it(`${status}: 요청 1건, 곧바로 거절 실패(${reason}), 뒤 글은 확정`, async () => {
      server.sendReply = (seen) => (seen.key === "a" ? { kind: "status", status } : { kind: "ok" });
      const h = start();
      h.runner.send(row("a"));
      h.runner.send(row("b"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.postsOf("a")).toHaveLength(1);
      expect(failedEvents(h, "a")).toEqual([
        expect.objectContaining({ stage: "rejected", reason, at: T0 }),
      ]);
      expect(confirmedAt(h, "b")).toBe(T0);
    });
  }

  it("나가기 전 대화의 글(409 message_before_leave)은 실패 없이 조용히 빠진다", async () => {
    server.sendReply = () => ({ kind: "status", status: 409, code: "message_before_leave" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.postsOf("a")).toHaveLength(1);
    expect(failedEvents(h)).toEqual([]);
    expect(h.events.some((event) => event.type === "dropped" && event.clientMsgId === "a")).toBe(true);
    expect(h.runner.queue().entries).toEqual([]);
  });

  it("서버가 직접 낸 5xx는 세 번까지만, 뒤 글은 이어서 나간다", async () => {
    server.sendReply = (seen) => (seen.key === "a" ? { kind: "status", status: 500 } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    h.runner.send(row("b"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.postsOf("a")).toHaveLength(3);
    expect(failedEvents(h, "a")).toEqual([expect.objectContaining({ stage: "failed", reason: "serverError" })]);
    expect(confirmedAt(h, "b")).toBeDefined();
  });

  it("408 · 504 · 코드 없는 503은 다시 보낸다(두 번 실패 뒤 성공, 요청 3건, 실패 0)", async () => {
    for (const status of [408, 504, 503]) {
      const local = new FakeServer();
      local.install();
      local.sendReply = (_seen, nth) => (nth <= 2 ? { kind: "status", status } : { kind: "ok" });
      server = local;
      const h = start();
      h.runner.send(row(`k${status}`));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(local.postsOf(`k${status}`)).toHaveLength(3);
      expect(failedEvents(h)).toEqual([]);
    }
  });

  it("코드 있는 503은 서버가 직접 낸 5xx다(세 번까지만)", async () => {
    server.sendReply = () => ({ kind: "status", status: 503, code: "storage_unavailable" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.postsOf("a")).toHaveLength(3);
  });
});

describe("429는 서버가 말한 만큼 기다린다", () => {
  it("Retry-After: 3이면 3초 전 요청 0건 - 그 사이 다른 요청의 성공 · 소켓 신호를 흘려 넣어도", async () => {
    server.sendReply = (_seen, nth) => (nth === 1 ? { kind: "status", status: 429, retryAfter: "3" } : { kind: "ok" });
    server.otherReply = () => (Date.now() < T0 + 1_000 ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    const ticker = setInterval(() => void otherRequest(), 250);
    h.runner.socketChanged(false);
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(1_500);
    h.runner.socketChanged(true);
    h.runner.deviceOnlineChanged(true);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(server.postsOf("a").map((one) => one.at)).toEqual([T0]);
    await vi.advanceTimersByTimeAsync(10);
    clearInterval(ticker);
    expect(server.postsOf("a").map((one) => one.at)).toEqual([T0, T0 + 3_000]);
    expect(failedEvents(h)).toEqual([]);
  });

  it("말한 기다림이 5분을 넘기면 그 자리에서 실패", async () => {
    server.sendReply = () => ({ kind: "status", status: 429, retryAfter: "301" });
    const h = start();
    h.runner.send(row("a"));
    h.runner.send(row("b"));
    await vi.advanceTimersByTimeAsync(10);
    expect(failedEvents(h, "a")).toEqual([expect.objectContaining({ stage: "failed", reason: "busy", at: T0 })]);
    // 5분을 다 쓴 실패라서 줄 선 뒤 글도 함께 실패한다.
    expect(failedEvents(h, "b")).toEqual([expect.objectContaining({ stage: "failed", at: T0 })]);
    expect(server.postsOf("b")).toEqual([]);
  });
});

describe("5분을 다 쓴 앞 글 · 기기 오프라인", () => {
  it("앞 글이 5분을 다 쓰고 실패하면 줄 선 뒤 글도 함께 실패하고, 실패한 글은 새 글을 막지 않는다", async () => {
    server.sendReply = (seen) => (seen.key === "a" ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(60_000);
    h.runner.send(row("b"));
    await vi.advanceTimersByTimeAsync(240_001);
    expect(failedEvents(h).map((event) => [event.clientMsgId, event.at])).toEqual([
      ["a", T0 + 300_000],
      ["b", T0 + 300_000],
    ]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.postsOf("b")).toEqual([]);
    h.runner.send(row("c"));
    await vi.advanceTimersByTimeAsync(10);
    expect(confirmedAt(h, "c")).toBe(T0 + 420_001);
  });

  it("기기가 오프라인이면 요청 0건, 온라인이 되면 0.5초 안에 1건", async () => {
    const h = start({ online: false });
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(server.posts).toEqual([]);
    h.online.value = true;
    h.runner.deviceOnlineChanged(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(server.postsOf("a")).toHaveLength(1);
    expect(confirmedAt(h, "a")).toBeLessThanOrEqual(T0 + 30_500);
  });

  it("오프라인인 채로 5분이 지나면 실패(오프라인), 요청 0건", async () => {
    const h = start({ online: false });
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(300_001);
    expect(server.posts).toEqual([]);
    expect(failedEvents(h, "a")).toEqual([expect.objectContaining({ stage: "failed", reason: "offline", at: T0 + 300_000 })]);
  });

  it("기다리는 중에 오프라인 → 온라인이 되면 남은 간격을 버리고 곧바로 보낸다(사다리라면 12.4초)", async () => {
    server.sendReply = (seen) => (seen.at < T0 + 7_000 ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(6_500);
    expect(server.postsOf("a").map((one) => one.at - T0)).toEqual([0, 400, 1_200, 2_800, 6_000]);
    h.online.value = false;
    h.runner.deviceOnlineChanged(false);
    await vi.advanceTimersByTimeAsync(1_500);
    h.online.value = true;
    h.runner.deviceOnlineChanged(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.postsOf("a").map((one) => one.at - T0)).toEqual([0, 400, 1_200, 2_800, 6_000, 8_000]);
    expect(confirmedAt(h, "a")).toBe(T0 + 8_000);
  });

  it("다른 요청이 닿지 못했다가 서버가 답하면(실제 구독) 기다리던 글을 곧바로 보낸다(사다리라면 12.4초)", async () => {
    server.sendReply = (seen) => (seen.at < T0 + 10_000 ? { kind: "refused" } : { kind: "ok" });
    server.otherReply = () => (Date.now() < T0 + 10_000 ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(9_000);
    await otherRequest();
    await vi.advanceTimersByTimeAsync(1_000);
    await otherRequest();
    await vi.advanceTimersByTimeAsync(10);
    expect(server.postsOf("a").map((one) => one.at - T0)).toEqual([0, 400, 1_200, 2_800, 6_000, 10_000]);
    expect(confirmedAt(h, "a")).toBe(T0 + 10_000);
  });
});

describe("지우기", () => {
  it("기다리는 중인 글을 지우면 그 뒤 요청 0건, 보내는 중인 글은 지우지 않는다", async () => {
    let release: (() => void) | null = null;
    server.sendReply = () => ({ kind: "refused" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.runner.queue().entries[0]?.stage).toBe("waiting");
    const before = server.posts.length;
    expect(h.runner.discard("a")).toEqual({ discarded: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.posts.length).toBe(before);

    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (release = () => resolve(new Response("{}", { status: 201 })))));
    h.runner.send(row("b"));
    expect(h.runner.queue().entries[0]?.stage).toBe("sending");
    expect(h.runner.discard("b")).toEqual({ discarded: false, refused: "sending" });
    (release as unknown as () => void)();
    await vi.advanceTimersByTimeAsync(10);
    expect(confirmedAt(h, "b")).toBeDefined();
  });

  it("실패한 글을 지우면 줄에서 빠진다", async () => {
    server.sendReply = () => ({ kind: "status", status: 403 });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.runner.discard("a")).toEqual({ discarded: true });
    expect(h.runner.queue().entries).toEqual([]);
  });
});

describe("손으로 다시 보내기", () => {
  it("실패한 글을 다시 보내면 새 5분으로 줄 끝에 선다(같은 열쇠)", async () => {
    server.sendReply = (seen) => (Date.now() < T0 + 300_000 || seen.key !== "a" ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("a"));
    await vi.advanceTimersByTimeAsync(300_001);
    expect(failedEvents(h, "a")).toHaveLength(1);
    expect(h.runner.resend("a")).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(confirmedAt(h, "a")).toBe(T0 + 300_001);
    expect(new Set(server.postsOf("a").map((one) => one.body)).size).toBe(1);
  });
});

describe("「이모티콘 + 글」 묶음의 순서는 이 줄 안에서도 그대로다", () => {
  it("묶음의 앞이 거절되면 뒤 메시지는 보내지 않고 함께 실패, 묶음 밖의 다음 글은 이어서 나간다", async () => {
    server.sendReply = (seen) => (seen.key === "e" ? { kind: "status", status: 403 } : { kind: "ok" });
    const h = start();
    h.runner.send(row("e", { body: ":wave:" }));
    h.runner.send(row("t", { after: "e" }));
    h.runner.send(row("n"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.postsOf("t")).toEqual([]);
    expect(failedEvents(h, "t")).toHaveLength(1);
    expect(confirmedAt(h, "n")).toBeDefined();
  });

  it("뒤 메시지에서 다시 보내기를 눌러도 앞 메시지부터 나가고, 그 채널을 막지 않는다", async () => {
    server.sendReply = (seen) => (seen.key === "e" ? { kind: "status", status: 403 } : { kind: "ok" });
    const h = start();
    h.runner.send(row("e", { body: ":wave:" }));
    h.runner.send(row("t", { after: "e" }));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.runner.resend("t")).toBe(true);
    h.runner.send(row("n"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.postsOf("e")).toHaveLength(2);
    expect(server.postsOf("t")).toEqual([]);
    expect(confirmedAt(h, "n")).toBe(T0 + 10);
  });

  it("묶음의 앞이 확정되면 뒤 메시지가 곧이어 나간다", async () => {
    server.sendReply = (seen, nth) => (seen.key === "e" && nth === 1 ? { kind: "refused" } : { kind: "ok" });
    const h = start();
    h.runner.send(row("e", { body: ":wave:" }));
    h.runner.send(row("t", { after: "e" }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.stored).toEqual(["e", "t"]);
  });
});

describe("이 기기에 남긴 글을 되살린다", () => {
  function stored(firstSentAt: number, state: "active" | "failed" | "rejected" = "active"): StoredFailedSend {
    return {
      row: row("a", { createdAtMs: firstSentAt }),
      kind: null,
      atMs: firstSentAt,
      send: { firstSentAt, attempts: 2, serverErrors: 0, state, reason: "server", owner: "tab-a", aliveAt: firstSentAt },
    };
  }

  it("처음 보낸 때로부터 4분이면 이어 보낸다", async () => {
    const store = memoryStore();
    store.write(stored(T0 - 240_000));
    const h = start({ store });
    h.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.postsOf("a")).toHaveLength(1);
    expect(confirmedAt(h, "a")).toBe(T0);
    expect(store.raw.has("a")).toBe(false);
  });

  it("6분이면 실패 줄이고 요청 0건 · 거절이었던 글 · 옛 꼴도 실패 줄", async () => {
    const store = memoryStore();
    const h = start({ store });
    const old = { row: row("o"), kind: "server" as const, atMs: T0 };
    h.runner.restore([
      stored(T0 - 360_000),
      { ...stored(T0 - 10_000, "rejected"), row: row("r") },
      old,
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.posts).toEqual([]);
    expect(h.runner.queue().entries.map((entry) => [entry.clientMsgId, entry.stage])).toEqual([
      ["a", "failed"],
      ["r", "rejected"],
      ["o", "failed"],
    ]);
  });

  it("보낸 때부터 저장본이 있고, 확정되면 지워진다", async () => {
    server.sendReply = (_seen, nth) => (nth === 1 ? { kind: "refused" } : { kind: "ok" });
    const store = memoryStore();
    const h = start({ store });
    h.runner.send(row("a"));
    expect(store.read("a")?.send).toMatchObject({ state: "active", owner: "tab-a", firstSentAt: T0, attempts: 1 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(confirmedAt(h, "a")).toBeDefined();
    expect(store.raw.has("a")).toBe(false);
  });
});

describe("같은 저장소를 보는 실행기 둘", () => {
  it("한 글의 요청은 주인 쪽에서만 나간다", async () => {
    server.sendReply = () => ({ kind: "refused" });
    const store = memoryStore();
    const a = start({ owner: "tab-a", store });
    a.runner.send(row("a"));
    const b = start({ owner: "tab-b", store });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(120_000);
    const owners = new Set(server.postsOf("a").map((one) => one.owner));
    expect(owners).toEqual(new Set(["tab-a"]));
    expect(server.postsOf("a").length).toBeGreaterThan(5);
  });

  it("한쪽에서 지우면 다른 쪽 요청 0건, 다른 쪽은 멈춘다", async () => {
    server.sendReply = () => ({ kind: "refused" });
    const store = memoryStore();
    const a = start({ owner: "tab-a", store });
    a.runner.send(row("a"));
    const b = start({ owner: "tab-b", store });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(b.runner.discard("a")).toEqual({ discarded: true });
    const count = server.posts.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.posts.length).toBe(count);
    expect(a.events.some((event) => event.type === "gone" && event.clientMsgId === "a")).toBe(true);
    expect(a.runner.queue().entries).toEqual([]);
  });

  it("다른 쪽의 요청이 날아가는 동안은 지우기를 거절하고(표지의 「보내는 중」), 날아가는 요청이 끝난 뒤에 지우면 그쪽 요청 0건 (#6804)", async () => {
    // A의 요청은 3초 뒤에 서버에 닿는다(그때 저장). 그 사이 B가 지우면 지운 글이 서버에 들어간다 - 그래서 거절해야 한다.
    server.sendDelayMs = 3_000;
    server.sendReply = () => ({ kind: "refused" });
    const store = memoryStore();
    const a = start({ owner: "tab-a", store });
    a.runner.send(row("a"));
    const b = start({ owner: "tab-b", store });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(1_000);
    // A의 첫 요청이 날아가는 중: 저장된 표지에 적혀 있고, B는 지우지 않는다.
    expect(store.read("a")?.send).toMatchObject({ owner: "tab-a", inFlight: true });
    const observed = b.runner.queue().entries[0];
    expect(observed.inFlightElsewhere).toBe(true);
    expect(a.runner.queue().entries[0].inFlightElsewhere).toBe(false);
    expect(b.runner.discard("a")).toEqual({ discarded: false, refused: "sending" });
    expect(store.read("a")).not.toBeNull();
    // 요청이 끝나 A가 기다리는 중이 되면 표지에서 내려가고, 그때는 지울 수 있다. 지운 뒤 A의 요청은 0건이다.
    await vi.advanceTimersByTimeAsync(2_100);
    expect(store.read("a")?.send?.inFlight).toBeUndefined();
    expect(observed.inFlightElsewhere).toBe(false);
    const discardedAt = Date.now();
    expect(b.runner.discard("a")).toEqual({ discarded: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.posts.filter((one) => one.at >= discardedAt)).toEqual([]);
    expect(server.stored).toEqual([]);
    expect(a.runner.queue().entries).toEqual([]);
  });

  it("멈춘 실패 줄에서도 다른 창 표지가 20초를 넘기면 풀리고 모두 지우기 수가 맞는다 (#6887)", async () => {
    const store = memoryStore();
    const b = start({ owner: "tab-b", store, online: false });
    const records: StoredFailedSend[] = ["a", "b", "c"].map((key) => ({
      row: row(key, { status: "failed" }),
      kind: "server",
      atMs: T0,
      send: {
        firstSentAt: T0, attempts: 1, serverErrors: 0, state: key === "c" ? "rejected" : "failed",
        reason: "server", owner: "tab-b", aliveAt: T0,
      },
    }));
    for (const record of records) store.write(record);
    b.runner.restore(records);
    b.runner.send(row("waiting"));
    const entries = b.runner.queue().entries;
    expect(entries.map((entry) => entry.inFlightElsewhere)).toEqual([false, false, false, false]);
    expect(countDiscardableSends(entries)).toBe(3);

    // 다른 창이 실패한 글을 다시 보내다 사라진다. 이 창의 단계는 그대로다.
    const a = start({ owner: "tab-a", store });
    a.runner.restore(records);
    server.sendDelayMs = 1_000;
    expect(a.runner.resend("a")).toBe(true);
    a.runner.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(b.runner.queue().entries).toBe(entries);
    expect(entries[0].inFlightElsewhere).toBe(true);
    const count = countDiscardableSends(entries);
    expect(count).toBe(2);
    const removed = entries.filter((entry) => !isActiveStage(entry.stage) && b.runner.discard(entry.clientMsgId).discarded);
    expect(removed.map((entry) => entry.clientMsgId)).toEqual(["b", "c"]);
    expect(removed).toHaveLength(count);

    await vi.advanceTimersByTimeAsync(1);
    expect(entries[0].inFlightElsewhere).toBe(false);
    expect(countDiscardableSends(b.runner.queue().entries)).toBe(1);
    expect(b.runner.discard("a")).toEqual({ discarded: true });
    expect(countDiscardableSends(b.runner.queue().entries)).toBe(0);
    expect(server.posts.map((post) => post.key)).toEqual(["a"]);
  });

  it("「보내는 중」 표지도 주인이 20초 넘게 소식이 없으면 보지 않는다(지울 수 있다) (#6804)", async () => {
    const store = memoryStore();
    const first = T0 - 30_000;
    store.write({
      row: row("a", { createdAtMs: first }),
      kind: null,
      atMs: first,
      send: { firstSentAt: first, attempts: 1, serverErrors: 0, state: "active", reason: null, owner: "tab-z", aliveAt: first, inFlight: true },
    });
    const b = start({ owner: "tab-b", store, online: false });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    expect(b.runner.discard("a")).toEqual({ discarded: true });
    expect(store.read("a")).toBeNull();
  });

  it("다른 쪽이 이미 다시 보내는 글은 이쪽의 손 다시 보내기가 표지를 가로채지 않는다 (#6804)", async () => {
    server.sendReply = () => ({ kind: "refused" });
    const store = memoryStore();
    const first = T0;
    // B는 이 글을 실패로 들고 있고(옛 저장본에서 되살림), A는 그 사이 다시 보내기 시작했다.
    const b = start({ owner: "tab-b", store, online: false });
    store.write({
      row: row("a", { createdAtMs: first }),
      kind: "server",
      atMs: first,
      send: { firstSentAt: first - 400_000, attempts: 3, serverErrors: 0, state: "failed", reason: "server", owner: "tab-b", aliveAt: first },
    });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    const taken = store.read("a") as StoredFailedSend;
    store.write({ ...taken, send: { ...(taken.send as NonNullable<StoredFailedSend["send"]>), state: "active", owner: "tab-a", aliveAt: Date.now() } });
    expect(b.runner.resend("a")).toBe(false);
    expect(store.read("a")?.send?.owner).toBe("tab-a");
    // 양성 대조: 그 주인이 20초 넘게 소식이 없으면 이쪽이 다시 보낼 수 있다.
    await vi.advanceTimersByTimeAsync(20_001);
    expect(b.runner.resend("a")).toBe(true);
  });

  it("늦게 깬 옛 주인은 다른 주인의 표지를 덮지 않고 물러난다", async () => {
    server.sendReply = () => ({ kind: "refused" });
    const store = memoryStore();
    const a = start({ owner: "tab-a", store });
    a.runner.send(row("a"));
    // 다음 살아 있음(5초) 바로 앞에 다른 주인의 표지가 선다: 살아 있음을 적는 길이 그 표지를 덮으면 6초의 시도가 나간다.
    await vi.advanceTimersByTimeAsync(4_900);
    const planted = store.read("a") as StoredFailedSend;
    store.write({ ...planted, send: { ...(planted.send as NonNullable<StoredFailedSend["send"]>), owner: "tab-z", aliveAt: Date.now() } });
    const count = server.posts.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(server.posts.length).toBe(count);
    expect(store.read("a")?.send?.owner).toBe("tab-z");
  });

  it("주인이 사라지면 20초 뒤 다른 쪽이 이어받는다(같은 열쇠 · 같은 본문, 그 전 요청 0건)", async () => {
    server.sendReply = (seen) => (seen.owner === "tab-a" ? { kind: "refused" } : { kind: "ok" });
    const store = memoryStore();
    const a = start({ owner: "tab-a", store });
    a.runner.send(row("a"));
    const b = start({ owner: "tab-b", store });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(7_000);
    a.runner.stop();
    const lastAlive = store.read("a")?.send?.aliveAt as number;
    await vi.advanceTimersByTimeAsync(19_000);
    expect(server.posts.filter((one) => one.owner === "tab-b")).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    const fromB = server.posts.filter((one) => one.owner === "tab-b");
    expect(fromB).toHaveLength(1);
    expect(fromB[0].at - lastAlive).toBeGreaterThan(20_000);
    expect(fromB[0].at - lastAlive).toBeLessThanOrEqual(20_001 + 5);
    expect(confirmedAt(b, "a")).toBeDefined();
    expect(new Set(server.postsOf("a").map((one) => JSON.parse(one.body).body))).toEqual(new Set(["본문 a"]));
  });
});

describe("서버가 「0초 뒤에 다시」를 줘도 사다리보다 자주 두드리지 않는다", () => {
  for (const [name, random] of [["가장 짧은 간격", MIN], ["가장 긴 간격", MAX]] as const) {
    it(`429 Retry-After: 0이 내내 와도 · ${name}: 5분 동안 요청 20건 이하, 실패는 정확히 5분에(이유 busy)`, async () => {
      let h: Harness | null = null;
      server.sendReply = (_seen, nth) => {
        // 답마다 곧바로 다시 나가는 줄은 가짜 시계가 한 칸도 가지 않은 채 끝없이 돈다: 50건에서 끊어 시험이 빨갛게 끝나게 한다.
        if (nth > 50) h?.runner.stop();
        return { kind: "status", status: 429, retryAfter: "0" };
      };
      h = start({ random });
      h.runner.send(row("a"));
      // 처음 2초에 사다리만큼(0 · 0.4~0.6 · 1.2~1.8초) - 답마다 곧바로 다시 나가면 여기서 수천 건이다.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.postsOf("a").length).toBeLessThanOrEqual(3);
      await vi.advanceTimersByTimeAsync(297_999);
      expect(failedEvents(h)).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      expect(failedEvents(h, "a")).toEqual([expect.objectContaining({ stage: "failed", reason: "busy", at: T0 + 300_000 })]);
      const posts = server.postsOf("a");
      expect(posts.length).toBeLessThanOrEqual(20);
      expect(posts.length).toBeGreaterThanOrEqual(10);
      if (random === MIN) expect(posts.slice(0, 5).map((one) => one.at - T0)).toEqual([0, 400, 1_200, 2_800, 6_000]);
    });
  }
});

describe("「닿지 못함 · 닿음」이 짧게 오가도 한 글의 요청 수에는 굳은 상한이 있다", () => {
  for (const [name, random] of [["가장 짧은 간격", MIN], ["가장 긴 간격", MAX]] as const) {
    it(`소켓이 2초마다 끊겼다 붙는 5분 · ${name}: 한 글의 요청 20건 이하, 실패는 5분에`, async () => {
      server.sendReply = () => ({ kind: "refused" });
      const h = start({ random });
      let connected = true;
      const flapper = setInterval(() => {
        connected = !connected;
        h.runner.socketChanged(connected);
      }, 1_000);
      h.runner.send(row("a"));
      await vi.advanceTimersByTimeAsync(299_999);
      expect(failedEvents(h)).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      clearInterval(flapper);
      const failed = failedEvents(h, "a");
      expect(failed).toHaveLength(1);
      // 5분 그 순간에 신호가 겹치면 그 신호가 부른 다음 차례(1ms 뒤)에 실패로 선다.
      expect(failed[0].at - T0).toBeGreaterThanOrEqual(300_000);
      expect(failed[0].at - T0).toBeLessThanOrEqual(300_001);
      expect(server.postsOf("a").length).toBeLessThanOrEqual(20);
    });
  }
});

describe("주인 표지 · 이어받기의 가장자리", () => {
  function staleRecord(owner: string, aliveAt: number, firstSentAt: number): StoredFailedSend {
    return {
      row: row("a", { createdAtMs: firstSentAt }),
      kind: null,
      atMs: firstSentAt,
      send: { firstSentAt, attempts: 1, serverErrors: 0, state: "active", reason: "server", owner, aliveAt },
    };
  }

  it("이어받으려고 표지를 쓴 바로 뒤에 다른 실행기의 표지가 서면 물러난다(요청 0건, 그쪽 표지 그대로)", async () => {
    const store = memoryStore();
    store.write(staleRecord("tab-z", T0 - 30_000, T0 - 30_000));
    let rivalPlanted = false;
    const racing: SendStore = {
      read: (key) => store.read(key),
      remove: (key) => store.remove(key),
      write: (entry) => {
        const ok = store.write(entry);
        if (!rivalPlanted && entry.send?.owner === "tab-b") {
          // 같은 때 낡은 표지를 본 다른 창이 곧이어 자기 표지를 적었다.
          rivalPlanted = true;
          store.write({ ...entry, send: { ...entry.send, owner: "tab-y", aliveAt: Date.now() } });
        }
        return ok;
      },
    };
    const b = start({ owner: "tab-b", store: racing });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(rivalPlanted).toBe(true);
    expect(server.posts.filter((one) => one.owner === "tab-b")).toEqual([]);
    expect(store.read("a")?.send?.owner).toBe("tab-y");
    // 그쪽이 소식이 없으면 20초 뒤에는 이어받는다(영영 멈추지 않는다).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.posts.filter((one) => one.owner === "tab-b")).toHaveLength(1);
    expect(confirmedAt(b, "a")).toBeDefined();
  });

  it("기기 시계가 뒤로 가 살아 있음 시각이 한 시간 뒤로 적혀 있어도 주인이 없으면 곧바로 이어받는다", async () => {
    const store = memoryStore();
    store.write(staleRecord("tab-z", T0 + 3_600_000, T0 - 1_000));
    const b = start({ owner: "tab-b", store });
    b.runner.restore([store.read("a") as StoredFailedSend]);
    await vi.advanceTimersByTimeAsync(10);
    expect(server.posts.filter((one) => one.owner === "tab-b")).toHaveLength(1);
    expect(confirmedAt(b, "a")).toBe(T0);
    expect(failedEvents(b)).toEqual([]);
  });
});
