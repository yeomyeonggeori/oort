import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalHarnessId, LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import { PersonalAgentError, type PersonalAgentPort } from "@/features/aiHub/tools/personalAgentPort";
import {
  createConnectRun,
  enablePersonalAgent,
  type ConnectRunDeps,
  type ConnectRunState,
  type EnableOutcome,
} from "./connectRun";
import { createLoginController, type LoginController } from "./loginController";

// 고른 도구를 차례로 잇는 순서 (#8091). 로그인 칸은 진짜 컨트롤러에 가짜 PTY를 물린다.

type Auth = LocalHarnessProbe["auth"];
const LISTED: EnableOutcome = { ok: true, listed: { state: "ok", agents: [] } };

function world(auth: Partial<Record<LocalHarnessId, Auth | "missing">>) {
  const now: Record<LocalHarnessId, Auth | "missing"> = { claude: "logged_in", codex: "logged_in", ...auth };
  const exits: Array<{ harness: LocalHarnessId; exit: () => void }> = [];
  const kills: number[] = [];
  let ids = 0;
  let same = true;
  const detect = vi.fn(async (): Promise<LocalHarnessProbe[]> =>
    (Object.keys(now) as LocalHarnessId[]).map((id) => {
      const value = now[id];
      return value === "missing" ? { id, installed: false, auth: "unknown" } : { id, installed: true, auth: value };
    })
  );
  const controllers: LoginController[] = [];
  const enabled = new Set<LocalHarnessId>();
  const deps: ConnectRunDeps = {
    detect,
    createLogin: vi.fn((harness: LocalHarnessId) => {
      const made = createLoginController(harness, "browser", {
        detect,
        loadMirror: async () => ({
          create: (cols, rows) => ({
            mirror: {
              cols,
              rows,
              write: (_data, done) => done?.(),
              resize: () => undefined,
              dispose: () => undefined,
              onTitleChange: () => ({ dispose: () => undefined }),
            },
            serialize: () => "",
          }),
        }),
        pty: {
          spawn: async (_request, _output, onExit) => {
            const id = ++ids;
            exits.push({ harness, exit: () => onExit({ id, code: 0, signal: null }) });
            return id;
          },
          write: async () => undefined,
          resize: async () => undefined,
          kill: async (id) => void kills.push(id),
          ack: async () => undefined,
        },
      });
      controllers.push(made);
      return made;
    }),
    isEnabled: vi.fn(async (id: LocalHarnessId) => enabled.has(id)),
    enable: vi.fn(async (): Promise<EnableOutcome> => LISTED),
    settle: vi.fn(async () => undefined),
    pinSession: () => () => same,
    onStopped: vi.fn(),
  };
  const run = createConnectRun(deps);
  const seen: string[] = [];
  run.subscribe(() => {
    const line = describeState(run.getState());
    if (seen.at(-1) !== line) seen.push(line);
  });
  return { run, deps, now, exits, kills, controllers, enabled, seen, switchAccount: () => void (same = false) };
}

const describeState = (state: ConnectRunState) =>
  `${state.active ? "잇는 중" : "멈춤"} ${state.order.map((id) => `${id}:${state.steps[id]?.kind}`).join(" ")}`.trim();
