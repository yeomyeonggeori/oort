// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import { HARNESS_LOGIN_TIMEOUT_MS } from "@momo/core/features/onboarding/harnessLogin";
import type { MirrorFactory, MirrorTerminal, PtyPort } from "@/features/workbench/local/localSessions";
import type { PtyExit, PtySpawnRequest } from "@/lib/tauri";
import { createLoginController, type LoginControllerDeps } from "./loginController";

// 가짜 CLI(가짜 PTY)로 로그인 흐름을 잰다: 콜백 성공, 코드 입력, 취소, 시간 초과,
// 로그인이 안 된 종료, 셸 거부. 가짜 CLI는 URL·코드·토큰 모양 문자열을 출력한다.
// 그 문자열이 저장소·콘솔 어디에도 남지 않아야 한다(ADR-0190 D3-g).

const FAKE_URL = "https://claude.ai/oauth/authorize?code_challenge=FAKE2816url";
const FAKE_TOKEN = "sk-ant-oat01-FAKE2816TOKENvalue";
const PASTED = "PASTED-2816-code#state";
const ENC = new TextEncoder();

class FakeMirror implements MirrorTerminal {
  cols: number;
  rows: number;
  chunks = 0;
  disposed = false;
  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }
  // 그리기만 흉내 낸다: 바이트를 해석하지 않고 개수만 센다.
  write(_data: string | Uint8Array, callback?: () => void) {
    this.chunks += 1;
    if (callback) queueMicrotask(callback);
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
  }
  dispose() {
    this.disposed = true;
  }
  onTitleChange() {
    return { dispose: () => undefined };
  }
}

function fakeCli(
  probesAfter: LocalHarnessProbe[] | Error = [],
  options: { mirrorDelayMs?: number } = {}
) {
  const spawns: PtySpawnRequest[] = [];
  const writes: Uint8Array[] = [];
  const kills: number[] = [];
  const mirrors: FakeMirror[] = [];
  let output: (b: ArrayBuffer) => void = () => undefined;
  let exit: (e: PtyExit) => void = () => undefined;
  let nextId = 1;
  let spawnError: Error | null = null;
  const pty: PtyPort = {
    spawn: vi.fn(async (request, onOutput, onExit) => {
      if (spawnError) throw spawnError;
      spawns.push(request);
      output = onOutput;
      exit = onExit;
      return nextId++;
    }),
    write: vi.fn(async (_id, bytes) => void writes.push(bytes)),
    resize: vi.fn(async () => undefined),
    kill: vi.fn(async (id) => void kills.push(id)),
    ack: vi.fn(async () => undefined),
  };
  const loadMirror = async (): Promise<MirrorFactory> => {
    // 첫 열림의 xterm 청크 읽기를 흉내 낸다.
    if (options.mirrorDelayMs) await new Promise((r) => setTimeout(r, options.mirrorDelayMs));
    return factory;
  };
  const factory: MirrorFactory = {
    create(cols, rows) {
      const mirror = new FakeMirror(cols, rows);
      mirrors.push(mirror);
      // 저장 경로가 살아 있으면 이 직렬화가 저장된다(URL·토큰을 담는다).
      return { mirror, serialize: () => `${FAKE_URL} ${FAKE_TOKEN} ${PASTED}` };
    },
  };
  const detect = vi.fn(async () => {
    if (probesAfter instanceof Error) throw probesAfter;
    return probesAfter;
  });
  const deps: LoginControllerDeps = { pty, loadMirror, detect };
  return {
    deps,
    spawns,
    writes,
    kills,
    mirrors,
    detect,
    failSpawn(error: Error) {
      spawnError = error;
    },
    /** 가짜 CLI가 로그인 화면을 그린다. */
    printLoginScreen() {
      for (const line of [`Opening ${FAKE_URL}\r\n`, "Paste code here if prompted > ", `token ${FAKE_TOKEN}\r\n`]) {
        output(ENC.encode(line).buffer as ArrayBuffer);
      }
    },
    exit(code: number | null, signal: string | null = null) {
      exit({ id: nextId - 1, code, signal });
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const LOGGED_IN: LocalHarnessProbe[] = [{ id: "claude", installed: true, auth: "logged_in" }];
const NEEDS_LOGIN: LocalHarnessProbe[] = [{ id: "claude", installed: true, auth: "needs_login" }];

let setItem: ReturnType<typeof vi.spyOn>;
let idbOpen: ReturnType<typeof vi.fn>;
/** 저장소를 건드리는 모든 문(읽기·지우기 포함). 로그인 세션은 저장소를 하나도 만지지 않는다. */
let storageTouches: ReturnType<typeof vi.spyOn>[];
let consoleSpies: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setItem = vi.spyOn(Storage.prototype, "setItem");
  storageTouches = (["getItem", "removeItem", "key", "clear"] as const).map((m) =>
    vi.spyOn(Storage.prototype, m)
  );
  idbOpen = vi.fn();
  vi.stubGlobal("indexedDB", { open: idbOpen, deleteDatabase: idbOpen });
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level)
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** URL·코드·토큰이 이 기기의 저장소와 콘솔 어디에도 없다. */
function expectNothingKept() {
  const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
  for (const secret of [FAKE_URL, FAKE_TOKEN, PASTED, "PASTED-2816"]) {
    expect(stored).not.toContain(secret);
    for (const call of setItem.mock.calls) expect(String(call)).not.toContain(secret);
    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) expect(String(call)).not.toContain(secret);
    }
  }
  expect(setItem).not.toHaveBeenCalled();
  expect(idbOpen).not.toHaveBeenCalled();
  for (const touch of storageTouches) expect(touch).not.toHaveBeenCalled();
  expect(localStorage.length + sessionStorage.length).toBe(0);
}

