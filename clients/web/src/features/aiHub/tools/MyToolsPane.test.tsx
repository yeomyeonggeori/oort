// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalHarnessProbe, LocalToolProbe } from "@momo/core/features/hostedAgents/detect";
import { INSTALL_ONLY_TOOL_GUIDE_URL } from "@momo/core/features/ai/localTools";
import { PERSONAL_AGENT_KEYS, type PersonalAgentSummary } from "@momo/core/features/ai/harnessCard";
import { LOCAL_AGENT_STAGE_KEYS } from "@momo/core/features/onboarding/localAgentStage";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { listWorkHosts, settingsRequest, type WorkHost } from "@momo/core/features/settings/api";
import { ApiError } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import type { MirrorFactory, PtyPort } from "@/features/workbench/local/localSessions";
import { detectLocalTools, openExternalUrl, type PtyExit, type PtySpawnRequest } from "@/lib/tauri";
import { closeGetApp, getAppOpener } from "@/features/getApp/getAppStore";
import { MyToolsPane } from "./MyToolsPane";
import { createHarnessSessionStore, type HarnessSessionStore } from "./harnessSessionStore";
import {
  createPersonalAgentPort,
  PersonalAgentError,
  type PersonalAgentListResult,
  type PersonalAgentPort,
} from "./personalAgentPort";

// ADR-0198 D3 (#3568) · ADR-0228 D1 · 로1 (#6494): 내 도구 4종 카드.
// 앞 둘(Claude Code · Codex)은 로그인(공식 CLI 종료 코드) × 호스트(서버 online) + 개인 에이전트,
// 뒤 둘(Grok Build · Antigravity)은 설치 여부만 + 도구마다 공식 안내 하나(ADR-0228 증보 A1).
// 전체 「다시 찾기」, 모달을 닫아도 남는 로그인, 확인 전에는 말하지 않는 「연결 안 됨」,
// 「문의 중」 부재를 가짜 PTY·가짜 서버로 잰다.