const kindOf = (run: { getState: () => ConnectRunState }, id: LocalHarnessId) => run.getState().steps[id]?.kind;
const flush = () => vi.advanceTimersByTimeAsync(1);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("잇는 순서 (#8091)", () => {
  it("확인 → 로그인 → 별칭 → 다시 읽기 → 이어짐을 차례로 지난다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await flush();
    expect(kindOf(w.run, "claude")).toBe("login");
    expect(w.deps.enable).not.toHaveBeenCalled();
    w.now.claude = "logged_in";
    w.exits[0]!.exit();
    await flush();
    expect(w.seen).toEqual([
      "잇는 중 claude:checking",
      "잇는 중 claude:login",
      "잇는 중 claude:registering",
      "잇는 중 claude:linked",
      "멈춤 claude:linked",
    ]);
    expect(w.deps.settle).toHaveBeenCalledWith("claude");
  });

  it("이미 로그인돼 있으면 로그인 칸을 열지 않는다. 별칭도 있으면 다시 만들지 않는다", async () => {
    const w = world({});
    w.enabled.add("codex");
    w.run.start(["claude", "codex"]);
    await flush();
    expect(w.deps.createLogin).not.toHaveBeenCalled();
    expect(w.deps.enable).toHaveBeenCalledTimes(1);
    expect(w.deps.enable).toHaveBeenCalledWith("claude");
    expect(describeState(w.run.getState())).toBe("멈춤 claude:linked codex:linked");
  });

  it("Codex는 기본 자리의 로그인과 상관없이 별칭만 켠다. 전용 칸은 직접 누를 때만 열린다", async () => {
    for (const codex of ["logged_in", "needs_login", "unknown"] as const) {
      const w = world({ claude: "needs_login", codex });
      w.run.start(["claude", "codex"]);
      await flush();
      expect(kindOf(w.run, "claude")).toBe("login");
      w.now.claude = "logged_in";
      w.exits[0]!.exit();
      await flush();
      expect(w.exits.map((one) => one.harness)).toEqual(["claude"]);
      expect(describeState(w.run.getState())).toBe("멈춤 claude:linked codex:linked");

      const login = w.deps.createLogin("codex");
      w.run.loginCodex(login);
      w.run.loginCodex(login);
      await flush();
      expect(w.exits.map((one) => one.harness)).toEqual(["claude", "codex"]);
      w.exits[1]!.exit();
      await flush();
      expect(describeState(w.run.getState())).toBe("멈춤 claude:linked codex:linked");
      expect(w.deps.enable).toHaveBeenCalledTimes(2);
    }
  });

  it("하나가 실패해도 다음 도구는 끝까지 간다. 「다시」는 그 도구만 다시 한다", async () => {
    const w = world({ claude: "needs_login", codex: "needs_login" });
    w.run.start(["claude", "codex"]);
    await flush();
    w.exits[0]!.exit(); // 로그인하지 않고 끝남
    await flush();
    expect(w.run.getState().steps.claude).toMatchObject({ kind: "failed", failure: { kind: "not-logged-in" } });
    expect(w.exits).toHaveLength(1);
    expect(describeState(w.run.getState())).toBe("멈춤 claude:failed codex:linked");

    w.now.claude = "logged_in";
    w.run.retry("claude");
    await flush();
    expect(kindOf(w.run, "claude")).toBe("linked");
    expect(kindOf(w.run, "codex")).toBe("linked");
    expect(w.deps.enable).toHaveBeenCalledTimes(2);
  });

  it("시간이 지나면 까닭을 남기고 멈춘다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
    expect(w.run.getState().steps.claude).toMatchObject({ kind: "failed", failure: { kind: "timeout" } });
    expect(w.kills).toEqual([1]);
  });

  it("상태를 끝내 읽지 못하면 로그인을 열지 않고 그렇게 말한다. 사라진 도구도 가른다", async () => {
    const w = world({ claude: "unknown", codex: "missing" });
    w.run.start(["claude", "codex"]);
    await flush();
    expect(w.run.getState().steps.claude).toMatchObject({ failure: { kind: "status-unknown" } });
    expect(w.run.getState().steps.codex).toMatchObject({ failure: { kind: "not-installed" } });
    expect(w.deps.createLogin).not.toHaveBeenCalled();
    expect(w.deps.enable).not.toHaveBeenCalled();
  });

  it("Codex는 별칭이 있으면 이 맥 기본 자리의 로그인을 다시 묻지 않는다(D24 8)", async () => {
    const w = world({ codex: "needs_login" });
    w.enabled.add("codex");
    w.run.start(["codex"]);
    await flush();
    expect(w.deps.createLogin).not.toHaveBeenCalled();
    expect(kindOf(w.run, "codex")).toBe("linked");
  });
});

describe("브라우저에서 돌아옴", () => {
  it("로그인됨이면 PTY가 끝나기를 기다리지 않고 한 번만 이어 간다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await flush();
    w.now.claude = "logged_in";
    w.run.returned();
    w.run.returned();
    await flush();
    expect(kindOf(w.run, "claude")).toBe("linked");
    w.exits[0]!.exit(); // 뒤늦은 종료
    await flush();
    expect(w.deps.enable).toHaveBeenCalledTimes(1);
  });

  it("아직이면 실패로 두지 않고 계속 기다린다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await flush();
    w.run.returned();
    await flush();
    expect(kindOf(w.run, "claude")).toBe("login");
    expect(w.controllers[0]!.getState().status.phase).toBe("waiting");
  });

  it("막힌 뒤 다른 터미널에서 로그인하고 돌아오면 저절로 이어진다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await flush();
    w.exits[0]!.exit();
    await flush();
    expect(kindOf(w.run, "claude")).toBe("failed");
    w.run.returned();
    await flush();
    expect(kindOf(w.run, "claude")).toBe("failed");
    w.now.claude = "logged_in";
    w.run.returned();
    await flush();
    expect(kindOf(w.run, "claude")).toBe("linked");
  });
});