/** 스크롤백 저장 타이머(800ms, 최대 3s)가 모두 지나간 뒤에 본다(#2902 M2). */
async function pastPersistWindow() {
  await vi.advanceTimersByTimeAsync(3_500);
}

describe("전용 자리 로그인 (A3a)", () => {
  const owner = { slot: 1, generation: "first", workspaceId: "ws", memberId: "me", origin: "https://team.example", hostId: "here" };

  it("기본 자리와 터미널 글은 보지 않고 복귀 때 한 번, 끝난 뒤 2.5초 간격으로 묻는다", async () => {
    vi.useFakeTimers();
    const cli = fakeCli([{ id: "codex", installed: true, auth: "logged_in" }]);
    const check = vi.fn(async () => true).mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error());
    const stopWaiting = vi.fn();
    const login = createLoginController("codex", "browser", {
      ...cli.deps, workHostCodex: { owner, check, stopWaiting },
    });
    login.open();
    await flush();
    expect(cli.spawns).toEqual([{ program: { kind: "workHostCodexLogin", owner }, cols: 80, rows: 24 }]);
    cli.printLoginScreen();
    expect(check).not.toHaveBeenCalled();
    await login.recheck();
    expect(check).toHaveBeenCalledTimes(1);
    expect(login.getState().status.phase).toBe("waiting");
    // 앱으로 돌아왔다고 로그인이 끊기지 않는다: 브라우저의 응답을 받을 CLI가 살아 있어야 한다.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(login.getState().status.phase).toBe("waiting");
    cli.exit(0);
    await vi.advanceTimersByTimeAsync(2499);
    expect(check).toHaveBeenCalledTimes(2);
    expect(login.getState().status.phase).toBe("checking");
    await vi.advanceTimersByTimeAsync(2501);
    expect(check).toHaveBeenCalledTimes(4);
    expect(login.getState().status.phase).toBe("connected");
    expect(stopWaiting).toHaveBeenCalledTimes(1);
    expect(cli.detect).not.toHaveBeenCalled();
    login.dispose();
  });

  it("실행 자리가 거절하면 30초를 기다리지 않고 한 번만 확인한 뒤 단추를 돌려준다", async () => {
    vi.useFakeTimers();
    for (const signedIn of [false, true]) {
      const cli = fakeCli();
      const check = vi.fn(async () => signedIn);
      const stopWaiting = vi.fn();
      const login = createLoginController("codex", "browser", {
        ...cli.deps, workHostCodex: { owner, check, stopWaiting },
      });
      login.open();
      await flush();
      cli.exit(1);
      await flush();
      expect(login.getState().status).toEqual(signedIn
        ? { phase: "connected" } : { phase: "failed", reason: "spawn" });
      expect(check).toHaveBeenCalledTimes(1);
      expect(stopWaiting).toHaveBeenCalledTimes(1);
      login.dispose();
    }
  });

  it("종료 직후부터 30초까지만 기다리고 늦은 응답과 취소 뒤 응답을 버린다", async () => {
    vi.useFakeTimers();
    for (const cancel of [false, true]) {
      const cli = fakeCli();
      let reply!: (ok: boolean) => void;
      const check = vi.fn(() => new Promise<boolean>((resolve) => { reply = resolve; }));
      const stopWaiting = vi.fn();
      const cancelPending = vi.fn();
      const login = createLoginController("codex", "browser", {
        ...cli.deps, workHostCodex: { owner, check, stopWaiting, cancelPending },
      });
      login.open();
      await flush();
      cli.exit(0);
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(login.getState().status.phase).toBe("checking");
      if (cancel) login.dispose();
      await vi.advanceTimersByTimeAsync(1);
      if (!cancel) expect(login.getState().status).toEqual({ phase: "failed", reason: "timeout" });
      reply(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(stopWaiting).not.toHaveBeenCalled();
      expect(check).toHaveBeenCalledTimes(1);
      login.dispose();
      expect(cancelPending).toHaveBeenCalledTimes(1);
    }
  });
});

