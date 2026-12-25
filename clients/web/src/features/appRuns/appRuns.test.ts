// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_LEDGER_KEY } from "@momo/core/lib/accountSet";
import { FakeAppRunsShell } from "@/testing/appRunsShell";

// 앱이 꺼진 횟수를 보내는 쪽 — 맥 앱 (#8174, ADR-0238 CR-3). 계정 장부와 로그인은 진짜고, 셸과 서버만 대역이다.
// 언제 보내도 되는지(알림 · 스위치 · 서버)는 `AppRunsNotice.test.tsx` 가 화면으로 잰다. 사람 · 서버는 가상이다.

const SERVER = "https://oort.example.com";
const OTHER = "https://other.example.com";
const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";
const ME = "00000000-0000-7000-8000-0000000000b1";
/** 같은 사람의 둘째 공간. 멤버는 공간마다 따로다. */
const ME2 = "00000000-0000-7000-8000-0000000000b2";
const SOMEONE = "00000000-0000-7000-8000-0000000000c9";
const STORED = "momo.web.appRuns.v1";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HALF_HOUR = 30 * 60_000;

type Answer = { status: number; retryAfter?: string } | "cut";
let shell: FakeAppRunsShell;
let answers: Answer[];
let sent: { url: string; body: string; headers: Headers }[];

const batchOf = (at: number) => (JSON.parse(sent[at]!.body) as { batch: string }).batch;
const sessionsOf = (at: number) =>
  (JSON.parse(sent[at]!.body) as { lines: { sessions: number }[] }).lines.reduce((all, line) => all + line.sessions, 0);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const stored = () => JSON.parse(localStorage.getItem(STORED) ?? "{}") as Record<string, { key?: string; told?: string[] }>;

const login = (workspaceId = WS1, id = ME) => ({
  accessToken: "at",
  refreshToken: "rt",
  realtimeWebSocketUrl: "wss://oort.example.com/ws",
  member: { id, workspaceId, kind: "human" as const, displayName: "김도현", handle: "dohyeon" },
});