describe("멈춤과 늦은 신호", () => {
  it("취소하면 로그인 CLI를 끝내고, 뒤늦은 종료와 로그인됨은 아무것도 바꾸지 않는다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await flush();
    w.run.cancel();
    expect(w.kills).toEqual([1]);
    w.now.claude = "logged_in";
    w.exits[0]!.exit();
    w.run.returned();
    await flush();
    expect(w.run.getState()).toEqual({ active: false, current: null, order: [], steps: {} });
    expect(w.deps.enable).not.toHaveBeenCalled();
  });

  it("별칭을 켜는 중에 취소하면 늦은 답은 버리고, 다시 시작한 회차를 건드리지 않는다", async () => {
    const w = world({});
    let answer!: (outcome: EnableOutcome) => void;
    vi.mocked(w.deps.enable).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    w.run.start(["claude"]);
    await flush();
    expect(kindOf(w.run, "claude")).toBe("registering");
    w.run.cancel();
    w.now.codex = "needs_login";
    w.run.start(["codex"]);
    await flush();
    answer(LISTED);
    await flush();
    expect(describeState(w.run.getState())).toBe("멈춤 codex:linked");
  });

  it("도중에 계정이나 서버가 바뀌면 별칭을 켜지 않고 로그인 칸을 치운다", async () => {
    const w = world({ claude: "needs_login" });
    w.run.start(["claude"]);
    await flush();
    w.switchAccount();
    w.now.claude = "logged_in";
    w.exits[0]!.exit();
    await flush();
    expect(w.deps.enable).not.toHaveBeenCalled();
    expect(w.run.getState().active).toBe(false);
    expect(w.run.getState().order).toEqual([]);
  });

  it("서버가 개인 에이전트를 막아 두었으면 남은 도구도 시도하지 않고 장에 알린다", async () => {
    const w = world({});
    vi.mocked(w.deps.enable).mockResolvedValue({ ok: false, stop: "server-blocked" });
    w.run.start(["claude", "codex"]);
    await flush();
    expect(w.deps.onStopped).toHaveBeenCalledWith("server-blocked");
    expect(w.deps.enable).toHaveBeenCalledTimes(1);
    expect(w.run.getState().active).toBe(false);
  });
});

describe("별칭 켜기", () => {
  const agent = { id: "a", handle: "me-claude", displayName: "me-claude", harness: "claude_code" as const, enabled: true, label: "" };
  const port = (over: Partial<PersonalAgentPort>): PersonalAgentPort => ({
    list: async () => ({ state: "ok", agents: [agent] }),
    enable: async () => agent,
    disable: async () => agent,
    ...over,
  });
  const refuse = (status: number, code: string | null) => ({
    enable: async () => {
      throw new PersonalAgentError(status, code);
    },
  });

  it("서버 목록에 켜진 것이 보여야 이어진 것이다", async () => {
    expect(await enablePersonalAgent(port({}), "claude", "me-claude")).toMatchObject({ ok: true });
    expect(
      await enablePersonalAgent(port({ list: async () => ({ state: "ok", agents: [] }) }), "claude", "me-claude")
    ).toMatchObject({ ok: false, stop: null, failure: { kind: "register" } });
    expect(
      await enablePersonalAgent(port({ list: async () => ({ state: "error" }) }), "claude", "me-claude")
    ).toMatchObject({ ok: false, stop: null });
  });

  it("거절을 가른다: 이미 있음 · 이름 겹침 · 서버가 막음 · 권한 없음", async () => {
    expect(await enablePersonalAgent(port(refuse(409, "personal_agent_exists")), "claude", "x")).toMatchObject({ ok: true });
    expect(await enablePersonalAgent(port(refuse(409, "personal_agent_alias_taken")), "claude", "x")).toMatchObject({
      failure: { kind: "alias-taken" },
    });
    expect(await enablePersonalAgent(port(refuse(403, "personal_agents_disabled")), "claude", "x")).toEqual({
      ok: false,
      stop: "server-blocked",
    });
    expect(await enablePersonalAgent(port(refuse(403, null)), "claude", "x")).toEqual({ ok: false, stop: "forbidden" });
  });
});