const shell = vi.hoisted(() => ({
  probes: [] as LocalToolProbe[],
  gate: null as null | Promise<void>,
  tauri: true,
  openUrlResult: true,
}));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return shell.tauri;
    },
  };
});
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    detectLocalHarnesses: vi.fn(async () => {
      if (shell.gate) await shell.gate;
      return shell.probes.filter((row): row is LocalHarnessProbe => row.id === "claude" || row.id === "codex");
    }),
    detectLocalTools: vi.fn(async () => {
      if (shell.gate) await shell.gate;
      return shell.probes;
    }),
    openExternalUrl: vi.fn(async () => shell.openUrlResult),
  };
});
vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return { ...actual, listWorkHosts: vi.fn(), settingsRequest: vi.fn() };
});
vi.mock("../MyPersonalKeysSection", () => ({ MyPersonalKeysSection: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";

const session: SessionContextValue = {
  session: {
    accessToken: "access",
    refreshToken: "refresh",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

const host = (over: Partial<WorkHost>): WorkHost => ({
  id: "h1",
  workspaceId: WS,
  scope: "member",
  ownerMemberId: ME,
  type: "mac",
  displayName: "내 맥",
  publicKey: "k",
  capabilities: {},
  createdAtMs: 1,
  online: true,
  ...over,
});

// ---- 가짜 PTY ----------------------------------------------------------------------
function fakePty() {
  const spawns: PtySpawnRequest[] = [];
  const exits: ((e: PtyExit) => void)[] = [];
  const kills: number[] = [];
  const pty: PtyPort = {
    spawn: vi.fn(async (request, _onOutput, onExit) => {
      spawns.push(request);
      exits.push(onExit);
      return spawns.length;
    }),
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    kill: vi.fn(async (id) => void kills.push(id)),
    ack: vi.fn(async () => undefined),
  };
  const factory: MirrorFactory = {
    create(cols, rows) {
      return {
        mirror: {
          cols,
          rows,
          write: (_d: string | Uint8Array, cb?: () => void) => cb && queueMicrotask(cb),
          resize: () => undefined,
          dispose: () => undefined,
          onTitleChange: () => ({ dispose: () => undefined }),
        },
        serialize: () => "",
      };
    },
  };
  return {
    spawns,
    kills,
    pty,
    loadMirror: async () => factory,
    exit(index: number, code: number | null) {
      exits[index]?.({ id: index + 1, code, signal: null });
    },
  };
}

// ---- 가짜 개인 에이전트 서버 ---------------------------------------------------------
function fakePort(
  initial: PersonalAgentSummary[] = [],
  listState: PersonalAgentListResult["state"] = "ok"
) {
  let agents = [...initial];
  const enable = vi.fn(async (harness: "claude_code" | "codex", alias: string) => {
    if (alias === "taken") throw new PersonalAgentError(409, "personal_agent_alias_taken");
    const existing = agents.find((a) => a.harness === harness);
    const agent: PersonalAgentSummary = {
      id: existing?.id ?? `agent-${alias}`,
      handle: alias,
      displayName: alias,
      harness,
      enabled: true,
      label: "한지후의 개인 에이전트",
    };
    agents = [...agents.filter((a) => a.harness !== harness), agent];
    return agent;
  });
  const disable = vi.fn(async (id: string) => {
    agents = agents.map((a) => (a.id === id ? { ...a, enabled: false } : a));
    return agents.find((a) => a.id === id)!;
  });
  const list = vi.fn(async (): Promise<PersonalAgentListResult> => {
    if (listState === "ok") return { state: "ok", agents };
    return { state: listState };
  });
  const port: PersonalAgentPort = {
    list,
    enable,
    disable,
  };
  return { port, list, enable, disable };
}

const probes = (
  claude: LocalHarnessProbe["auth"],
  codex: LocalHarnessProbe["auth"] = "needs_login",
  extra: { grok?: boolean; antigravity?: boolean } = {}
): LocalToolProbe[] => [
  { id: "claude", installed: true, auth: claude },
  { id: "codex", installed: true, auth: codex },
  { id: "grok", installed: extra.grok ?? false, auth: "unknown" },
  { id: "antigravity", installed: extra.antigravity ?? false, auth: "unknown" },
];

const act_ = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let enLocale: AppLocale;
let root: Root | null = null;
let el: HTMLElement | null = null;
/** 마지막으로 세운 트리의 쿼리 클라이언트. 어떤 쿼리를 다시 읽게 했는지 잴 때 쓴다. */
let lastClient: QueryClient | null = null;

function mount(options: { store: HarnessSessionStore; port: PersonalAgentPort; locale?: AppLocale }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lastClient = client;
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  act(() => {
    root?.render(
      <LocaleProvider locale={options.locale ?? koLocale}>
        <MemoryRouter>
          <QueryClientProvider client={client}>
            <SessionProvider value={session}>
              <MyToolsPane sessions={options.store} port={options.port} />
            </SessionProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </LocaleProvider>
    );
  });
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const card = (h: "claude" | "codex" | "grok" | "antigravity") => q(`tool-card-${h}`);
async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  return waitFor(() => {
    const value = read();
    if (!value) throw new Error("not yet");
    return value;
  });
}
const click = (target: HTMLElement | null) => {
  if (!target) throw new Error("missing click target");
  act(() => target.click());
};
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeAll(async () => {
  act_.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
  window.HTMLElement.prototype.scrollIntoView ??= () => undefined;
});
beforeEach(() => {
  shell.probes = probes("logged_in");
  shell.gate = null;
  shell.tauri = true;
  shell.openUrlResult = true;
  vi.mocked(listWorkHosts).mockResolvedValue([host({})]);
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  el?.remove();
  root = null;
  el = null;
  vi.clearAllMocks();
});

function setup(initialAgents: PersonalAgentSummary[] = []) {
  const cli = fakePty();
  // 셸 상태 명령과 같은 입구: 게이트로 답을 붙잡을 수 있다.
  const detect = async () => {
    if (shell.gate) await shell.gate;
    return shell.probes.filter((row): row is LocalHarnessProbe => row.id === "claude" || row.id === "codex");
  };
  const store = createHarnessSessionStore(() => ({
    login: { pty: cli.pty, loadMirror: cli.loadMirror, detect },
    unlink: { pty: cli.pty, loadMirror: cli.loadMirror, remove: vi.fn(), verify: detect },
  }));
  const server = fakePort(initialAgents);
  return { cli, store, server };
}

describe("로그인 × 호스트 상태", () => {
  it.each([
    ["logged_in", [host({})], "connected", "on", "연결됨", "내 맥 켜짐"],
    ["logged_in", [host({ online: false })], "connected", "off", "연결됨", "내 맥 꺼짐"],
    ["needs_login", [host({ online: false })], "reauth", "off", "다시 인증", "내 맥 꺼짐"],
    ["needs_login", [], "reauth", "unregistered", "다시 인증", "미등록"],
    ["unknown", [host({})], "unknown", "on", "확인 필요", "내 맥 켜짐"],
    // 남의 개인 맥과 워크스페이스 공용은 「내 맥」이 아니다.
    ["logged_in", [host({ ownerMemberId: OTHER }), host({ id: "h2", scope: "workspace" })], "connected", "unregistered", "연결됨", "미등록"],
  ] as const)("%s + 호스트 %j → %s / %s", async (auth, hosts, view, hostView, loginText, hostText) => {
    shell.probes = probes(auth);
    vi.mocked(listWorkHosts).mockResolvedValue([...hosts]);
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-login") === view && card("claude")?.getAttribute("data-host") === hostView);
    expect(q("tool-card-claude-login-pill")?.textContent).toBe(loginText);
    expect(q("tool-card-claude-host-pill")?.textContent).toBe(hostText);
  });

  it("호스트 목록을 못 읽으면 꺼짐이 아니라 확인 못 했다고 말한다", async () => {
    vi.mocked(listWorkHosts).mockRejectedValue(new Error("boom"));
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-host") === "unknown");
    expect(q("tool-card-claude-host-pill")?.textContent).toBe("내 맥 확인 못 했어요");
  });

  it("호스트 목록을 못 읽으면 「다시 읽기」가 있고 누르면 다시 읽는다", async () => {
    vi.mocked(listWorkHosts).mockRejectedValue(new Error("boom"));
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("tool-card-claude-host-retry"));
    const calls = vi.mocked(listWorkHosts).mock.calls.length;
    vi.mocked(listWorkHosts).mockResolvedValue([host({})]);
    click(q("tool-card-claude-host-retry"));
    await until(() => card("claude")?.getAttribute("data-host") === "on");
    expect(vi.mocked(listWorkHosts).mock.calls.length).toBeGreaterThan(calls);
    expect(q("tool-card-claude-host-retry")).toBeNull();
  });

  it("「문의 중」은 어디에도 없다(Claude 개인 에이전트가 켜져 있어도)", async () => {
    const { store, server } = setup([
      { id: "a1", handle: "my-claude", displayName: "my-claude", harness: "claude_code", enabled: true, label: "한지후의 개인 에이전트" },
    ]);
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    expect(document.body.textContent).not.toContain("문의 중");
  });
});

describe("로그인 중 인라인 유지", () => {
  it("모달을 닫아도(닫고 계속하기) PTY는 살아 있고 카드가 로그인 중을 말한다. 취소해야 끝난다", async () => {
    shell.probes = probes("needs_login");
    const { cli, store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-login") === "reauth");
    click(q("tool-card-claude-login"));
    await until(() => q("harness-login-dialog"));
    expect(cli.spawns[0]?.program).toMatchObject({ kind: "login", id: "claude" });
    expect(card("claude")?.getAttribute("data-login")).toBe("logging-in");

    click(q("harness-login-detach"));
    await until(() => q("harness-login-dialog") === null);
    expect(card("claude")?.getAttribute("data-login")).toBe("logging-in");
    expect(q("tool-card-claude-progress")).not.toBeNull();
    expect(cli.kills).toEqual([]);

    // 다시 열 수 있다.
    click(q("tool-card-claude-open"));
    await until(() => q("harness-login-dialog"));
    click(q("harness-login-detach"));
    await until(() => q("harness-login-dialog") === null);

    click(q("tool-card-claude-cancel"));
    await until(() => card("claude")?.getAttribute("data-login") === "reauth");
    expect(cli.kills).toEqual([1]);
  });

  it("닫은 채 로그인이 끝나면 카드가 스스로 연결됨으로 바뀐다", async () => {
    shell.probes = probes("needs_login");
    const { cli, store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-login") === "reauth");
    click(q("tool-card-claude-login"));
    await until(() => q("harness-login-dialog"));
    click(q("harness-login-detach"));
    await until(() => q("harness-login-dialog") === null);

    shell.probes = probes("logged_in");
    act(() => cli.exit(0, 0));
    await until(() => card("claude")?.getAttribute("data-login") === "connected");
    expect(q("tool-card-claude-progress")).toBeNull();
  });
});

describe("연결 끊기", () => {
  async function connectedCard() {
    const ctx = setup();
    mount({ store: ctx.store, port: ctx.server.port });
    await until(() => card("claude")?.getAttribute("data-login") === "connected");
    return ctx;
  }

  it("확인 문장을 먼저 말하고, 기본 위치 로그아웃(프로필 없음) 한 줄만 연다", async () => {
    const { cli } = await connectedCard();
    click(q("tool-card-claude-disconnect"));
    expect(q("tool-card-claude-disconnect-confirm")?.textContent).toContain("터미널에서 쓰던 로그인도 같이 풀려요");
    expect(cli.spawns).toEqual([]);
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    expect(cli.spawns[0]?.program).toEqual({ kind: "logout", id: "claude" });
  });

  it("키보드 초점: 누른 단추가 사라져도 body로 떨어지지 않고, 그대로 두면 처음 단추로 돌아온다", async () => {
    await connectedCard();
    const disconnect = q("tool-card-claude-disconnect");
    act(() => disconnect?.focus());
    click(disconnect);
    await until(() => document.activeElement === q("tool-card-claude-disconnect-keep"));
    click(q("tool-card-claude-disconnect-keep"));
    await until(() => document.activeElement === q("tool-card-claude-disconnect"));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("끊기가 끝나면 사라진 「끊는 중」 줄 대신 「로그인」으로 초점이 간다", async () => {
    const { cli } = await connectedCard();
    click(q("tool-card-claude-disconnect"));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    shell.probes = probes("needs_login");
    act(() => cli.exit(0, 0));
    await until(() => card("claude")?.getAttribute("data-login") === "disconnected");
    await until(() => document.activeElement === q("tool-card-claude-login"));
  });

  it("로그아웃이 0으로 끝나도 상태 명령이 로그인 아님을 알리기 전에는 「연결 안 됨」을 말하지 않는다", async () => {
    const { cli } = await connectedCard();
    click(q("tool-card-claude-disconnect"));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    // 상태 명령이 아직 답하지 않는다.
    let release: () => void = () => undefined;
    shell.gate = new Promise<void>((resolve) => (release = resolve));
    shell.probes = probes("needs_login");
    act(() => cli.exit(0, 0));
    await until(() => card("claude")?.getAttribute("data-login") === "disconnecting");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("연결 끊는 중");
    expect(document.body.textContent).not.toContain("연결 안 됨");
    await act(async () => release());
    await until(() => card("claude")?.getAttribute("data-login") === "disconnected");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("연결 안 됨");
  });

  it("로그아웃 뒤에도 아직 로그인이면 끊겼다고 하지 않고 이유를 말한다", async () => {
    const { cli } = await connectedCard();
    click(q("tool-card-claude-disconnect"));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    shell.probes = probes("logged_in");
    act(() => cli.exit(0, 0));
    await until(() => q("tool-card-claude-disconnect-failed"));
    expect(q("tool-card-claude-disconnect-failed")?.textContent).toContain("아직 로그인돼 있어요");
    expect(card("claude")?.getAttribute("data-login")).toBe("connected");
    expect(document.body.textContent).not.toContain("연결 안 됨");
  });

  it("로그아웃 CLI가 0이 아니게 끝나면 상태가 로그인 아님이어도 끊김으로 치지 않는다", async () => {
    const { cli } = await connectedCard();
    click(q("tool-card-claude-disconnect"));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    shell.probes = probes("needs_login");
    act(() => cli.exit(0, 1));
    await until(() => q("tool-card-claude-disconnect-failed"));
    expect(document.body.textContent).not.toContain("연결 안 됨");
  });
});

// #4252: 「연결 끊기」는 이 맥의 CLI 로그인만 푼다. 멤버인 개인 에이전트는 따로 켜져 있고, 그것이 대화 목록에
// 「오프라인」으로 남는다. 두 컨트롤이 한 카드에 있어 둘을 같은 것으로 읽은 사람에게 조용히 남던 자리다.
describe("연결을 끊어도 개인 에이전트는 켜져 있다 (#4252)", () => {
  const ON = {
    id: "a1",
    handle: "my-claude",
    displayName: "my-claude",
    harness: "claude_code" as const,
    enabled: true,
    label: "한지후의 개인 에이전트",
  };

  it("개인 에이전트가 켜져 있으면 끊기 확인이 그 사실과 정리하는 길(스위치)을 말한다", async () => {
    const ctx = setup([ON]);
    mount({ store: ctx.store, port: ctx.server.port });
    await until(() => card("claude")?.getAttribute("data-login") === "connected");
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    click(q("tool-card-claude-disconnect"));
    const line = q("tool-card-claude-disconnect-keeps-agent");
    expect(line?.textContent).toContain("연결을 끊어도 개인 에이전트는 켜져 있어요");
    // 약속은 사이드바에서 보게 될 결과와 같다: 끄면 다 읽은 대화가 목록 끝의 「나간 멤버와의 대화」 줄로 접힌다(design-review M3).
    expect(line?.textContent).toContain("다 읽은 대화는 목록에서 정리돼요");
    // 낱말은 스위치의 이름과 같다(이름이 둘이면 컨트롤도 둘이다).
    expect(line?.textContent).toContain(`「${koreanFormatMessage(PERSONAL_AGENT_KEYS.toggleLabel)}」를 끄면`);
  });

  it("개인 에이전트가 꺼져 있거나 없으면 그 문장은 없다", async () => {
    const ctx = setup();
    mount({ store: ctx.store, port: ctx.server.port });
    await until(() => card("claude")?.getAttribute("data-login") === "connected");
    click(q("tool-card-claude-disconnect"));
    expect(q("tool-card-claude-disconnect-confirm")).not.toBeNull();
    expect(q("tool-card-claude-disconnect-keeps-agent")).toBeNull();
  });

  it("끊긴 뒤에도 켜져 있는 개인 에이전트의 줄이 그 사실을 말한다", async () => {
    const ctx = setup([ON]);
    mount({ store: ctx.store, port: ctx.server.port });
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    await until(() => card("claude")?.getAttribute("data-login") === "connected");
    click(q("tool-card-claude-disconnect"));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => ctx.cli.spawns.length === 1);
    shell.probes = probes("needs_login");
    act(() => ctx.cli.exit(0, 0));
    await until(() => card("claude")?.getAttribute("data-login") === "disconnected");
    expect(q("tool-card-claude-personal")?.textContent).toContain("연결돼 있지 않아도 개인 에이전트는 켜져 있어요");
    expect(q("tool-card-claude-personal")?.textContent).toContain("다 읽은 대화는 목록에서 정리돼요");
    // 켜져 있는 그대로다: 스위치는 아직 켜짐이고 서버는 끄라는 요청을 받은 적이 없다.
    expect(card("claude")?.getAttribute("data-personal")).toBe("on");
    expect(ctx.server.disable).not.toHaveBeenCalled();
  });

  it("연결이 있는 동안에는 평소 힌트 그대로다", async () => {
    const ctx = setup([ON]);
    mount({ store: ctx.store, port: ctx.server.port });
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    await until(() => card("claude")?.getAttribute("data-login") === "connected");
    expect(q("tool-card-claude-personal")?.textContent).toContain("나만 부를 수 있어요");
    expect(q("tool-card-claude-personal")?.textContent).not.toContain("연결돼 있지 않아도");
  });

  it("문장의 낱말은 스위치 이름에서 갈라지지 않는다 (「이 스위치」 같은 새 낱말이 없다)", () => {
    const toggleLabel = koreanFormatMessage(PERSONAL_AGENT_KEYS.toggleLabel);
    for (const key of [PERSONAL_AGENT_KEYS.disconnectKeepsAgent, PERSONAL_AGENT_KEYS.toolOffKeepsAgent]) {
      const sentence = koreanFormatMessage(key);
      expect(sentence).toContain(`「${toggleLabel}」`);
      expect(sentence).not.toContain("스위치");
    }
  });

  it("두 문장은 짧다 (스위치에 포커스할 때마다 읽히므로 두 문장 안에서 끝난다, design-review L5)", () => {
    for (const key of [PERSONAL_AGENT_KEYS.disconnectKeepsAgent, PERSONAL_AGENT_KEYS.toolOffKeepsAgent]) {
      const sentence = koreanFormatMessage(key);
      expect(sentence.length).toBeLessThanOrEqual(80);
      expect(sentence.split(/(?<=요\.)\s/)).toHaveLength(2);
    }
  });
});

describe("개인 에이전트로 쓰기", () => {
  it("켜기: 스위치 → 별칭 → 개인 표식과 호스트 상태. 별칭은 소문자로 접어 보낸다", async () => {
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "ok");
    expect(q("tool-card-claude-personal-badge")).toBeNull();
    click(q("tool-card-claude-personal-switch"));
    const input = (await until(() => q("tool-card-claude-alias-input"))) as HTMLInputElement;
    expect(input.placeholder).toBe("my-claude");
    type(input, "My-Claude");
    click(q("tool-card-claude-alias-submit"));
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    expect(server.enable).toHaveBeenCalledWith("claude_code", "my-claude");
    expect(q("tool-card-claude-personal-badge")?.textContent).toBe("개인");
    expect(q("tool-card-claude-alias")?.textContent).toBe("@my-claude");
    // 켜진 카드는 호스트 상태도 함께 보인다.
    expect(q("tool-card-claude-host-pill")?.textContent).toBe("내 맥 켜짐");
  });

  it("잘못된 별칭은 보내지 않고 이유를 말한다", async () => {
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("tool-card-codex-personal")?.getAttribute("data-read") === "ok");
    click(q("tool-card-codex-personal-switch"));
    const input = (await until(() => q("tool-card-codex-alias-input"))) as HTMLInputElement;
    expect(input.placeholder).toBe("my-codex");
    type(input, "한글 별칭");
    click(q("tool-card-codex-alias-submit"));
    await until(() => q("tool-card-codex-personal-error"));
    expect(server.enable).not.toHaveBeenCalled();
  });

  it("별칭 중복(409 personal_agent_alias_taken)은 구체 문구로 말하고 켜지지 않는다", async () => {
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "ok");
    click(q("tool-card-claude-personal-switch"));
    const input = (await until(() => q("tool-card-claude-alias-input"))) as HTMLInputElement;
    type(input, "taken");
    click(q("tool-card-claude-alias-submit"));
    const error = await until(() => q("tool-card-claude-personal-error"));
    expect(error.textContent).toContain("이미 쓰는 별칭");
    expect(card("claude")?.getAttribute("data-personal")).toBe("off");
  });

  it("끄기: 스위치를 끄면 그 멤버를 비활성으로 보낸다", async () => {
    const { store, server } = setup([
      { id: "a1", handle: "my-claude", displayName: "my-claude", harness: "claude_code", enabled: true, label: "한지후의 개인 에이전트" },
    ]);
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    click(q("tool-card-claude-personal-switch"));
    await until(() => card("claude")?.getAttribute("data-personal") === "off");
    expect(server.disable).toHaveBeenCalledWith("a1");
    expect(q("tool-card-claude-personal-badge")).toBeNull();
  });

  it("끄면 명부도 다시 읽는다: 꺼진 멤버는 서버 명부(활성만)에서 빠지므로 사이드바 DM 이 이름 그대로 남지 않는다 (#4252)", async () => {
    const { store, server } = setup([
      { id: "a1", handle: "my-claude", displayName: "my-claude", harness: "claude_code", enabled: true, label: "한지후의 개인 에이전트" },
    ]);
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    const invalidate = vi.spyOn(lastClient!, "invalidateQueries");
    click(q("tool-card-claude-personal-switch"));
    await until(() => card("claude")?.getAttribute("data-personal") === "off");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["roster", WS] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai", "personal-agents", WS] });
  });

  it("켜도 명부를 다시 읽는다 (새 멤버가 멘션·DM 목록에 선다)", async () => {
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "ok");
    const invalidate = vi.spyOn(lastClient!, "invalidateQueries");
    click(q("tool-card-claude-personal-switch"));
    const input = (await until(() => q("tool-card-claude-alias-input"))) as HTMLInputElement;
    type(input, "my-claude");
    click(q("tool-card-claude-alias-submit"));
    await until(() => card("claude")?.getAttribute("data-personal") === "on");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["roster", WS] });
  });

  it("서버에 라우트가 없으면(404) · 권한 부족(403) · 그 밖의 실패(500)가 서로 다른 줄로 서고 실패에는 다시 시도가 있다", async () => {
    const cli = fakePty();
    const detectTwo = async () =>
      shell.probes.filter((row): row is LocalHarnessProbe => row.id === "claude" || row.id === "codex");
    const makeStore = () =>
      createHarnessSessionStore(() => ({
        login: { pty: cli.pty, loadMirror: cli.loadMirror, detect: detectTwo },
        unlink: { pty: cli.pty, loadMirror: cli.loadMirror, remove: vi.fn(), verify: detectTwo },
      }));
    const port = createPersonalAgentPort(WS);

    const unmountPane = () => {
      act(() => root?.unmount());
      el?.remove();
      root = null;
      el = null;
    };

    // 1) 404(서버가 싣지 않음) -> unavailable
    vi.mocked(settingsRequest).mockRejectedValueOnce(new ApiError(404, "not found"));
    mount({ store: makeStore(), port });
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "unavailable");
    expect(q("tool-card-claude-personal-switch")).toBeNull();
    expect(q("tool-card-claude-personal-retry")).toBeNull();
    const unavailableText = q("tool-card-claude-personal")?.textContent ?? "";
    expect(unavailableText).toContain(koreanFormatMessage(PERSONAL_AGENT_KEYS.unavailable));
    expect(unavailableText).not.toContain(koreanFormatMessage(LOCAL_AGENT_STAGE_KEYS.forbiddenTitle));

    unmountPane();

    // 2) 403(권한 부족) -> forbidden (첫 실행 단계와 같은 사전 키)
    vi.mocked(settingsRequest).mockRejectedValueOnce(new ApiError(403, "forbidden"));
    mount({ store: makeStore(), port });
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "forbidden");
    expect(q("tool-card-claude-personal-switch")).toBeNull();
    expect(q("tool-card-claude-personal-retry")).toBeNull();
    const forbiddenText = q("tool-card-claude-personal")?.textContent ?? "";
    expect(forbiddenText).toContain(koreanFormatMessage(LOCAL_AGENT_STAGE_KEYS.forbiddenTitle));
    expect(forbiddenText).not.toContain(koreanFormatMessage(PERSONAL_AGENT_KEYS.unavailable));
    expect(forbiddenText).not.toContain("서버가 업데이트되면");

    unmountPane();

    // 3) 그 밖의 실패(500) -> error (불러오기 실패 알림 + 다시 시도)
    vi.mocked(settingsRequest).mockRejectedValueOnce(new ApiError(500, "server error"));
    mount({ store: makeStore(), port });
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "error");
    expect(q("tool-card-claude-personal-switch")).toBeNull();
    const alert = q("tool-card-claude-personal")?.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(koreanFormatMessage(PERSONAL_AGENT_KEYS.loadFailed));
    const retryButton = q("tool-card-claude-personal-retry");
    expect(retryButton).not.toBeNull();
    expect(retryButton?.textContent).toBe(koreanFormatMessage(PERSONAL_AGENT_KEYS.retry));

    // 다시 시도를 누르면 서버를 다시 묻고 정상 응답 시 스위치가 돌아온다.
    vi.mocked(settingsRequest).mockResolvedValueOnce({ agents: [] });
    click(retryButton);
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "ok");
    expect(q("tool-card-claude-personal-switch")).not.toBeNull();

    // 세 상태의 줄 문구는 서로 다르다.
    expect(
      new Set([
        koreanFormatMessage(PERSONAL_AGENT_KEYS.unavailable),
        koreanFormatMessage(LOCAL_AGENT_STAGE_KEYS.forbiddenTitle),
        koreanFormatMessage(PERSONAL_AGENT_KEYS.loadFailed),
      ]).size
    ).toBe(3);
  });
});