// 큰 묶음을 처음 읽는 시간은 시험 하나의 5초에 들지 않게 한다. 그 뒤로는 실행만 다시 한다.
beforeAll(async () => {
  await import("@/app/accountData");
}, 60_000);
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-24T12:00:00Z"), toFake: ["Date"] });
  localStorage.clear();
  sessionStorage.clear();
  shell = new FakeAppRunsShell();
  answers = [];
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/v1/app-runs")) return new Response(JSON.stringify(login()), { status: 200 });
      sent.push({ url: String(input), body: String(init?.body), headers: new Headers(init?.headers) });
      const answer = answers.shift() ?? { status: 204 };
      if (answer === "cut") throw new TypeError("Load failed");
      return new Response(null, { status: answer.status, headers: answer.retryAfter ? { "Retry-After": answer.retryAfter } : {} });
    })
  );
});
afterEach(() => {
  vi.doUnmock("@/lib/tauri");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** 앱을 켠다. 저장된 것은 그대로고 메모리만 새것이다. */
async function launch() {
  vi.resetModules();
  vi.doMock("@/lib/tauri", async (original) => ({
    ...(await original<typeof import("@/lib/tauri")>()),
    desktopAppRuns: shell.bridge,
  }));
  const session = await import("@/lib/session");
  await import("@/lib/coreHost");
  await import("@/app/accountData");
  const { setServerBase } = await import("@/lib/serverBase");
  const appRuns = await import("./appRuns");
  await session.initSessionStore();
  const settled = () => new Promise((done) => setTimeout(done));
  return {
    ...appRuns,
    session,
    async signIn(server = SERVER, workspaceId = WS1, id = ME) {
      setServerBase(server);
      session.applyLogin(login(workspaceId, id));
      appRuns.noteAppRunsSession(true);
      await settled();
    },
    async signOut(reason?: "signed-out") {
      session.clearSession(reason);
      appRuns.noteAppRunsSession(false);
      await settled();
    },
    settled,
  };
}
async function signedIn() {
  const app = await launch();
  await app.signIn();
  return app;
}

describe("보내는 본문", () => {
  it("ADR-0238 D3의 칸과 글자까지 같고, 서버 · 공간 · 사람 · 기기의 흔적이 없다", async () => {
    const app = await signedIn();
    shell.used(4, { crashed: 1, endedUnknown: 1, screenLost: 1 });
    await app.sendUnsent();
    expect(sent).toHaveLength(1);
    const batch = batchOf(0);
    expect(batch).toMatch(UUID_V4);
    expect(sent[0]!.body).toBe(
      `{"batch":"${batch}","lines":[{"day":"2026-12-24","surface":"macos","app_version":"0.1.52","build":"0.1.52","sessions":4,"crashed":1,"ended_unknown":1,"screen_lost":1}]}`
    );
    expect(sent[0]!.url).toBe(`${SERVER}/v1/app-runs`);
    for (const trace of [shell.server!, WS1, ME, "example.com"]) expect(sent[0]!.body).not.toContain(trace);
    expect([...sent[0]!.headers.keys()].sort()).toEqual(["authorization", "content-type"]);
  });

  it("셸은 서버를 무작위 열쇠로만 안다", async () => {
    const app = await signedIn();
    shell.used(1);
    answers = ["cut"];
    await app.sendUnsent();
    await app.signOut("signed-out");
    expect(shell.heard.length).toBeGreaterThan(3);
    for (const said of shell.heard) for (const trace of [WS1, ME, "example.com", "dohyeon"]) expect(said).not.toContain(trace);
  });
});

describe("한 묶음씩", () => {
  it("보낼 것이 없으면 아무것도 보내지 않는다", async () => {
    await (await signedIn()).sendUnsent();
    expect(sent).toHaveLength(0);
  });

  it("204를 받은 뒤에만 다음 묶음을 만들고, 두 번 세지 않는다", async () => {
    const app = await signedIn();
    for (let build = 1; build <= 20; build += 1) shell.used(1, { build: String(build) });
    answers = [{ status: 204 }, { status: 500 }];
    await app.sendUnsent();
    expect(sent).toHaveLength(2);
    expect(batchOf(0)).not.toBe(batchOf(1));
    expect([sessionsOf(0), sessionsOf(1)]).toEqual([14, 6]);
    later(HALF_HOUR);
    await app.sendUnsent();
    expect(sent[2]!.body).toBe(sent[1]!.body);
    expect(await shell.bridge.unsent(shell.server!)).toEqual({ lines: [], pending: null });
  });

  it("보내기 전에 묶음을 적는다. 적지 못하면 보내지 않는다", async () => {
    const app = await signedIn();
    shell.used(1);
    vi.spyOn(shell.bridge, "seal").mockResolvedValueOnce(false);
    await app.sendUnsent();
    expect(sent).toHaveLength(0);
    let atSend: unknown = null;
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      atSend = await shell.bridge.unsent(shell.server!);
      return send(...args);
    });
    await app.sendUnsent();
    expect(atSend).toMatchObject({ lines: [], pending: { batch: batchOf(0) } });
  });

  it("동시에 둘을 보내지 않는다", async () => {
    const app = await signedIn();
    shell.used(1);
    await Promise.all([app.sendUnsent(), app.sendUnsent(), app.sendUnsent()]);
    expect(sent).toHaveLength(1);
  });
});