describe("loginController (가짜 CLI)", () => {
  it("runs exactly the shell's login row and nothing the page chose", async () => {
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    expect(cli.spawns).toEqual([
      { program: { kind: "login", id: "claude", method: "browser" }, cols: 80, rows: 24 },
    ]);
    login.dispose();
  });

  it("프로필 인자(#2878): 같은 로그인 줄에 라벨 하나만 더 싣는다. 경로는 없다", async () => {
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("codex", "device", cli.deps, "회사");
    login.open();
    await flush();
    expect(cli.spawns).toEqual([
      { program: { kind: "login", id: "codex", method: "device", profile: "회사" }, cols: 80, rows: 24 },
    ]);
    cli.exit(0);
    await flush();
    // 판정은 부른 쪽이 넘긴 상태 명령(프로필이면 그 폴더의 것) 한 번이다.
    expect(cli.detect).toHaveBeenCalledTimes(1);
    login.dispose();
  });

  it("원격 작업 계정(#3157): remoteLogin 줄에 라벨만 싣는다. 경로도, 로컬 프로필 줄도 아니다", async () => {
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("claude", "browser", cli.deps, "회사", true);
    login.open();
    await flush();
    expect(cli.spawns).toEqual([
      { program: { kind: "remoteLogin", id: "claude", method: "browser", profile: "회사" }, cols: 80, rows: 24 },
    ]);
    login.dispose();
    // 라벨 없는 원격 로그인은 만들지 않는다: 기본 위치 줄로 조용히 떨어지지 않는다.
    const plain = fakeCli(LOGGED_IN);
    const noLabel = createLoginController("claude", "browser", plain.deps, null, true);
    noLabel.open();
    await flush();
    expect(plain.spawns).toEqual([]);
    expect(noLabel.getState().status).toEqual({ phase: "failed", reason: "spawn" });
    noLabel.dispose();
  });

  it("whenEnded: 취소 뒤 로그인 CLI가 정말 끝나야 true, 끝나지 않으면 제한 시간 뒤 false (#2996 M-1)", async () => {
    vi.useFakeTimers();
    const cli = fakeCli(NEEDS_LOGIN);
    const login = createLoginController("claude", "browser", cli.deps, "회사");
    login.open();
    await vi.advanceTimersByTimeAsync(0);
    login.dispose();
    let ended: boolean | null = null;
    void login.whenEnded(5_000).then((v) => (ended = v));
    await vi.advanceTimersByTimeAsync(100);
    expect(ended).toBeNull();
    cli.exit(null, "SIGHUP");
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);

    const hung = fakeCli(NEEDS_LOGIN);
    const other = createLoginController("claude", "browser", hung.deps, "개인");
    other.open();
    await vi.advanceTimersByTimeAsync(0);
    other.dispose();
    let result: boolean | null = null;
    void other.whenEnded(5_000).then((v) => (result = v));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(result).toBe(false);
  });

  it("콜백 성공: CLI가 끝나고 상태 명령이 로그인됨이면 연결됨", async () => {
    vi.useFakeTimers();
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    cli.printLoginScreen();
    await pastPersistWindow();
    expect(login.getState().status).toEqual({ phase: "waiting" });
    cli.exit(0);
    await flush();
    await pastPersistWindow();
    expect(cli.detect).toHaveBeenCalledTimes(1);
    expect(login.getState().status).toEqual({ phase: "connected" });
    // 출력은 미러가 그렸다(그리기만).
    expect(cli.mirrors[0]!.chunks).toBeGreaterThan(0);
    expectNothingKept();
    login.dispose();
  });

  it("코드 입력: 붙인 코드를 Enter와 함께 PTY 입력으로만 넘긴다", async () => {
    vi.useFakeTimers();
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    cli.printLoginScreen();
    login.submitCode(`  ${PASTED}\n`);
    await flush();
    await pastPersistWindow();
    expect(cli.writes.map((b) => new TextDecoder().decode(b))).toEqual([`${PASTED}\r`]);
    cli.exit(0);
    await flush();
    expect(login.getState().status).toEqual({ phase: "connected" });
    expectNothingKept();
    login.dispose();
  });

  it("종료 0이어도 상태 명령이 로그인됨이 아니면 실패다(종료 코드로 판정하지 않는다)", async () => {
    const cli = fakeCli(NEEDS_LOGIN);
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    cli.exit(0);
    await flush();
    expect(login.getState().status).toEqual({ phase: "failed", reason: "not-logged-in" });
    login.dispose();
  });

  it("상태 명령이 실패해도 연결됨이라 하지 않는다", async () => {
    const cli = fakeCli(new Error("no shell"));
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    cli.exit(0);
    await flush();
    expect(login.getState().status).toEqual({ phase: "failed", reason: "not-logged-in" });
    login.dispose();
  });

  it("취소: PTY를 끝내고, 뒤늦은 종료가 판정을 부르지 않는다", async () => {
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    cli.printLoginScreen();
    login.dispose();
    expect(cli.kills).toEqual([1]);
    expect(cli.mirrors[0]!.disposed).toBe(true);
    cli.exit(null, "SIGHUP");
    await flush();
    expect(cli.detect).not.toHaveBeenCalled();
    expectNothingKept();
  });

  it("첫 열림에 터미널 청크를 읽는 동안 취소해도 로그인 CLI가 주인 없이 뜨지 않는다 (#2902 M1)", async () => {
    vi.useFakeTimers();
    const cli = fakeCli(LOGGED_IN, { mirrorDelayMs: 20 });
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    login.dispose();
    await vi.advanceTimersByTimeAsync(100);
    // 띄우지 않았거나, 띄웠다면 곧바로 끝냈다: 살아 있는 PTY가 없다.
    expect(cli.spawns.length - cli.kills.length).toBe(0);
    expect(cli.spawns).toEqual([]);
  });

  it("청크를 읽은 뒤(spawn 응답 대기 중) 취소하면 spawn 1·kill 1", async () => {
    vi.useFakeTimers();
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await Promise.resolve();
    await Promise.resolve();
    login.dispose();
    await vi.advanceTimersByTimeAsync(10);
    expect(cli.spawns.length).toBe(1);
    expect(cli.kills).toEqual([1]);
  });

  it("시간 초과: 5분 뒤 PTY를 끝내고 실패로 둔다. 그 뒤의 종료는 무시한다", async () => {
    vi.useFakeTimers();
    const cli = fakeCli(LOGGED_IN);
    const login = createLoginController("codex", "browser", cli.deps);
    login.open();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(HARNESS_LOGIN_TIMEOUT_MS - 1);
    expect(login.getState().status).toEqual({ phase: "waiting" });
    expect(cli.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(login.getState().status).toEqual({ phase: "failed", reason: "timeout" });
    expect(cli.kills).toEqual([1]);
    cli.exit(null, "SIGHUP");
    await vi.advanceTimersByTimeAsync(0);
    expect(cli.detect).not.toHaveBeenCalled();
    expect(login.getState().status).toEqual({ phase: "failed", reason: "timeout" });
    // 화면(미러)은 남아 「터미널로 보기」로 볼 수 있다.
    expect(cli.mirrors[0]!.disposed).toBe(false);
    login.dispose();
  });

  it("셸이 거부하면(PTY 없음) spawn 실패로 Phase 1에 넘긴다", async () => {
    const cli = fakeCli(LOGGED_IN);
    cli.failSpawn(new Error("local terminal unavailable"));
    const login = createLoginController("claude", "browser", cli.deps);
    login.open();
    await flush();
    await flush();
    expect(login.getState().status).toEqual({ phase: "failed", reason: "spawn" });
    login.dispose();
  });

  it("Codex 기기 코드로 다시 시도: 앞 PTY를 끝내고 device 줄을 연다", async () => {
    const cli = fakeCli([{ id: "codex", installed: true, auth: "needs_login" }]);
    const login = createLoginController("codex", "browser", cli.deps);
    login.open();
    await flush();
    cli.exit(1);
    await flush();
    expect(login.getState().status).toEqual({ phase: "failed", reason: "not-logged-in" });
    login.retry("device");
    await flush();
    expect(cli.spawns.map((s) => s.program)).toEqual([
      { kind: "login", id: "codex", method: "browser" },
      { kind: "login", id: "codex", method: "device" },
    ]);
    expect(login.getState()).toMatchObject({ method: "device", paneId: "login-2", status: { phase: "waiting" } });
    // 코드 입력은 claude browser 흐름에서만 의미가 있지만, 기다림이 아니면 아무것도 보내지 않는다.
    login.dispose();
    login.submitCode("x");
    expect(cli.writes).toEqual([]);
  });
});

