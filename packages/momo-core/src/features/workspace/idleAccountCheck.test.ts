import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountLedger, LedgerRow } from "../../lib/accountSet";
import { authedRequest } from "../../lib/api";
import { installCoreHost, resetCoreHost, type AccountPort, type SessionPort } from "../../runtime/host";
import {
  IDLE_CHECK_INTERVAL_MS,
  IDLE_ROTATION_MIN_GAP_MS,
  createIdleAccountChecker,
  idleCounts,
  readIdleCounts,
  type IdleAccountChecker,
  type IdleCheckHost,
  type IdleCheckState,
} from "./idleAccountCheck";

// ADR-0227 D10 · O-7 · 닫힌 목록 (#6829): 쉬는 칸의 안 읽은 수 확인기. 가짜 시계로 잰다. 나간 요청은 모두
// 전역 fetch 하나로 모아(회전도 같은 fetch를 지난다) 닫힌 목록 · 칸 · 시각을 대조한다.

const ORIGIN = "https://oort.example";
const ELSEWHERE = "https://other.example";
const T0 = Date.UTC(2026, 11, 11, 0, 0, 0);
const MIN = 60_000;
const ACCESS_LIFE_MS = 15 * MIN;

const wsOf = (slot: number) => `00000000-0000-0000-0000-00000000000${slot}`;

function jwt(expMs: number, tag: string): string {
  const payload = btoa(JSON.stringify({ exp: Math.floor(expMs / 1000), tag }))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `h.${payload}.s`;
}

interface SlotSide {
  access: string | null;
  refresh: string;
  refreshSeq: number;
  origin: string | null;
  base: string;
  rotations: number;
  expired: number;
  locks: number;
  /** 잠금을 이만큼 쥔 뒤에 회전한다. */
  lockDelayMs: number;
  /** 거절 때 웹 포트처럼 장부의 줄을 「다시 로그인 필요」로 바꾸는가. */
  flipOnExpire: boolean;
  /** 서버가 이 칸에 준 접근 토큰들. */
  issued: string[];
}

interface Call {
  method: string;
  path: string;
  origin: string;
  auth: string | null;
  /** 요청이 어느 칸의 것인지: 경로의 워크스페이스 · 회전 본문의 토큰으로 가린다. */
  slot: number | null;
  at: number;
}

type ReadMode = "ok" | 401 | 403 | 404 | 500 | "hang" | "slow";
type RefreshMode = "ok" | "reject" | "down" | { status: 429 | 503; retryAfter?: string };

let ledger: AccountLedger;
let current: number;
let foreground: boolean;
let fgListeners: Set<(fg: boolean) => void>;
let sides: Map<number, SlotSide>;
let ports: Map<number, AccountPort>;
let calls: Call[];
let rotationStarts: number[];
let readMode: Map<number, ReadMode>;
let refreshMode: Map<number, RefreshMode>;
let readRows: Map<number, unknown[]>;
let inboxUnread: Map<number, number>;
let checker: IdleAccountChecker | null;
/** 서버가 주는 접근 토큰의 수명. */
let accessLifeMs: number;
/** 서버가 만료를 읽을 수 없는 토큰을 준다. */
let opaqueTokens: boolean;
let ledgerReads: number;

function row(slot: number, extra: Partial<LedgerRow> = {}): LedgerRow {
  return {
    slot,
    generation: `g${slot}`,
    origin: ORIGIN,
    base: ORIGIN,
    workspaceId: wsOf(slot),
    memberId: `m-${slot}`,
    addedAtMs: T0,
    state: "ok",
    ...extra,
  };
}