describe("같은 batch로 다시", () => {
  it.each<[string, Answer]>([
    ["429", { status: 429 }],
    ["503", { status: 503 }],
    ["끊김", "cut"],
    ["처음 보는 답", { status: 200 }],
  ])("%s 뒤에는 반 시간 쉬고 같은 본문이 그대로 간다", async (_why, answer) => {
    const app = await signedIn();
    shell.used(3, { endedUnknown: 1 });
    answers = [answer];
    await app.sendUnsent();
    // 그 사이에 끝난 몫은 이 묶음에 섞이지 않는다. 이미 받은 batch면 서버가 내용을 안 보기 때문이다.
    shell.used(1);
    // 창을 오가며 앞에 올 때마다 다시 보내면 폰과 나눠 쓰는 한 시간 몫(12번)이 닳는다.
    later(HALF_HOUR - 1);
    for (let front = 0; front < 20; front += 1) await app.sendUnsent();
    expect(sent).toHaveLength(1);
    later(1);
    await app.sendUnsent();
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(sessionsOf(2)).toBe(1);
  });

  it("보내다 꺼졌으면, 다시 켠 앱이 남은 묶음을 그대로 보낸다", async () => {
    const first = await signedIn();
    shell.used(2);
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    void first.sendUnsent();
    await first.settled();
    const batch = shell.pending.get(shell.server!)!.batch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/v1/app-runs")) sent.push({ url: String(input), body: String(init?.body), headers: new Headers() });
      return new Response(JSON.stringify(login()), { status: 200 });
    });
    const again = await launch();
    again.noteAppRunsSession(true);
    await again.settled();
    await again.sendUnsent();
    expect(batchOf(0)).toBe(batch);
    expect(sessionsOf(0)).toBe(2);
  });

  it("서버가 말한 때까지는 앞에 와도 보내지 않는다", async () => {
    const app = await signedIn();
    shell.used(1);
    answers = [{ status: 429, retryAfter: "7200" }];
    await app.sendUnsent();
    later(7_199_000);
    await app.sendUnsent();
    expect(sent).toHaveLength(1);
    later(1_000);
    await app.sendUnsent();
    expect(sent[1]!.body).toBe(sent[0]!.body);
  });

  it("14일이 넘은 줄을 빼도 batch는 그대로다", async () => {
    const app = await signedIn();
    shell.used(5, { day: "2026-12-20" });
    shell.used(1);
    answers = ["cut"];
    await app.sendUnsent();
    expect(sessionsOf(0)).toBe(6);
    vi.setSystemTime(Date.parse("2027-01-04T00:00:00Z"));
    await app.sendUnsent();
    expect(batchOf(1)).toBe(batchOf(0));
    expect(sessionsOf(1)).toBe(1);
  });
});

describe("버리는 답", () => {
  it("400이면 그 묶음을 버리고, 이번에는 더 보내지 않는다", async () => {
    const app = await signedIn();
    for (let build = 1; build <= 15; build += 1) shell.used(1, { build: String(build) });
    answers = [{ status: 400 }];
    expect(await app.sendUnsent()).toBe(true);
    expect(sent).toHaveLength(1);
    await app.sendUnsent();
    expect(sessionsOf(1)).toBe(1);
  });

  it("404면 받지 않는 서버라고 말한다", async () => {
    const app = await signedIn();
    shell.used(1);
    answers = [{ status: 404 }];
    expect(await app.sendUnsent()).toBe(false);
  });
});

/** 답이 오지 않는 요청. 멈추면 진짜 `fetch` 처럼 던진다. */
function hangingRequest() {
  const flight: { signal?: AbortSignal; body?: string } = {};
  vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) => {
    flight.signal = init?.signal ?? undefined;
    flight.body = String(init?.body);
    return new Promise((_done, fail) => init?.signal?.addEventListener("abort", () => fail(new DOMException("Aborted", "AbortError"))));
  });
  return flight;
}

/** 서버 둘에 한 계정씩. 지금 단계(ADR-0227)의 로그인은 이렇게 만들지 않지만, 몫을 가르는 규칙은 서버 수를 가리지 않는다. */
function twoServers() {
  const row = (slot: number, origin: string, workspaceId: string) => ({
    slot, generation: `g${slot}`, origin, base: origin, workspaceId, memberId: ME, addedAtMs: slot, state: "ok",
  });
  localStorage.setItem(
    ACCOUNT_LEDGER_KEY,
    JSON.stringify({ version: 1, rows: [row(1, SERVER, WS1), row(2, OTHER, WS2)], lastSlot: 1 })
  );
  for (const [slot, workspaceId] of [[1, WS1], [2, WS2]] as const) {
    const record = JSON.stringify({ ...login(workspaceId), accessToken: undefined, accountGeneration: `g${slot}` });
    localStorage.setItem(slot === 1 ? "momo.web.session.v1" : "momo.web.session.v1.slot2", record);
  }
  localStorage.setItem("momo.web.server.v1", SERVER);
}