// ---- 소스 시험 --------------------------------------------------------------

const SOURCES = import.meta.glob(["./*.ts", "./*.tsx", "!./*.test.ts", "!./*.test.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("로그인 PTY 출력은 해석·저장·로그·전송 경로에 닿지 않는다 (ADR-0190 D3-f·D3-g)", () => {
  it("covers the controller and the dialog", () => {
    expect(Object.keys(SOURCES).sort()).toEqual(
      expect.arrayContaining(["./HarnessLoginDialog.tsx", "./loginController.ts"])
    );
  });

  it("no decoder, storage, console, network or server call in the sign-in code", () => {
    for (const [name, src] of Object.entries(SOURCES)) {
      const code = src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const needle of [
        "TextDecoder",
        "fromCharCode",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "console.",
        "fetch(",
        "XMLHttpRequest",
        "WebSocket",
        "sendBeacon",
        "@momo/core/api",
        "browserStorage",
        "loadScrollback",
      ]) {
        expect(code.includes(needle), `${name} uses ${needle}`).toBe(false);
      }
    }
  });

  it("the controller's session manager has no scrollback storage", () => {
    const src = SOURCES["./loginController.ts"]!;
    expect(src).toContain("storage: () => null");
    expect(src.match(/createLocalSessions\(/g)).toHaveLength(1);
  });
});