function port(slot: number): AccountPort {
  const side = sides.get(slot)!;
  return {
    getAccessToken: () => side.access,
    getRefreshToken: () => side.refresh,
    getPersistedSession: () => ({
      refreshToken: side.refresh,
      realtimeWebSocketUrl: "wss://oort.example/ws",
      member: { id: `m-${slot}`, workspaceId: wsOf(slot), kind: "human", displayName: "김도현", handle: "dohyeon" },
    }),
    applyLogin: () => {},
    applyRotation: (access, refresh) => {
      side.access = access;
      side.refresh = refresh;
      side.rotations += 1;
    },
    // 웹 포트와 같다(clients/web/src/lib/session.ts portFor): 쉬는 칸의 거절은 그 줄만 「다시 로그인 필요」.
    markAuthExpired: () => {
      side.expired += 1;
      if (slot !== current && side.flipOnExpire) {
        ledger = { ...ledger, rows: ledger.rows.map((line) => (line.slot === slot ? { ...line, state: "reauth" } : line)) };
      }
    },
    clearSession: () => {},
    exclusiveRotation: async (work) => {
      rotationStarts.push(Date.now() - T0);
      side.locks += 1;
      if (side.lockDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, side.lockDelayMs));
      return work();
    },
    accountOrigin: () => side.origin,
    accountBase: () => side.base,
  };
}

function setup(count: number, idleAccess: "none" | "live" = "none"): void {
  ledger = { version: 1, rows: [], lastSlot: 1 };
  sides = new Map();
  ports = new Map();
  for (let slot = 1; slot <= count; slot++) {
    ledger.rows.push(row(slot));
    sides.set(slot, {
      access: slot === 1 || idleAccess === "live" ? jwt(T0 + ACCESS_LIFE_MS, `at-${slot}`) : null,
      refresh: `rt-${slot}-0`,
      refreshSeq: 0,
      origin: ORIGIN,
      base: ORIGIN,
      rotations: 0,
      expired: 0,
      locks: 0,
      lockDelayMs: 0,
      flipOnExpire: true,
      issued: [],
    });
    ports.set(slot, port(slot));
    readMode.set(slot, "ok");
    refreshMode.set(slot, "ok");
  }
}