describe("어느 서버의 몫인가", () => {
  it("서버 둘이면 각자 몫만 간다", async () => {
    twoServers();
    const app = await launch();
    app.noteAppRunsSession(true);
    await app.settled();
    shell.used(3);
    const first = shell.server;
    expect(app.session.switchAccount(2)).toBe(true);
    await app.settled();
    expect(shell.server).not.toBe(first);
    shell.used(2);
    await app.sendUnsent();
    expect(sent.map((one) => [one.url, JSON.parse(one.body).lines[0].sessions])).toEqual([[`${OTHER}/v1/app-runs`, 2]]);
    app.session.switchAccount(1);
    await app.settled();
    await app.sendUnsent();
    expect(sent[1]!.url).toBe(`${SERVER}/v1/app-runs`);
    expect(sessionsOf(1)).toBe(3);
  });

  it("보내려는 사이에 다른 계정으로 옮기면, 앞 서버의 묶음이 뒤 서버로 가지 않는다", async () => {
    twoServers();
    const app = await launch();
    app.noteAppRunsSession(true);
    await app.settled();
    shell.used(3);
    const flying = app.sendUnsent();
    app.session.switchAccount(2);
    await flying;
    expect(sent).toHaveLength(0);
  });

  it("날아가는 사이에 옮기면 그 요청을 멈추고, 돌아오면 기다리지 않고 같은 본문이 간다", async () => {
    twoServers();
    const app = await launch();
    app.noteAppRunsSession(true);
    await app.settled();
    app.session.applyLogin(login());
    shell.used(3);
    const network = globalThis.fetch;
    const flight = hangingRequest();
    const flying = app.sendUnsent();
    await app.settled();
    expect(flight.signal!.aborted).toBe(false);
    app.session.switchAccount(2);
    await flying;
    expect(flight.signal!.aborted).toBe(true);
    vi.stubGlobal("fetch", network);
    app.session.switchAccount(1);
    await app.settled();
    await app.sendUnsent();
    expect(sent.map((one) => one.body)).toEqual([flight.body]);
  });

  it("한 서버의 공간 둘이면 한 번만 간다", async () => {
    const app = await signedIn();
    shell.used(3);
    const key = shell.server;
    await app.session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    app.noteAppRunsSession(true);
    await app.settled();
    expect(shell.server).toBe(key);
    await app.sendUnsent();
    await app.sendUnsent();
    expect(sent).toHaveLength(1);
    expect(sessionsOf(0)).toBe(3);
  });

  it("로그인 전에 센 것은 처음 로그인한 서버로 간다", async () => {
    const app = await launch();
    app.noteAppRunsSession(false);
    await app.settled();
    shell.used(2);
    await app.signIn(OTHER);
    await app.sendUnsent();
    expect(sent[0]!.url).toBe(`${OTHER}/v1/app-runs`);
    expect(sessionsOf(0)).toBe(2);
  });

  it("로그아웃하면 그 서버의 몫과 열쇠와 답을 지우고, 날아가던 요청의 늦은 답은 아무것도 되살리지 않는다", async () => {
    const app = await signedIn();
    app.markAppRunsTold();
    const key = shell.server!;
    shell.used(3);
    let release = () => {};
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((done) => {
        const answer = new Response(null, { status: 429 });
        if (!String(input).endsWith("/v1/app-runs")) return done(answer);
        signal = init?.signal;
        release = () => done(answer);
      })
    );
    const flying = app.sendUnsent();
    await app.settled();
    expect(shell.pending.has(key)).toBe(true);
    expect(signal!.aborted).toBe(false);
    app.session.clearSession("signed-out");
    expect(signal!.aborted).toBe(true);
    await app.signOut("signed-out");
    expect(shell.holds).toBe(false);
    expect(stored()).toEqual({});
    release();
    await flying;
    expect(shell.holds).toBe(false);
  });

  it("셸이 몫을 지우지 못했으면 열쇠를 주소 없이 남겼다가, 다음에 켤 때 다시 지운다. 그 사이 같은 서버에 로그인해도 섞이지 않는다", async () => {
    const app = await signedIn();
    const key = shell.server!;
    shell.used(3);
    shell.writes = false;
    await app.signOut("signed-out");
    expect(stored()).toEqual({ [key]: { key } });
    await app.signIn();
    expect(shell.server).not.toBe(key);
    await app.sendUnsent();
    expect(sent).toHaveLength(0);
    const again = await launch();
    again.noteAppRunsSession(true);
    await again.settled();
    expect(shell.holds).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual([key, SERVER].sort());
    shell.writes = true;
    const third = await launch();
    third.noteAppRunsSession(true);
    await third.settled();
    expect(shell.holds).toBe(false);
    expect(Object.keys(stored())).toEqual([SERVER]);
  });

  it("같은 서버에 다른 계정이 남아 있으면 그 서버의 몫은 남는다", async () => {
    const app = await signedIn();
    await app.session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    app.noteAppRunsSession(true);
    await app.settled();
    app.markAppRunsTold();
    shell.used(3);
    void app.session.forgetAccount(app.session.getCurrentSlot() === 1 ? 2 : 1);
    await app.settled();
    expect(shell.holds).toBe(true);
    expect(Object.keys(stored())).toEqual([SERVER]);
    void app.session.forgetAllAccounts();
    await app.settled();
    expect(shell.holds).toBe(false);
    expect(stored()).toEqual({});
  });

  it("계정 장부를 읽지 못하면 누가 남았는지 모르니 아무것도 지우지 않는다", async () => {
    const app = await signedIn();
    shell.used(3);
    localStorage.setItem(ACCOUNT_LEDGER_KEY, "{");
    app.forgetSignedOutServers();
    await app.settled();
    expect(shell.holds).toBe(true);
    expect(Object.keys(stored())).toEqual([SERVER]);
  });

  it("다른 서버로 로그인하면 앞 서버의 몫은 앞 서버와 함께 지워진다", async () => {
    const app = await signedIn();
    shell.used(3);
    await app.signIn(OTHER, WS2);
    expect(shell.holds).toBe(false);
    expect(Object.keys(stored())).toEqual([OTHER]);
  });

  it("만료는 로그아웃이 아니다: 몫과 답이 남아 다시 로그인하면 간다", async () => {
    const app = await signedIn();
    app.markAppRunsTold();
    shell.used(3);
    app.session.markAuthExpired();
    await app.signOut();
    expect(shell.server).toBeNull();
    await app.signIn();
    expect(app.appRunsTold()).toBe(true);
    await app.sendUnsent();
    expect(sessionsOf(0)).toBe(3);
  });
});