const OTHER_PTY_CALLERS = import.meta.glob(
  ["../../workbench/**/*.ts", "../../workbench/**/*.tsx", "!../../**/*.test.ts", "!../../**/*.test.tsx"],
  { query: "?raw", import: "default", eager: true }
) as Record<string, string>;

describe("로그인 명령은 로그인 모달만 띄운다", () => {
  it("the terminal dock and workbench never build a login program", () => {
    expect(Object.keys(OTHER_PTY_CALLERS).length).toBeGreaterThan(5);
    for (const [name, src] of Object.entries(OTHER_PTY_CALLERS)) {
      expect(/kind:\s*"login"/.test(src), `${name} builds a login program`).toBe(false);
    }
    expect(SOURCES["./loginController.ts"]).toMatch(/kind:\s*"login"/);
  });
});

// ---- 「내 도구」 카드(#3568)가 컨트롤러를 들고 있어도 같은 규율이다 ---------------------

const TOOLS_SOURCES = import.meta.glob(
  ["../../aiHub/tools/*.ts", "../../aiHub/tools/*.tsx", "!../../aiHub/tools/*.test.ts", "!../../aiHub/tools/*.test.tsx"],
  { query: "?raw", import: "default", eager: true }
) as Record<string, string>;

describe("내 도구 카드·보관소는 PTY 출력에 닿지 않고 새 PTY 입구를 만들지 않는다", () => {
  const find = (suffix: string) => Object.entries(TOOLS_SOURCES).find(([name]) => name.endsWith(suffix))?.[1];

  it("covers the session store and the card", () => {
    expect(find("/harnessSessionStore.ts")).toBeDefined();
    expect(find("/HarnessCard.tsx")).toBeDefined();
    expect(find("/MyToolsPane.tsx")).toBeDefined();
  });

  it("no decoder, storage, console, network or credential name in the card and the store", () => {
    for (const suffix of ["/harnessSessionStore.ts", "/HarnessCard.tsx", "/MyToolsPane.tsx"]) {
      const code = (find(suffix) ?? "").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const needle of [
        "TextDecoder",
        "fromCharCode",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "console.",
        "XMLHttpRequest",
        "sendBeacon",
        "loadScrollback",
        ".credentials.json",
        "auth.json",
        "Claude Code-credentials",
      ]) {
        expect(code.includes(needle), `${suffix} uses ${needle}`).toBe(false);
      }
      // `refetch(`(질의 다시 읽기)는 네트워크 호출이 아니다: 낱말 경계로 센다.
      expect(/(^|[^A-Za-z])fetch\(/.test(code), `${suffix} calls fetch(`).toBe(false);
    }
  });

  it("the store opens PTYs only through the two controllers and builds no program itself", () => {
    for (const [name, src] of Object.entries(TOOLS_SOURCES)) {
      expect(/createLocalSessions\(/.test(src), `${name} makes its own session manager`).toBe(false);
      expect(/kind:\s*"(login|logout|remoteLogin)"/.test(src), `${name} builds a login/logout program`).toBe(false);
    }
    const store = find("/harnessSessionStore.ts") ?? "";
    expect(store).toContain("createLoginController(");
    expect(store).toContain("createUnlinkController(");
  });
});