describe("웹(데스크탑 아님)", () => {
  it("로그인 상태를 말하지 않고 맥에서 확인하라고 하며, 호스트 상태와 앱 받기 길은 보인다", async () => {
    shell.tauri = false;
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-host") === "on");
    expect(card("claude")?.getAttribute("data-login")).toBe("remote");
    expect(q("tool-card-claude-login-pill")).toBeNull();
    expect(q("tool-card-claude-login")).toBeNull();
    expect(q("tool-card-claude-web-note")?.textContent).toContain("내 맥에서 확인해요");
    // 받는 단추는 바깥으로 보내지 않고 「앱 받기」 창을 연다(#8092).
    expect(q("ai-accounts-get-app")?.tagName).toBe("BUTTON");
    await act(async () => q("ai-accounts-get-app")!.click());
    expect(getAppOpener()).toBe(q("ai-accounts-get-app"));
    act(() => closeGetApp());
    // 서버가 하는 일(개인 에이전트)은 웹에서도 된다.
    await until(() => q("tool-card-claude-personal")?.getAttribute("data-read") === "ok");
    expect(q("tool-card-claude-personal-switch")).not.toBeNull();
    // 웹에서는 4종 감지를 돌리지 않고, 뒤 두 도구의 설치 상태도 지어내지 않는다(#6494).
    expect(vi.mocked(detectLocalTools)).not.toHaveBeenCalled();
    expect(q("my-tools-rescan")).toBeNull();
    expect(q("my-tools-scan-status")).toBeNull();
    expect(q("tool-cards")?.querySelectorAll(":scope > li")).toHaveLength(4);
    expect(card("grok")?.getAttribute("data-install")).toBe("remote");
    expect(card("antigravity")?.getAttribute("data-install")).toBe("remote");
    expect(q("tool-card-grok-install-pill")).toBeNull();
    expect(q("tool-card-antigravity-install-pill")).toBeNull();
    expect(q("tool-card-grok-detail")?.textContent).toContain("데스크탑 앱에서 확인해요");
    expect(q("tool-card-antigravity-guide")?.getAttribute("href")).toBe(INSTALL_ONLY_TOOL_GUIDE_URL.antigravity);
  });
});