describe("알림에 답한 사람", () => {
  /** 답한 사람의 로그인이 만료된다. 로그아웃은 누르지 않았다. */
  async function toldThenExpired() {
    const app = await signedIn();
    app.markAppRunsTold();
    expect(app.appRunsTold()).toBe(true);
    shell.used(3);
    app.session.markAuthExpired();
    await app.signOut();
    return app;
  }
  /** 로그인한 채로 같은 서버의 공간을 하나 더 연다. */
  async function openSecondSpace(app: Awaited<ReturnType<typeof signedIn>>) {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(login(WS2, ME2)), { status: 200 }));
    await app.session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
    app.noteAppRunsSession(true);
    await app.settled();
    expect(app.session.getPersistedSession()!.member.id).toBe(ME2);
  }

  it.each([
    ["같은 공간", WS1],
    ["같은 서버의 다른 공간", WS2],
  ])("만료된 뒤 %s에 다른 사람이 들어오면 그 사람은 아직 답하지 않았고, 앞사람의 답은 남지 않는다", async (_where, workspaceId) => {
    const app = await toldThenExpired();
    await app.signIn(SERVER, workspaceId, SOMEONE);
    expect(app.appRunsTold()).toBe(false);
    expect(stored()[SERVER]!.told).toEqual([]);
    app.markAppRunsTold();
    expect(stored()[SERVER]!.told).toEqual([SOMEONE]);
  });

  it("그 사이에 앱을 껐다 켰어도 같다", async () => {
    await toldThenExpired();
    const app = await launch();
    app.noteAppRunsSession(false);
    await app.settled();
    await app.signIn(SERVER, WS1, SOMEONE);
    expect(app.appRunsTold()).toBe(false);
  });

  it("같은 사람이 다시 로그인하면 또 묻지 않는다. 껐다 켰어도 같다", async () => {
    const app = await toldThenExpired();
    await app.signIn();
    expect(app.appRunsTold()).toBe(true);
    app.session.markAuthExpired();
    await app.signOut();
    const again = await launch();
    again.noteAppRunsSession(false);
    await again.settled();
    await again.signIn();
    expect(again.appRunsTold()).toBe(true);
  });

  it("로그인한 채로 같은 서버의 둘째 공간을 열면 또 묻지 않고, 첫 공간에서 로그아웃해도 그렇다", async () => {
    const app = await signedIn();
    app.markAppRunsTold();
    await openSecondSpace(app);
    expect(app.appRunsTold()).toBe(true);
    void app.session.forgetAccount(1);
    await app.settled();
    expect(app.appRunsTold()).toBe(true);
    expect(stored()[SERVER]!.told).toEqual([ME2]);
  });

  it("답하지 않은 사람이 둘째 공간을 열어도 답한 것이 되지 않는다", async () => {
    const app = await signedIn();
    await openSecondSpace(app);
    expect(app.appRunsTold()).toBe(false);
  });

  it("로그아웃하면 답도 지워진다", async () => {
    const app = await signedIn();
    app.markAppRunsTold();
    await app.signOut("signed-out");
    expect(stored()).toEqual({});
    await app.signIn();
    expect(app.appRunsTold()).toBe(false);
  });
});