function slotOfPath(path: string): number | null {
  const match = /^\/v1\/workspaces\/0{8}-0{4}-0{4}-0{4}-0{11}(\d)\//.exec(path);
  return match ? Number(match[1]) : null;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const method = (init.method ?? "GET").toUpperCase();
  const path = `${url.pathname}${url.search}`;
  const auth = new Headers(init.headers).get("Authorization");
  let slot = slotOfPath(path);
  let body: { refreshToken?: string } = {};
  if (typeof init.body === "string") body = JSON.parse(init.body) as { refreshToken?: string };
  if (path === "/v1/auth/refresh") {
    const match = /^rt-(\d)-(\d+)$/.exec(body.refreshToken ?? "");
    slot = match ? Number(match[1]) : null;
  }
  calls.push({ method, path, origin: url.origin, auth, slot, at: Date.now() });
  if (path === "/v1/auth/refresh" && slot !== null) {
    const side = sides.get(slot)!;
    const mode = refreshMode.get(slot);
    if (mode === "reject") return json(401, { error: { code: "refresh_token_invalid", message: "no" } });
    if (mode === "down") throw new TypeError("offline");
    if (typeof mode === "object") {
      const response = json(mode.status, {});
      if (mode.retryAfter) response.headers.set("Retry-After", mode.retryAfter);
      return response;
    }
    side.refreshSeq += 1;
    const accessToken = opaqueTokens
      ? `at-${slot}-${side.refreshSeq}`
      : jwt(Date.now() + accessLifeMs, `at-${slot}-${side.refreshSeq}`);
    side.issued.push(accessToken);
    return json(200, { accessToken, refreshToken: `rt-${slot}-${side.refreshSeq}` });
  }
  if (slot !== null && slot !== current) {
    const mode = readMode.get(slot) ?? "ok";
    if (mode === "hang") {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (mode !== "ok" && mode !== "slow") return json(mode, { error: { code: "x", message: "x" } });
    // 답의 내용은 요청이 나간 때의 값이다(늦은 답이 무엇을 싣는지 가릴 수 있게).
    const rows = readRows.get(slot) ?? [];
    const unread = inboxUnread.get(slot) ?? 0;
    if (mode === "slow") await new Promise((resolve) => setTimeout(resolve, 5_000));
    if (path.endsWith("/read-state")) return json(200, { read_states: rows });
    if (path.endsWith("/inbox?limit=1")) return json(200, { items: [], nextCursor: null, unreadCount: unread });
  }
  return json(200, {});
}

function facade(): SessionPort {
  const cur = () => ports.get(current)!;
  return {
    getAccessToken: () => cur().getAccessToken(),
    getRefreshToken: () => cur().getRefreshToken(),
    getPersistedSession: () => cur().getPersistedSession(),
    applyLogin: (r) => cur().applyLogin(r),
    applyRotation: (a, b) => cur().applyRotation(a, b),
    markAuthExpired: () => cur().markAuthExpired(),
    clearSession: () => cur().clearSession(),
    accountOrigin: () => cur().accountOrigin?.() ?? null,
    accountBase: () => cur().accountBase?.() ?? ORIGIN,
    currentAccount: () => cur(),
  };
}

function host(): IdleCheckHost {
  return {
    ledger: () => {
      ledgerReads += 1;
      return ledger;
    },
    currentSlot: () => current,
    accountOf: (slot) => ports.get(slot)!,
    foreground: {
      isForeground: () => foreground,
      subscribe: (onChange) => {
        fgListeners.add(onChange);
        return () => {
          fgListeners.delete(onChange);
        };
      },
    },
  };
}

function setForeground(next: boolean): void {
  foreground = next;
  for (const listener of [...fgListeners]) listener(next);
}

function startChecker(): IdleAccountChecker {
  checker = createIdleAccountChecker(host());
  checker.start();
  return checker;
}

const idleCalls = () => calls.filter((call) => call.slot !== null && call.slot !== 1);
const reads = (list: Call[]) => list.filter((call) => call.method === "GET");
const refreshes = (list: Call[], slot?: number) =>
  list.filter((call) => call.path === "/v1/auth/refresh" && (slot === undefined || call.slot === slot));

/** 어느 60초 창에서든 가장 많이 나간 요청 수. */
function maxPerMinute(list: Call[]): number {
  let max = 0;
  for (const call of list) {
    const inWindow = list.filter((other) => other.at >= call.at && other.at < call.at + MIN).length;
    max = Math.max(max, inWindow);
  }
  return max;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  calls = [];
  rotationStarts = [];
  current = 1;
  foreground = true;
  fgListeners = new Set();
  readMode = new Map();
  refreshMode = new Map();
  readRows = new Map();
  inboxUnread = new Map();
  checker = null;
  accessLifeMs = ACCESS_LIFE_MS;
  opaqueTokens = false;
  ledgerReads = 0;
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  installCoreHost({ apiBase: () => ORIGIN, absoluteApiBase: () => ORIGIN, buildMode: () => "test", session: facade() });
});

afterEach(() => {
  checker?.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetCoreHost();
});

describe("네 상태 — 수는 「준비됨」에만", () => {
  it("모름 · 불러오는 중 · 오류에서는 수를 꺼낼 길이 없다", () => {
    const states: IdleCheckState[] = [
      { kind: "unknown" },
      { kind: "loading" },
      { kind: "error", reason: "server" },
    ];
    for (const state of states) expect(idleCounts(state)).toBeNull();
    const ready: IdleCheckState = { kind: "ready", counts: { needsMe: 0, hasUnread: false, inboxUnread: 0 }, checkedAtMs: T0 };
    expect(idleCounts(ready)).toEqual({ needsMe: 0, hasUnread: false, inboxUnread: 0 });
    const peek = (state: IdleCheckState) =>
      // @ts-expect-error — the union carries counts on "ready" only
      state.counts;
    expect(peek({ kind: "error", reason: "server" })).toBeUndefined();
    // @ts-expect-error — an error state cannot be built with counts
    const forged: IdleCheckState = { kind: "error", reason: "server", counts: { needsMe: 0, hasUnread: false, inboxUnread: 0 } };
    expect(forged.kind).toBe("error");
  });

  it("수는 사이드바와 같은 함수로 센다(멘션 합 · 표시한 안 읽음 포함)", () => {
    const base = { lastReadSeq: 10, latestSeq: 10, unreadCount: 0, mentionCount: 0, markedUnreadBeforeSeq: null };
    expect(readIdleCounts([{ channelId: "a", ...base }], 0)).toEqual({ needsMe: 0, hasUnread: false, inboxUnread: 0 });
    expect(
      readIdleCounts(
        [
          { channelId: "a", ...base, latestSeq: 12, unreadCount: 2, mentionCount: 1 },
          { channelId: "b", ...base, mentionCount: 2 },
        ],
        7
      )
    ).toEqual({ needsMe: 3, hasUnread: true, inboxUnread: 7 });
    // 「안 읽음으로 표시」만 된 채널도 안 읽은 글이 있다(ADR-0178 — composedUnreadCount).
    expect(readIdleCounts([{ channelId: "a", ...base, markedUnreadBeforeSeq: 9 }], 0).hasUnread).toBe(true);
  });
});