describe("내 도구 4종 목록과 전체 「다시 찾기」 (#6494)", () => {
  it("목록은 정확히 4줄이고, 뒤 둘은 설치 여부와 설치 안내만 보인다(로그인 단추 · 상태 · 버전 0개)", async () => {
    shell.probes = [
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: false, auth: "unknown" },
      { id: "grok", installed: true, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");

    const items = q("tool-cards")?.querySelectorAll(":scope > li");
    expect(items).toHaveLength(4);
    expect(card("claude")?.getAttribute("data-login")).toBe("connected");
    expect(card("codex")?.getAttribute("data-login")).toBe("not-installed");
    expect(card("codex")?.textContent).toContain("설치한 뒤 다시 찾아 주세요");
    expect(card("grok")?.getAttribute("data-install")).toBe("installed");
    expect(card("antigravity")?.getAttribute("data-install")).toBe("not-installed");
    expect(q("tool-card-grok-install-pill")?.textContent).toBe("설치됨");
    expect(q("tool-card-antigravity-install-pill")?.textContent).toBe("설치 안 됨");

    // 뒤 둘에는 로그인 단추 · 로그인 알약 · 개인 에이전트 스위치가 0개.
    for (const id of ["grok", "antigravity"] as const) {
      expect(q(`tool-card-${id}-login`)).toBeNull();
      expect(q(`tool-card-${id}-login-pill`)).toBeNull();
      expect(q(`tool-card-${id}-personal-switch`)).toBeNull();
      expect(q(`tool-card-${id}-version`)).toBeNull();
    }
    // 증보 A1: 넷째 줄은 Grok Build 줄과 같은 뜻이다 — API 키 안내 · 로그인 글 0.
    expect(q("tool-card-antigravity-detail")?.textContent).not.toContain("API 키");
    expect(q("tool-card-antigravity-guide")?.textContent).toBe("설치 안내");
    expect(card("antigravity")?.textContent).toContain("Antigravity");
    expect(card("antigravity")?.textContent).not.toContain("Gemini");

    click(q("tool-card-grok-guide"));
    await waitFor(() =>
      expect(vi.mocked(openExternalUrl)).toHaveBeenCalledWith(INSTALL_ONLY_TOOL_GUIDE_URL.grok)
    );
    click(q("tool-card-antigravity-guide"));
    await waitFor(() =>
      expect(vi.mocked(openExternalUrl)).toHaveBeenCalledWith(INSTALL_ONLY_TOOL_GUIDE_URL.antigravity)
    );
  });

  it("공식 안내 열기에 실패하면 인라인 오류를 보인다", async () => {
    shell.openUrlResult = false;
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    click(q("tool-card-antigravity-guide"));
    const alert = await until(() => q("tool-card-antigravity-open-failed"));
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("열지 못했어요");
  });

  it("전체 「다시 찾기」 한 번으로 넷의 상태를 새로 읽고 읽는 동안과 끝난 뒤 상태를 보인다 (서버 요청 · 멤버 생성 · 자동 설치 0건)", async () => {
    shell.probes = probes("logged_in", "needs_login", { grok: false, antigravity: false });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { cli, store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    expect(vi.mocked(detectLocalTools)).toHaveBeenCalledTimes(1);
    const hostsCallsBefore = vi.mocked(listWorkHosts).mock.calls.length;

    let release: () => void = () => undefined;
    shell.gate = new Promise<void>((resolve) => (release = resolve));
    shell.probes = [
      { id: "claude", installed: true, auth: "unknown" },
      { id: "codex", installed: true, auth: "logged_in" },
      { id: "grok", installed: true, auth: "unknown" },
      { id: "antigravity", installed: true, auth: "unknown" },
    ];

    const rescan = q("my-tools-rescan") as HTMLButtonElement | null;
    rescan?.focus();
    click(rescan);
    // 읽는 동안: 단추 busy(초점 유지 · 중복 누름 차단) + 네 카드 모두 확인 중 + status 문구
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "scanning");
    expect(q("my-tools-rescan")?.getAttribute("aria-busy")).toBe("true");
    expect((q("my-tools-rescan") as HTMLButtonElement)?.disabled).toBe(false);
    expect(document.activeElement).toBe(q("my-tools-rescan"));
    expect(q("my-tools-rescan")?.querySelector("[data-button-busy-spinner]")).not.toBeNull();
    expect(q("my-tools-rescan")?.textContent).toContain("찾는 중");
    expect(card("claude")?.getAttribute("data-login")).toBe("checking");
    expect(card("grok")?.getAttribute("data-install")).toBe("checking");
    expect(card("antigravity")?.getAttribute("data-install")).toBe("checking");

    // 중복 클릭은 추가 스캔을 발생시키지 않는다.
    click(q("my-tools-rescan"));
    expect(vi.mocked(detectLocalTools)).toHaveBeenCalledTimes(2);

    await act(async () => release());
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "rescanned");
    expect(q("my-tools-rescan")?.getAttribute("aria-busy")).toBeNull();
    expect(q("my-tools-rescan")?.textContent).toContain("다시 찾기");
    expect(q("my-tools-scan-status")?.textContent).toContain("다시 확인했어요");

    // 새 4종 상태 반영 + unknown은 「확인 필요」
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("확인 필요");
    expect(q("tool-card-codex-login-pill")?.textContent).toBe("연결됨");
    expect(q("tool-card-grok-install-pill")?.textContent).toBe("설치됨");
    expect(q("tool-card-antigravity-install-pill")?.textContent).toBe("설치됨");

    // 감지 결과로 서버 요청 · 멤버 생성 · PTY 자동 설치는 0건.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(server.enable).not.toHaveBeenCalled();
    expect(server.disable).not.toHaveBeenCalled();
    expect(cli.spawns).toEqual([]);
    expect(vi.mocked(listWorkHosts).mock.calls.length).toBe(hostsCallsBefore);
    fetchSpy.mockRestore();
  });

  it("전체 다시 찾기 도중 앞 카드 로그인 완료(재확인)가 겹쳐도 바쁨이 풀리고 최신 값이 남으며 다시 누를 수 있다 (#6494 H1)", async () => {
    shell.probes = probes("needs_login", "needs_login", { grok: false, antigravity: false });
    const { cli, store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    expect(vi.mocked(detectLocalTools)).toHaveBeenCalledTimes(1);

    // Claude 로그인을 열고 「닫고 계속하기」로 닫는다.
    click(q("tool-card-claude-login"));
    await until(() => q("harness-login-dialog"));
    click(q("harness-login-detach"));
    await until(() => q("harness-login-dialog") === null);
    expect(card("claude")?.getAttribute("data-login")).toBe("logging-in");

    // 2번째 호출(전체 다시 찾기)과 3번째 호출(로그인 완료 뒤 카드 재확인)을 따로 붙잡는다.
    let releaseRescan: (rows: LocalToolProbe[]) => void = () => undefined;
    let releaseRecheck: (rows: LocalToolProbe[]) => void = () => undefined;
    vi.mocked(detectLocalTools)
      .mockImplementationOnce(
        () =>
          new Promise<LocalToolProbe[]>((resolve) => {
            releaseRescan = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<LocalToolProbe[]>((resolve) => {
            releaseRecheck = resolve;
          })
      );

    click(q("my-tools-rescan"));
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "scanning");
    expect(q("my-tools-rescan")?.getAttribute("aria-busy")).toBe("true");
    expect(vi.mocked(detectLocalTools)).toHaveBeenCalledTimes(2);

    // 다시 찾기가 도는 동안 로그인이 끝난다 → 카드가 onRecheck("claude")를 부른다.
    const latestProbes = probes("logged_in", "logged_in", { grok: true, antigravity: true });
    shell.probes = latestProbes;
    act(() => cli.exit(0, 0));
    await until(() => vi.mocked(detectLocalTools).mock.calls.length === 3);

    // 더 늦게 시작한 재확인이 먼저 끝나고, 먼저 시작한 다시 찾기가 낡은 값으로 늦게 끝난다.
    await act(async () => releaseRecheck(latestProbes));
    await act(async () => releaseRescan(probes("needs_login", "needs_login", { grok: false, antigravity: false })));

    await until(() => q("my-tools-rescan")?.getAttribute("aria-busy") === null);
    expect(q("my-tools-scan-status")?.getAttribute("data-scan-state")).toBe("rescanned");
    expect(q("my-tools-rescan")?.textContent).toContain("다시 찾기");
    expect(card("claude")?.getAttribute("data-login")).toBe("connected");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("연결됨");
    expect(card("codex")?.getAttribute("data-login")).toBe("connected");
    expect(card("grok")?.getAttribute("data-install")).toBe("installed");
    expect(card("antigravity")?.getAttribute("data-install")).toBe("installed");

    // 끝난 뒤 다시 「다시 찾기」를 누르면 새 스캔 호출이 늘어난다.
    click(q("my-tools-rescan"));
    await until(() => vi.mocked(detectLocalTools).mock.calls.length === 4);
    await until(() => q("my-tools-rescan")?.getAttribute("aria-busy") === null);
  });

  it("연결 끊기를 끝낸 뒤 탭을 떠났다 돌아와도 카드 알약이 「확인 중」에 멈추지 않고 다시 찾기가 동작한다 (#6494 H1)", async () => {
    shell.probes = probes("logged_in", "needs_login", { grok: true, antigravity: false });
    const { cli, store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-login") === "connected");

    // Claude 연결 끊기 완료(보관소에 done 기록이 남는다).
    click(q("tool-card-claude-disconnect"));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    shell.probes = probes("needs_login", "needs_login", { grok: true, antigravity: false });
    act(() => cli.exit(0, 0));
    await until(() => card("claude")?.getAttribute("data-login") === "disconnected");

    // 다른 탭에 갔다가 「내 도구」로 돌아온다(같은 보관소로 다시 마운트).
    act(() => root?.unmount());
    el?.remove();
    root = null;
    el = null;
    mount({ store, port: server.port });

    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    expect(q("my-tools-rescan")?.getAttribute("aria-busy")).toBeNull();
    expect(card("claude")?.getAttribute("data-login")).toBe("disconnected");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("연결 안 됨");
    expect(card("codex")?.getAttribute("data-login")).toBe("reauth");
    expect(card("grok")?.getAttribute("data-install")).toBe("installed");

    const callsBefore = vi.mocked(detectLocalTools).mock.calls.length;
    click(q("my-tools-rescan"));
    await until(() => vi.mocked(detectLocalTools).mock.calls.length === callsBefore + 1);
    await until(() => q("my-tools-rescan")?.getAttribute("aria-busy") === null);
    expect(card("claude")?.getAttribute("data-login")).toBe("disconnected");
  });
});

describe("영어 화면 한글 0자 · 머리글 부제 다듬기 (#6519)", () => {
  function assertNoHangulInDom(container: HTMLElement) {
    expect(container.textContent).not.toMatch(/[가-힣]/);
    for (const node of container.querySelectorAll("[aria-label], [placeholder], [title]")) {
      for (const attr of ["aria-label", "placeholder", "title"]) {
        const val = node.getAttribute(attr);
        if (val) expect(val, `${attr}=${val}`).not.toMatch(/[가-힣]/);
      }
    }
  }

  it("한국어 머리글 부제가 「로그인한 구독 CLI」를 쓰지 않고 네 도구 목록과 맞는 말을 한다", async () => {
    const { store, server } = setup();
    mount({ store, port: server.port, locale: koLocale });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    const header = q("ai-hub-pane-accounts");
    expect(header?.textContent).toContain("이 컴퓨터에서 나만 쓰는 CLI 도구예요.");
    expect(header?.textContent).not.toContain("로그인한 구독 CLI");
  });

  it("영어 데스크탑 화면(혼합 · 미등록 · 개인 에이전트 · 끊기 확인 · 끊는 중 · 확인 중)에 한글 0자다", async () => {
    shell.probes = probes("logged_in", "needs_login", { grok: true, antigravity: false });
    vi.mocked(listWorkHosts).mockResolvedValue([]);
    const { cli, store, server } = setup([
      {
        id: "a1",
        handle: "my-claude",
        displayName: "my-claude",
        harness: "claude_code",
        enabled: true,
        label: "Personal agent",
      },
    ]);
    mount({ store, port: server.port, locale: enLocale });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    await until(() => card("claude")?.getAttribute("data-personal") === "on");

    expect(q("ai-hub-pane-accounts")?.querySelector("h2")?.textContent).toBe("My tools");
    expect(q("tool-cards")?.getAttribute("aria-label")).toBe("My tools");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("Connected");
    expect(q("tool-card-codex-login-pill")?.textContent).toBe("Sign in again");
    expect(q("tool-card-claude-host-pill")?.textContent).toBe("Not registered");
    expect(q("tool-card-claude-personal-badge")?.textContent).toBe("Personal");
    expect(q("tool-card-grok-install-pill")?.textContent).toBe("Installed");
    expect(q("tool-card-antigravity-install-pill")?.textContent).toBe("Not installed");
    assertNoHangulInDom(q("ai-tools-pane")!);

    // 끊기 확인 상자 + 끊는 중 두 문장(signing-out · verifying)
    click(q("tool-card-claude-disconnect"));
    const confirmBox = await until(() => q("tool-card-claude-disconnect-confirm"));
    expect(confirmBox.getAttribute("aria-label")).toBe("Disconnect");
    assertNoHangulInDom(q("ai-tools-pane")!);

    let release: () => void = () => undefined;
    shell.gate = new Promise<void>((resolve) => (release = resolve));
    click(q("tool-card-claude-disconnect-go"));
    await until(() => cli.spawns.length === 1);
    expect(q("tool-card-claude-disconnecting")?.textContent).toBe("Signing out.");
    assertNoHangulInDom(q("ai-tools-pane")!);

    shell.probes = probes("needs_login", "needs_login", { grok: true, antigravity: false });
    act(() => cli.exit(0, 0));
    await until(() => q("tool-card-claude-disconnecting")?.textContent === "Checking that you're signed out.");
    assertNoHangulInDom(q("ai-tools-pane")!);

    await act(async () => release());
    await until(() => card("claude")?.getAttribute("data-login") === "disconnected");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("Not connected");
    assertNoHangulInDom(q("ai-tools-pane")!);
  });

  it("영어 데스크탑 화면(unknown · 미설치 · 호스트 오류 · 웹 모드)에도 한글 0자다", async () => {
    shell.probes = [
      { id: "claude", installed: true, auth: "unknown" },
      { id: "codex", installed: false, auth: "unknown" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    vi.mocked(listWorkHosts).mockRejectedValue(new Error("boom"));
    const { store, server } = setup();
    mount({ store, port: server.port, locale: enLocale });
    await until(() => card("claude")?.getAttribute("data-host") === "unknown");
    expect(q("tool-card-claude-login-pill")?.textContent).toBe("Needs check");
    expect(q("tool-card-codex-login-pill")?.textContent).toBe("Not installed");
    expect(q("tool-card-claude-host-pill")?.textContent).toBe("Couldn't check my Mac");
    assertNoHangulInDom(q("ai-tools-pane")!);

    // 웹 모드
    act(() => root?.unmount());
    el?.remove();
    root = null;
    el = null;
    shell.tauri = false;
    vi.mocked(listWorkHosts).mockResolvedValue([host({ online: false })]);
    const webCtx = setup();
    mount({ store: webCtx.store, port: webCtx.server.port, locale: enLocale });
    await until(() => card("claude")?.getAttribute("data-host") === "off");
    expect(q("ai-accounts-get-app")?.textContent).toBe("Get the desktop app");
    expect(q("ai-accounts-open-app")?.textContent).toBe("Already installed: Open the oort app");
    assertNoHangulInDom(q("ai-tools-pane")!);
  });
});

describe("내 도구 카드 모양 (시안 10 H8)", () => {
  const primaries = () =>
    [...(q("ai-tools-pane")?.querySelectorAll("button, a") ?? [])].filter((el) => el.className.includes("bg-primary"));

  it("「나만」 띠 하나 · 두 칸 격자의 도구 카드 넷 · 받은 개인 키 카드의 「나만」 칩 · 내 기본값 셋 줄", async () => {
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => q("my-tools-scan-status")?.getAttribute("data-scan-state") === "ready");
    const pane = q("ai-tools-pane") as HTMLElement;
    expect(pane.querySelectorAll("[data-testid='my-tools-only-me']")).toHaveLength(1);
    expect(q("my-tools-only-me")?.textContent).toBe("여기 있는 것은 나만 써요. 팀 에이전트는 내 구독을 쓰지 않아요.");
    // 띠는 화면 맨 위다.
    expect(pane.firstElementChild?.getAttribute("data-testid")).toBe("my-tools-only-me");
    // 창이 아니라 이 칸의 폭을 본다: 대화 옆에 터미널이 서면 창은 넓어도 칸은 좁다(#8091).
    expect(q("tool-cards")?.className).toContain("@2xl:grid-cols-2");
    expect(q("tool-cards")?.querySelectorAll(":scope > li")).toHaveLength(4);
    for (const id of ["claude", "codex", "grok", "antigravity"] as const) {
      expect(card(id)?.hasAttribute("data-ui-card")).toBe(true);
      expect(card(id)?.querySelector("[data-tool-mark]")).not.toBeNull();
    }
    // 「받은 개인 키」 카드의 모양은 PersonalKeys.flow.test.tsx 가 잰다(여기서는 그 칸을 비워 둔다).
    expect(q("my-tools-defaults-open")?.getAttribute("href")).toBe("/ai/team-keys");
    // 밑줄 글 링크 0 · 가는 선으로만 가른 구획 0.
    expect([...pane.querySelectorAll("a")].filter((a) => /(^|\s)(hover:)?underline(\s|$)/.test(a.className))).toEqual([]);
    expect([...pane.querySelectorAll<HTMLElement>("*")].filter((n) => /(^|\s)border-[tb](\s|$)/.test(n.getAttribute("class") ?? ""))).toEqual([]);
  });

  it("다 연결된 답: 주 단추 0", async () => {
    shell.probes = probes("logged_in", "logged_in");
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("codex")?.getAttribute("data-login") === "connected" && card("claude")?.getAttribute("data-login") === "connected");
    expect(primaries()).toEqual([]);
  });

  it("로그인이 풀린 답: 주 단추는 맨 앞 도구의 「로그인」 하나, 다른 도구의 로그인은 보조 단추", async () => {
    shell.probes = probes("needs_login", "needs_login");
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("codex")?.getAttribute("data-login") === "reauth" && card("claude")?.getAttribute("data-login") === "reauth");
    expect(primaries().map((el) => el.getAttribute("data-testid"))).toEqual(["tool-card-claude-login"]);
    expect(q("tool-card-codex-login")).not.toBeNull();
    // 뒤 두 도구에는 로그인 단추가 없다.
    expect(q("tool-card-grok-login")).toBeNull();
    expect(q("tool-card-antigravity-login")).toBeNull();
  });

  it("브라우저: 주 단추는 「데스크탑 앱 받기」 하나이고 로그인 단추 0, 안내 띠가 선다", async () => {
    shell.tauri = false;
    shell.probes = probes("needs_login", "needs_login");
    const { store, server } = setup();
    mount({ store, port: server.port });
    await until(() => card("claude")?.getAttribute("data-host") === "on");
    expect(primaries().map((el) => el.getAttribute("data-testid"))).toEqual(["ai-accounts-get-app"]);
    expect(q("ai-tools-pane")?.querySelectorAll("[data-testid$='-login']")).toHaveLength(0);
    expect(q("my-tools-web-band")?.textContent).toContain("로그인은 데스크탑 앱에서 해요.");
    expect(q("my-tools-only-me")).not.toBeNull();
  });
});