describe("끄면", () => {
  it("셈도 열쇠도 없고, 날아가던 요청은 멈추고, 보내기가 0이다", async () => {
    const app = await signedIn();
    app.markAppRunsTold();
    shell.used(3);
    const network = globalThis.fetch;
    const flight = hangingRequest();
    const flying = app.sendUnsent();
    await app.settled();
    await app.setAppRunsOn(false);
    expect(flight.signal!.aborted).toBe(true);
    await flying;
    vi.stubGlobal("fetch", network);
    expect(shell.holds).toBe(false);
    expect(stored()).toEqual({ [SERVER]: { told: [ME] } });
    app.noteAppRunsSession(true);
    await app.settled();
    await app.sendUnsent();
    expect(sent).toHaveLength(0);
    expect(shell.server).toBeNull();
    expect(stored()).toEqual({ [SERVER]: { told: [ME] } });
  });

  it("다시 켜면 그때부터 새 열쇠로 센다", async () => {
    const app = await signedIn();
    const before = shell.server;
    shell.used(3);
    await app.setAppRunsOn(false);
    await app.setAppRunsOn(true);
    await app.settled();
    expect(shell.server).not.toBe(before);
    shell.used(1);
    await app.sendUnsent();
    expect(sessionsOf(0)).toBe(1);
  });

  it("셸이 적지 못하면 켜진 그대로다", async () => {
    const app = await signedIn();
    vi.spyOn(shell.bridge, "setOn").mockRejectedValueOnce("app-runs-write-failed");
    await expect(app.setAppRunsOn(false)).rejects.toBe("app-runs-write-failed");
    expect(app.appRunsSwitch().on).toBe(true);
  });
});

it("세지 않는 판에서는 셸에도 저장소에도 아무 말이 없다", async () => {
  shell.counts = false;
  const app = await signedIn();
  app.dropAppRuns();
  await app.sendUnsent();
  await app.signOut("signed-out");
  expect(shell.heard).toEqual([]);
  expect(localStorage.getItem(STORED)).toBeNull();
});