describe("앞에 있을 때만", () => {
  it("로그인이 하나면 요청도 예약도 0이다(I-6)", async () => {
    setup(1);
    startChecker();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("뒤에 있으면 요청 0건, 앞으로 오면 묻고, 다시 뒤로 가면 멈춘다", async () => {
    setup(3);
    foreground = false;
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(calls).toEqual([]);
    expect(c.stateOf(2)).toEqual({ kind: "unknown" });

    setForeground(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads(idleCalls()).length).toBe(4);
    expect(c.stateOf(2).kind).toBe("ready");

    setForeground(false);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(calls.length).toBe(before);
  });

  it("갱신을 기다리는 사이 뒤로 가면, 알림보다 먼저 알아챘어도 「불러오는 중」에 멈추지 않는다 (#8183)", async () => {
    setup(2);
    sides.get(2)!.lockDelayMs = 1_000;
    const c = startChecker();
    expect(c.stateOf(2).kind).toBe("loading");
    // 창은 이미 뒤에 있고, 그 사건은 아직 오지 않았다.
    foreground = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reads(idleCalls())).toHaveLength(0);
    expect(c.stateOf(2).kind).toBe("unknown");
    setForeground(false);
    setForeground(true);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(c.stateOf(2).kind).toBe("ready");
  });

  it("앞에 있는 동안은 칸마다 60초마다 묻는다(주기를 끄면 빨갛다)", async () => {
    setup(3, "live");
    startChecker();
    await vi.advanceTimersByTimeAsync(10 * MIN - 1);
    for (const slot of [2, 3]) {
      expect(reads(idleCalls()).filter((call) => call.slot === slot).length).toBe(20);
    }
    expect(IDLE_CHECK_INTERVAL_MS).toBe(60_000);
  });
});

describe("요청 수 — 칸마다 60초, 분당 2N 이하", () => {
  const measured: Record<number, { reads: number; all: number; refreshPerSlotHour: number }> = {};

  for (const count of [2, 5, 9]) {
    it(`계정 ${count}개: 어느 60초 창에서도 ${2 * count}건 이하`, async () => {
      setup(count);
      startChecker();
      await vi.advanceTimersByTimeAsync(60 * MIN - 1);
      const idle = idleCalls();
      const perMinuteReads = maxPerMinute(reads(idle));
      const perMinuteAll = maxPerMinute(idle);
      const refreshPerSlot = Math.max(...[...sides.keys()].filter((s) => s !== 1).map((s) => refreshes(idle, s).length));
      measured[count] = { reads: perMinuteReads, all: perMinuteAll, refreshPerSlotHour: refreshPerSlot };
      expect(perMinuteAll).toBeLessThanOrEqual(2 * count);
      expect(perMinuteReads).toBeLessThanOrEqual(2 * (count - 1));
      expect(refreshPerSlot).toBeLessThanOrEqual(60 / 15);
      expect(refreshPerSlot).toBeGreaterThanOrEqual(1);
      // 칸마다: 어느 60초 창에서도 읽기 둘(= 확인 한 번)을 넘지 않는다.
      for (const slot of sides.keys()) {
        if (slot === 1) continue;
        expect(maxPerMinute(reads(idle).filter((call) => call.slot === slot))).toBeLessThanOrEqual(2);
      }
      console.info(`[#6829] N=${count} max/60s all=${perMinuteAll} reads=${perMinuteReads} refresh/slot/hour=${refreshPerSlot}`);
    });
  }

  it("앞뒤가 자주 바뀌어도 칸마다 60초 문은 하나다", async () => {
    setup(3, "live");
    startChecker();
    for (let i = 0; i < 120; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      setForeground(i % 2 === 1);
    }
    for (const slot of [2, 3]) {
      expect(maxPerMinute(reads(idleCalls()).filter((call) => call.slot === slot))).toBeLessThanOrEqual(2);
    }
    expect(reads(idleCalls()).length).toBeGreaterThan(0);
  });
});

describe("쉬는 칸으로 나가는 요청은 읽기뿐", () => {
  it("나간 요청이 모두 닫힌 목록 안이다(읽음 상태 · 받은함 · 자격 갱신)", async () => {
    setup(4);
    startChecker();
    await vi.advanceTimersByTimeAsync(40 * MIN);
    const closed = [
      /^GET \/v1\/workspaces\/[^/]+\/read-state$/,
      /^GET \/v1\/workspaces\/[^/]+\/inbox\?limit=1$/,
      /^POST \/v1\/auth\/refresh$/,
    ];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(closed.some((rule) => rule.test(`${call.method} ${call.path}`)), `${call.method} ${call.path}`).toBe(true);
      expect(call.path).not.toMatch(/presence|typing|activity|viewing|read$|read-all/);
    }
  });

  it("지금 칸에는 확인기가 한 건도 보내지 않는다", async () => {
    setup(3);
    startChecker();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(calls.filter((call) => call.slot === 1)).toEqual([]);
  });
});

describe("자격은 그 칸의 주소로만 (I-1)", () => {
  it("포트가 다른 주소를 가리키면 갱신 · 읽기 모두 네트워크 전에 거절된다", async () => {
    setup(3);
    sides.get(2)!.base = ELSEWHERE;
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(calls.filter((call) => call.origin === ELSEWHERE)).toEqual([]);
    expect(idleCalls().filter((call) => call.slot === 2)).toEqual([]);
    expect(c.stateOf(2)).toEqual({ kind: "error", reason: "origin" });
    // 양성 대조: 같은 주소의 칸 3은 묻는다.
    expect(c.stateOf(3).kind).toBe("ready");
  });

  it("고정이 없는 칸(포트의 origin 없음)도, 장부와 다른 고정도 묻지 않는다", async () => {
    setup(4);
    sides.get(2)!.origin = null;
    sides.get(3)!.origin = ELSEWHERE;
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(idleCalls().filter((call) => call.slot === 2 || call.slot === 3)).toEqual([]);
    expect(c.stateOf(2)).toEqual({ kind: "error", reason: "origin" });
    expect(c.stateOf(3)).toEqual({ kind: "error", reason: "origin" });
    expect(c.stateOf(4).kind).toBe("ready");
  });
});

describe("쉬는 칸의 접근 토큰", () => {
  it("그 칸의 잠금 아래에서 돌리고, 15분에 한 번을 넘지 않는다", async () => {
    setup(2);
    startChecker();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sides.get(2)!.locks).toBe(1);
    expect(refreshes(calls, 2).length).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    const times = refreshes(calls, 2).map((call) => call.at);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(IDLE_ROTATION_MIN_GAP_MS);
    expect(sides.get(2)!.locks).toBe(times.length);
  });

  it("서버가 더 짧은 토큰을 줘도 갱신은 15분에 한 번을 넘지 않는다(그 사이는 「오류」로 묻지 않음)", async () => {
    accessLifeMs = 2 * MIN;
    setup(2);
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(60 * MIN - 1);
    expect(refreshes(calls, 2).length).toBe(4);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(["ready", "error"]).toContain(c.stateOf(2).kind);
  });

  it("만료를 읽을 수 없는 토큰이어도 15분 동안 쓰고, 시간당 4번만 돌린다", async () => {
    opaqueTokens = true;
    setup(2);
    const c = startChecker();
    const kinds: string[] = [];
    for (let minute = 0; minute < 60; minute++) {
      await vi.advanceTimersByTimeAsync(minute === 59 ? MIN - 1 : MIN);
      kinds.push(c.stateOf(2).kind);
    }
    expect(refreshes(calls, 2).length).toBeLessThanOrEqual(4);
    expect(kinds.every((kind) => kind === "ready")).toBe(true);
  });

  it("회전이 잠금을 90초 기다려도 예약이 헛돌지 않는다", async () => {
    setup(2);
    sides.get(2)!.lockDelayMs = 90_000;
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(ledgerReads).toBeLessThan(40);
    expect(c.stateOf(2).kind).toBe("ready");
  });

  it("쉬는 칸의 토큰은 지금 칸의 요청에, 지금 칸의 토큰은 쉬는 칸의 요청에 실리지 않는다", async () => {
    setup(3);
    const currentToken = sides.get(1)!.access;
    startChecker();
    await vi.advanceTimersByTimeAsync(1_000);
    await authedRequest(`/v1/workspaces/${wsOf(1)}/channels`);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    await authedRequest(`/v1/workspaces/${wsOf(1)}/channels`);
    const own = calls.filter((call) => call.slot === 1);
    expect(own.length).toBe(2);
    for (const call of own) expect(call.auth).toBe(`Bearer ${currentToken}`);
    expect(reads(idleCalls()).length).toBeGreaterThan(0);
    for (const call of reads(idleCalls())) {
      expect(call.auth).not.toBe(`Bearer ${currentToken}`);
      // 서버가 바로 그 칸에 준 토큰이다 — 다른 칸의 토큰도, 지어낸 값도 아니다.
      expect(sides.get(call.slot!)!.issued.map((token) => `Bearer ${token}`)).toContain(call.auth);
    }
    // 쉬는 칸의 읽기는 그 칸이 돌려 받은 토큰을 싣는다.
    const lastRead2 = reads(idleCalls()).filter((call) => call.slot === 2).at(-1)!;
    expect(lastRead2.auth).toBe(`Bearer ${sides.get(2)!.access}`);
    expect(sides.get(1)!.rotations).toBe(0);
  });
});

describe("갱신 실패와 읽기 오류", () => {
  it.each([[2, 0], [4, 0], [4, 500]])(
    "앞 %i칸이 매번 %ims 만에 실패해도 뒤 두 칸은 첫 차례에 수를 받는다",
    async (failed, delay) => {
      setup(failed + 3);
      for (let slot = 2; slot < failed + 2; slot++) {
        refreshMode.set(slot, "down");
        sides.get(slot)!.lockDelayMs = delay;
      }
      const healthy = [failed + 2, failed + 3];
      for (const slot of healthy) inboxUnread.set(slot, slot);
      const c = startChecker();
      await vi.advanceTimersByTimeAsync((failed / 2) * MIN - 1);
      for (const slot of healthy) expect(refreshes(calls, slot)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      for (const slot of healthy) expect(idleCounts(c.stateOf(slot))?.inboxUnread).toBe(slot);
      // 한도는 잠금 대기를 포함한 갱신 시작 시각에 걸린다.
      expect(rotationStarts).toEqual(failed === 2 ? [0, 0, MIN, MIN] : [0, 0, MIN, MIN, 2 * MIN, 2 * MIN]);
    },
  );

  it("장부 순서가 바뀌어도 마지막 시도가 오래된 칸이 먼저 재시도한다", async () => {
    setup(5);
    for (const slot of [2, 3, 4, 5]) refreshMode.set(slot, "down");
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(refreshes(calls).map((call) => call.slot)).toEqual([2, 3, 4, 5]);
    ledger = { ...ledger, rows: [...ledger.rows].reverse() };
    for (const slot of [2, 3, 4, 5]) refreshMode.set(slot, "ok");
    c.sync();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(refreshes(calls).slice(4).map((call) => call.slot).sort()).toEqual([2, 3]);
    expect(c.stateOf(2).kind).toBe("ready");
    expect(c.stateOf(3).kind).toBe("ready");
  });

  it("즉시 실패가 이어지면 간격을 늘려 15분에서 멈추고 성공하면 다시 한 주기부터 쉰다", async () => {
    setup(2);
    refreshMode.set(2, "down");
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(45 * MIN);
    expect(refreshes(calls).map((call) => (call.at - T0) / MIN)).toEqual([0, 1, 3, 7, 15, 30, 45]);
    refreshMode.set(2, "ok");
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(c.stateOf(2).kind).toBe("ready");
    refreshMode.set(2, "down");
    await vi.advanceTimersByTimeAsync(16 * MIN);
    expect(refreshes(calls).slice(-2).map((call) => (call.at - T0) / MIN)).toEqual([75, 76]);
  });

  it.each([
    { status: 429, retryAfter: "1200", wait: 20 * MIN },
    { status: 503, retryAfter: new Date(T0 + 3 * MIN).toUTCString(), wait: 3 * MIN },
    { status: 503, retryAfter: undefined, wait: 2 * MIN },
  ] as const)("갱신 $status 응답 뒤 $wait ms 동안 기다리고 다시 수를 읽는다", async (mode) => {
    setup(2);
    refreshMode.set(2, mode);
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.stateOf(2)).toEqual({ kind: "error", reason: "server" });
    refreshMode.set(2, "ok");
    await vi.advanceTimersByTimeAsync(mode.wait - 1);
    c.sync();
    expect(refreshes(calls)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshes(calls)).toHaveLength(2);
    expect(sides.get(2)!.expired).toBe(0);
    expect(c.stateOf(2).kind).toBe("ready");
  });

  it("갱신이 서버에 닿지 않으면 실패한 때부터 한 주기 쉬고 한 번만 다시 갱신해 수를 읽는다", async () => {
    setup(2);
    const side = sides.get(2)!;
    side.lockDelayMs = 5_000;
    refreshMode.set(2, "down");
    inboxUnread.set(2, 7);
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(side.lockDelayMs);
    expect(c.stateOf(2)).toEqual({ kind: "error", reason: "network" });
    expect(side.expired).toBe(0);
    expect(refreshes(calls, 2)).toHaveLength(1);

    side.lockDelayMs = 0;
    refreshMode.set(2, "ok");
    await vi.advanceTimersByTimeAsync(MIN - 1);
    c.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(idleCalls()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(refreshes(calls, 2)).toHaveLength(2);
    expect(reads(idleCalls())).toHaveLength(2);
    expect(idleCounts(c.stateOf(2))?.inboxUnread).toBe(7);
  });

  it("갱신이 거절된 칸만 「다시 로그인 필요」가 되고, 그 칸에는 다시 묻지 않는다", async () => {
    setup(3);
    refreshMode.set(2, "reject");
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(1_000);
    c.sync();
    expect(ledger.rows.find((line) => line.slot === 2)!.state).toBe("reauth");
    expect(ledger.rows.find((line) => line.slot === 3)!.state).toBe("ok");
    expect(ledger.rows.find((line) => line.slot === 1)!.state).toBe("ok");
    const asked = idleCalls().filter((call) => call.slot === 2).length;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    c.sync();
    expect(idleCalls().filter((call) => call.slot === 2).length).toBe(asked);
    expect(c.stateOf(3).kind).toBe("ready");
  });

  it("호스트가 장부를 바꾸지 않아도, 갱신이 거절된 칸에는 다시 묻지 않는다", async () => {
    setup(3);
    sides.get(2)!.flipOnExpire = false;
    refreshMode.set(2, "reject");
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(c.stateOf(2)).toEqual({ kind: "error", reason: "signed-out" });
    expect(refreshes(calls, 2)).toHaveLength(1);
    const asked = idleCalls().filter((call) => call.slot === 2).length;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    c.sync();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(idleCalls().filter((call) => call.slot === 2).length).toBe(asked);
    expect(c.stateOf(3).kind).toBe("ready");
  });

  for (const mode of [401, 403, 500, "hang"] as const) {
    it(`읽기의 ${mode}는 상태 「오류」일 뿐, 장부와 세션을 건드리지 않는다`, async () => {
      setup(3, "live");
      readMode.set(2, mode);
      const c = startChecker();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(c.stateOf(2).kind).toBe("error");
      expect(ledger.rows.every((line) => line.state === "ok")).toBe(true);
      expect(sides.get(2)!.expired).toBe(0);
      // 읽기의 401은 갱신을 부르지 않는다.
      expect(refreshes(calls, 2)).toEqual([]);
      expect(c.stateOf(3).kind).toBe("ready");
    });
  }
});

describe("전환 · 지우기와의 경합 (I-3)", () => {
  it("확인하던 칸으로 전환하면 늦게 온 답은 버려진다", async () => {
    setup(3, "live");
    readMode.set(2, "slow");
    readRows.set(2, [{ channel_id: "c", last_read_seq: 0, latest_seq: 5, unread_count: 5, mention_count: 4 }]);
    const c = startChecker();
    const seen: IdleCheckState[] = [];
    c.subscribe(() => seen.push(c.stateOf(2)));
    await vi.advanceTimersByTimeAsync(10);
    expect(c.stateOf(2)).toEqual({ kind: "loading" });
    // 칸 2로 전환: 지금 칸이 바뀌고 호스트가 알린다. 그 뒤에 답이 온다.
    current = 2;
    c.sync();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(c.stateOf(2)).toEqual({ kind: "unknown" });
    expect(seen.some((state) => state.kind === "ready")).toBe(false);
  });

  it("호스트가 알리기 전에 전환해도 늦은 답은 쓰이지 않고, 돌아온 뒤에는 새로 묻는다", async () => {
    setup(3, "live");
    readMode.set(2, "slow");
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(10);
    current = 2;
    await vi.advanceTimersByTimeAsync(20_000);
    current = 1;
    expect(c.stateOf(2).kind).not.toBe("ready");
    c.sync();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(c.stateOf(2).kind).toBe("ready");
  });

  it("답이 오기 전에 칸이 다른 계정으로 다시 채워지면(세대가 바뀜) 그 답은 버려진다", async () => {
    setup(3, "live");
    readMode.set(2, "slow");
    readRows.set(2, [{ channel_id: "c", last_read_seq: 0, latest_seq: 5, unread_count: 5, mention_count: 4 }]);
    const c = startChecker();
    const seen: number[] = [];
    c.subscribe(() => {
      const counts = idleCounts(c.stateOf(2));
      if (counts) seen.push(counts.needsMe);
    });
    await vi.advanceTimersByTimeAsync(10);
    // 칸 2가 다른 계정으로 다시 채워졌다: 그 계정의 글은 아무것도 없다.
    ledger = { ...ledger, rows: ledger.rows.map((line) => (line.slot === 2 ? { ...line, generation: "g2-new" } : line)) };
    readRows.set(2, []);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen).not.toContain(4);
    expect(idleCounts(c.stateOf(2))?.needsMe ?? 0).toBe(0);
  });

  it("칸을 지우면 그 칸의 상태와 예약된 확인이 함께 사라진다", async () => {
    setup(3, "live");
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(c.stateOf(2).kind).toBe("ready");
    ledger = { ...ledger, rows: ledger.rows.filter((line) => line.slot !== 2) };
    c.sync();
    expect(c.stateOf(2)).toEqual({ kind: "unknown" });
    const asked = idleCalls().filter((call) => call.slot === 2).length;
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(idleCalls().filter((call) => call.slot === 2).length).toBe(asked);
    expect(c.stateOf(3).kind).toBe("ready");
  });

  it("지우는 중 표시가 붙은 칸도 묻지 않는다", async () => {
    setup(3, "live");
    ledger = { ...ledger, rows: ledger.rows.map((line) => (line.slot === 2 ? { ...line, removing: true as const } : line)) };
    const c = startChecker();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(idleCalls().filter((call) => call.slot === 2)).toEqual([]);
    expect(c.stateOf(2)).toEqual({ kind: "unknown" });
  });
});
