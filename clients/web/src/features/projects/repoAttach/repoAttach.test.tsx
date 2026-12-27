// @vitest-environment jsdom

import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { NetworkError } from "@momo/core/lib/http";
import { FakeRepoAttachShell } from "@/testing/repoAttachShell";
import { ATTACH_BLOCKS, type AttachTool } from "@/lib/tauriRepoAttach";
import type { AttachEnd } from "./repoAttach";

// 저장소 붙이기의 웹 쪽 (#8080, ADR-0190 D3-q의 2 · 4 · 7 · 8 · 9 · 12). 셸은 IPC 자리의 대역(`FakeRepoAttachShell`), 서버는 HTTP 자리의 대역이다.
// 화면은 다음 칸이라 여기서는 단추만 있는 자리로 잰다. 화면이 서면 진짜 단추로 2를 다시 잰다.

const WS = "0190ffff-0000-7000-8000-000000000001";
const ME = "0190aaaa-0000-7000-8000-000000000001";
const SOMEONE = "0190aaaa-0000-7000-8000-000000000002";
const P1 = "0190cccc-0000-7000-8000-000000000001";
const P2 = "0190cccc-0000-7000-8000-000000000002";
const FOLDER = "/Users/x/projects/비밀-저장소";
const SECRET = "TESTvalueTESTvalueTESTvalueTESTvalue1234567";
const PASSWORD = "시험-비밀번호-1";
const number = (n: number) => `0190dddd-0000-7000-8000-00000000000${n}`;

const world = vi.hoisted(() => ({
  shell: null as unknown as FakeRepoAttachShell, offline: false, signedIn: "", gate: null as Promise<void> | null, made: [] as { token: string }[],
}));
const server = {
  asked: [] as string[],
  bodies: [] as string[],
  live: new Set<string>(),
  made: 0,
  narrows: true,
  down: false,
  gone: false,
  checking: null as Promise<void> | null,
};
const answer = async (path: string, init?: { method?: string; body?: string }): Promise<unknown> => {
  const method = init?.method ?? "GET";
  const at = path.replace(`/v1/workspaces/${WS}/dev-access`, "");
  server.asked.push(`${method} ${at}`);
  server.bodies.push(path, init?.body ?? "");
  if (server.down) throw new NetworkError("unreachable", 0);
  if (method === "GET" && at === "") {
    return { policy: "members", canCreate: true, canManageAll: false, allowedScopes: ["dev:identity", "dev:work:read", "dev:work:write", "dev:work:report"] };
  }
  const card = (id: string, projectId: string) => ({
    id, kind: "card", name: "x", tool: "claude_code", scopes: ["dev:identity"], memberId: ME, createdAtMs: 1, expiresAtMs: 2, ...(server.narrows ? { projectId } : {}),
  });
  if (method === "GET" && at === "/credentials") return { credentials: [...server.live].map((id) => card(id, P1)) };
  if (method === "POST" && at === "/credentials") {
    if (server.checking) await server.checking;
    const body = JSON.parse(init!.body!) as { currentPassword: string; projectId: string };
    if (body.currentPassword !== PASSWORD) throw new ApiError(403, "no", "current_password_incorrect");
    const id = number((server.made += 1));
    server.live.add(id);
    return { ...card(id, body.projectId), token: `momo_dev_v1.${WS}.${SECRET}` };
  }
  const ended = /^\/credentials\/(.+)$/.exec(at)?.[1];
  if (method === "DELETE" && ended !== undefined) {
    if (server.gone) throw new ApiError(404, "no such credential");
    return { id: ended, kind: "card", revokedNow: server.live.delete(ended) };
  }
  throw new Error(`${method} ${path}`);
};
vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<object>()),
  authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
    const body = await answer(path, init);
    return { json: () => body, jsonOrNull: () => body };
  },
}));
vi.mock("@momo/core/lib/sessionStamp", async (orig) => ({ ...(await orig<object>()), sessionStamp: () => ({ member: world.signedIn }) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args?: Record<string, unknown>) => {
    if (command === "repo_attach_run" && world.gate) await world.gate;
    return world.shell.invoke(command, args);
  },
  Channel: class { onmessage = () => {}; },
}));
vi.mock("@/features/settings/devAccessQuery", async (orig) => {
  const real = await orig<typeof import("@/features/settings/devAccessQuery")>();
  const createDevCredentialFn: typeof real.createDevCredentialFn = (ws) => async (asked) => {
    const one = await real.createDevCredentialFn(ws)(asked);
    world.made.push(one);
    return one;
  };
  return { ...real, createDevCredentialFn };
});
vi.mock("@/lib/env", async (orig) => ({ ...(await orig<object>()), IS_TAURI: true }));
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: WS, session: { member: { id: ME } } }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => world.offline }));
const { useRepoAttach } = await import("./useRepoAttach");
const { RepoAttachLeftovers } = await import("./RepoAttachLeftovers");

const posts = () => server.asked.filter((one) => one.startsWith("POST")).length;
const ends = () => server.asked.filter((one) => one.startsWith("DELETE")).map((one) => one.replace("DELETE /credentials/", ""));
const left = (n: number, memberId = ME) => ({ server: world.shell.server, workspaceId: WS, memberId, connectionId: number(n) });
const row = (n: number, over: object = {}) =>
  world.shell.row({ folder: FOLDER, connectionId: number(n), workspaceId: WS, memberId: ME, projectId: P1, ...over });

let client: QueryClient;
let desk: ReturnType<typeof useRepoAttach>;
let said: string[];
let last: AttachEnd;
function Desk({ tool = "claude_code" as AttachTool, instead }: { tool?: AttachTool; instead?: string }) {
  desk = useRepoAttach(P1);
  const [typed, setTyped] = useState("");
  const tell = async (end: Promise<AttachEnd>) => said.push((last = await end).outcome);
  return (
    <>
      <output>{JSON.stringify(desk.list ?? null)}</output>
      <pre data-testid="pane">{JSON.stringify(desk.pane)}</pre>
      <input aria-label="password" value={typed} onChange={(event) => setTyped(event.target.value)} />
      <button
        onClick={() => {
          const box = { value: typed };
          setTyped("");
          void tell(desk.attach(tool, FOLDER, box, instead));
        }}
      >
        attach
      </button>
      <button onClick={() => void tell(desk.again(tool, FOLDER, desk.list?.waiting[0]?.prepared))}>again</button>
      <button onClick={() => void tell(desk.detach(desk.list!.rows[0]!.connectionId))}>detach</button>
      <button onClick={desk.closePane}>close</button>
    </>
  );
}
const show = (node = <Desk />) => render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
const open = async (node?: React.ReactElement) => {
  const view = show(node);
  await waitFor(() => expect(desk.list).not.toBeUndefined());
  return view;
};
const click = (name: string) => act(async () => void fireEvent.click(screen.getByText(name)));
const type = (password = PASSWORD) => fireEvent.change(screen.getByLabelText("password"), { target: { value: password } });
/** 누르고 끝까지 기다린다. */
const press = async (name: string, password?: string) => {
  if (password !== undefined) type(password);
  const before = said.length;
  await click(name);
  await waitFor(() => expect(said.length).toBe(before + 1));
  return said.at(-1);
};
const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });

beforeEach(() => {
  vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "" });
  window.localStorage.clear();
  world.shell = new FakeRepoAttachShell();
  Object.assign(world, { offline: false, signedIn: `${WS}:${ME}`, gate: null, made: [] });
  Object.assign(server, { asked: [], bodies: [], live: new Set(), made: 0, narrows: true, down: false, gone: false, checking: null });
  client = new QueryClient();
  said = [];
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("D3-q 2 — 사람이 누른 그때만", () => {
  it("그려지기만 하면 명령 0, 읽기 1. 창 초점과 다시 이어짐은 셸을 부르지 않는다", async () => {
    await open();
    await act(async () => { window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("online")); });
    await settle();
    expect(world.shell.ran).toEqual([]);
    expect(world.shell.reads).toBe(1);
    expect(server.asked).toEqual([]);
  });

  it("「붙이기」를 누르면 C1과 C2가 한 번씩, 「떼기」를 누르면 C3과 C4가 한 번씩이다", async () => {
    await open();
    expect(await press("attach", PASSWORD)).toBe("attached");
    expect(world.shell.ran).toEqual(["attach", "add"]);
    expect(desk.list?.rows).toHaveLength(1);
    expect(desk.pane?.steps.map((one) => [one.line, one.state])).toEqual([
      ["oort login --server https://oort.example --with-token --here", "done"],
      ["claude mcp add --scope user oort -- oort mcp --tool claude_code", "done"],
    ]);
    expect(await press("detach")).toBe("detached");
    expect(world.shell.ran).toEqual(["attach", "add", "detach", "remove"]);
    expect(desk.list?.rows).toEqual([]);
  });

  it("창만 열고 닫으면 0이다", async () => {
    await open();
    await act(async () => void (await desk.look("claude_code", FOLDER)));
    type();
    await click("close");
    await settle();
    expect(world.shell.ran).toEqual([]);
    expect(posts()).toBe(0);
  });

  it("서버가 비밀번호를 보는 사이에 닫으면 아무것도 돌지 않고, 만든 연결은 끊긴다", async () => {
    let answered = () => {};
    server.checking = new Promise((resolve) => (answered = resolve));
    await open();
    type();
    await click("attach");
    await waitFor(() => expect(posts()).toBe(1));
    await click("close");
    await act(async () => answered());
    await waitFor(() => expect(said).toEqual(["cancelled"]));
    expect(world.shell.ran).toEqual([]);
    expect(world.shell.values).toEqual([]);
    await waitFor(() => expect(ends()).toEqual([number(1)]));
    expect(world.shell.toEnd).toEqual([]);
    expect(desk.pane).toBeNull();
  });

  it("도는 칸을 닫으면 끝나고 뒤의 명령은 0이다. 「다시」는 비밀번호도 새 연결도 없이 이어 간다", async () => {
    world.shell.slow = true;
    await open();
    type();
    await click("attach");
    await waitFor(() => expect(desk.pane?.steps).toHaveLength(1));
    await click("close");
    await waitFor(() => expect(said).toEqual(["not_attached"]));
    expect(world.shell.ran).toEqual(["attach"]);
    expect(desk.pane).toBeNull();
    expect(desk.list?.waiting).toHaveLength(1);
    world.shell.slow = false;
    expect(await press("again")).toBe("attached");
    expect(world.shell.ran).toEqual(["attach", "attach", "add"]);
    expect(posts()).toBe(1);
    expect(ends()).toEqual([]);
  });

  it("닫는 말이 돌리는 말을 앞질러도 끝난다", async () => {
    let through = () => {};
    world.gate = new Promise((resolve) => (through = resolve));
    world.shell.slow = true;
    await open();
    type();
    await click("attach");
    await waitFor(() => expect(world.shell.values).toHaveLength(1));
    await settle();
    await click("close");
    await act(async () => through());
    await waitFor(() => expect(said).toEqual(["not_attached"]));
    expect(world.shell.ran).toEqual(["attach"]);
    expect(desk.pane).toBeNull();
  });

  it("화면이 사라지면 도는 것을 끝낸다. 한 번에 하나만 돈다", async () => {
    world.shell.slow = true;
    const view = await open();
    type();
    await click("attach");
    await waitFor(() => expect(desk.pane?.steps).toHaveLength(1));
    expect(await press("again")).toBe("busy");
    view.unmount();
    await settle();
    expect(world.shell.ran).toEqual(["attach"]);
    expect(world.shell.heard.map(([command]) => command)).toContain("repo_attach_stop");
  });
});

describe("D3-q 4 — 값은 셸로 한 번 넘어가고 웹에 남지 않는다", () => {
  const everywhere = () => JSON.stringify([
    client.getQueryCache().getAll().map((one) => one.state),
    client.getMutationCache().getAll().map((one) => one.state),
    desk.list, desk.pane, said, document.body.innerHTML, { ...window.localStorage }, { ...window.sessionStorage },
  ]);

  it("맡긴 뒤 상태 · 캐시 · 화면 · 저장소 · 로그 어디에도 없다. 실패해서 셸이 들고 있어도 그렇다", async () => {
    const logs = (["log", "warn", "error", "info", "debug"] as const).map((kind) => vi.spyOn(console, kind));
    world.shell.exits = { attach: 7 };
    await open();
    expect(await press("attach", PASSWORD)).toBe("not_attached");
    expect(world.shell.values).toEqual([`momo_dev_v1.${WS}.${SECRET}`]);
    expect(world.made.map((one) => one.token)).toEqual([""]);
    expect(desk.list?.waiting).toHaveLength(1);
    expect(everywhere()).not.toContain(SECRET);
    world.shell.exits = {};
    expect(await press("again")).toBe("attached");
    expect(everywhere()).not.toContain(SECRET);
    expect(world.shell.values).toEqual([]);

    const carried = world.shell.heard.filter((one) => JSON.stringify(one).includes(SECRET)).map(([command]) => command);
    expect(carried).toEqual(["repo_attach_hold"]);
    expect(server.bodies.join()).not.toContain(SECRET);
    // 객체로 적은 것도 펴서 본다.
    expect(JSON.stringify(logs.map((one) => one.mock.calls))).not.toContain(SECRET);
    // 비밀번호는 서버로만 한 번 간다.
    expect(server.bodies.filter((one) => one.includes(PASSWORD))).toHaveLength(1);
    expect(JSON.stringify(world.shell.heard)).not.toContain(PASSWORD);
    logs.forEach((one) => one.mockRestore());
  });

  it("비밀번호 상자는 막혀서 서버에 안 갔어도 비워진다", async () => {
    world.shell.blocked = "no_claude";
    await open();
    const box = { value: PASSWORD };
    await act(async () => void (await desk.attach("claude_code", FOLDER, box)));
    expect(box.value).toBe("");
    // 다른 것이 도는 중이라 시작도 못 했을 때도.
    Object.assign(world.shell, { blocked: null, slow: true });
    type();
    await click("attach");
    await waitFor(() => expect(desk.pane?.steps).toHaveLength(1));
    const late = { value: PASSWORD };
    expect(await desk.attach("claude_code", FOLDER, late)).toEqual({ outcome: "busy" });
    expect(late.value).toBe("");
    await click("close");
  });

  it("셸이 받지 않은 연결과, 프로젝트로 좁히지 않은 연결은 바로 끊는다", async () => {
    server.narrows = false;
    await open();
    expect(await press("attach", PASSWORD)).toBe("failed");
    expect(ends()).toEqual([number(1)]);
    expect(world.shell.heard.map(([command]) => command)).not.toContain("repo_attach_hold");
    server.narrows = true;
    const { invoke } = world.shell;
    Object.assign(world.shell, { invoke: async (command: string, args?: Record<string, unknown>) => (command === "repo_attach_hold" ? false : invoke(command, args)) });
    expect(await press("attach", PASSWORD)).toBe("failed");
    expect(ends()).toEqual([number(1), number(2)]);
    expect(world.shell.ran).toEqual([]);
  });
});

describe("D3-q 7 — 차례와 조건", () => {
  it("도구에만 못 넣었으면 「다시」는 도구에만 넣는다. 앱을 껐다 켠 뒤에도 비밀번호를 묻지 않는다", async () => {
    world.shell.exits = { add: 1 };
    const view = await open();
    expect(await press("attach", PASSWORD)).toBe("tool_failed");
    expect(desk.list?.rows).toHaveLength(1);
    expect(await press("again")).toBe("tool_failed");
    expect(world.shell.ran).toEqual(["attach", "add", "add"]);
    view.unmount();
    world.shell.forget();
    world.shell.exits = {};
    await open();
    expect(await press("again")).toBe("attached");
    expect(world.shell.ran).toEqual(["attach", "add", "add", "add"]);
    expect(posts()).toBe(1);
  });

  it("앱을 옮겨 낡은 항목은 「다시」 한 번이 지우고 다시 넣는다", async () => {
    world.shell.rows = [row(1)];
    server.live.add(number(1));
    world.shell.claude = "/Volumes/oort/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort";
    await open();
    expect(desk.list?.claude).toBe("elsewhere");
    expect(world.shell.ran).toEqual([]);
    expect(await press("again")).toBe("attached");
    expect(world.shell.ran).toEqual(["remove", "add"]);
    expect(desk.list?.claude).toBe("here");
  });

  it.each([
    ["서버에서 끝난 연결", () => [row(1)]],
    ["끝났다고 적힌 줄", () => (server.live.add(number(1)), [row(1, { state: "ended" })])],
    ["다른 사람의 끝난 줄", () => [row(1, { memberId: SOMEONE, state: "ended" })]],
    ["다른 도구의 줄", () => (server.live.add(number(1)), [row(1, { tool: "codex" })])],
    ["없는 줄", () => []],
  ])("%s의 「다시」는 비밀번호를 묻는다", async (_what, rows) => {
    world.shell.rows = rows();
    await open();
    expect(await press("again")).toBe("needs_password");
    expect(world.shell.ran).toEqual([]);
    expect(posts()).toBe(0);
  });

  it("서버에 물을 수 없으면 붙은 줄을 끝난 것으로 보지 않는다", async () => {
    world.shell.rows = [row(1)];
    server.down = true;
    await open();
    expect(await press("again")).toBe("attached");
    expect(world.shell.ran).toEqual(["add"]);
  });

  it("다른 폴더로 다시 붙인 뒤 옛 줄이 서 있으면 뗀다. 새로 못 붙였으면 옛 줄을 두고, 떼지 않는다", async () => {
    const old = row(9, { folder: "/Users/x/gone", state: "missing" });
    world.shell.rows = [old];
    world.shell.claude = FakeRepoAttachShell.OORT;
    world.shell.exits = { attach: 1 };
    await open(<Desk instead={number(9)} />);
    expect(await press("attach", PASSWORD)).toBe("not_attached");
    expect(world.shell.ran).toEqual(["attach"]);
    world.shell.exits = {};
    expect(await press("attach", PASSWORD)).toBe("attached");
    expect(world.shell.ran).toEqual(["attach", "attach", "detach"]);
    expect(desk.list?.rows.map((one) => one.folder)).toEqual([FOLDER]);
  });

  it("Codex에는 넣는 명령이 없고, 넣을 글은 한 번 복사하면 껐다 켠 뒤에도 다시 보이지 않는다", async () => {
    const view = await open(<Desk tool="codex" />);
    expect(await press("attach", PASSWORD)).toBe("attached");
    expect(world.shell.ran).toEqual(["attach"]);
    expect(desk.list?.codex).toBe("none");
    await act(async () => desk.codexPlaced());
    await waitFor(() => expect(desk.list?.codex).toBe("here"));
    view.unmount();
    await open(<Desk tool="codex" />);
    expect(desk.list?.codex).toBe("here");
  });
});

describe("D3-q 8 — 막힐 것은 연결을 만들기 전에", () => {
  it.each(ATTACH_BLOCKS.filter((why) => why !== "other_project" && why !== "other_account"))("%s: 서버에 묻는 것 0, 명령 0", async (why) => {
    world.shell.blocked = why;
    await open();
    expect(await press("attach", PASSWORD)).toBe("blocked");
    expect(server.asked).toEqual([]);
    expect(world.shell.ran).toEqual([]);
  });

  it("다른 프로젝트에 붙은 폴더는 막히고, 같은 프로젝트의 둘째 도구는 된다", async () => {
    world.shell.rows = [row(8, { tool: "codex", projectId: P2 })];
    await open();
    expect(await press("attach", PASSWORD)).toBe("blocked");
    expect(server.asked).toEqual([]);
    world.shell.rows = [row(8, { tool: "codex" })];
    expect(await press("attach", PASSWORD)).toBe("attached");
    expect(world.shell.rows.map((one) => one.tool)).toEqual(["codex", "claude_code"]);
  });

  it.each([
    ["서버", { server: "https://b.example" }, "other_project"],
    ["프로젝트", { projectId: P2 }, "other_project"],
    ["워크스페이스", { workspaceId: "0190ffff-0000-7000-8000-000000000002" }, "other_account"],
    ["멤버", { memberId: SOMEONE }, "other_account"],
  ])("붙어 있는 줄의 %s만 달라도 창 · 「붙이기」 · 「다시」가 모두 막힌다. 끝난 줄이면 된다", async (_what, over, reason) => {
    await open();
    for (const tool of ["claude_code", "codex"]) {
      world.shell.rows = [row(8, { tool, ...over })];
      expect(await desk.look("claude_code", FOLDER)).toEqual({ outcome: "blocked", reason });
      for (const button of ["attach", "again"]) {
        expect(await press(button, PASSWORD)).toBe("blocked");
        expect(last).toMatchObject({ reason });
      }
    }
    expect(server.asked).toEqual([]);
    expect(world.shell.ran).toEqual([]);
    world.shell.rows = [row(8, { ...over, state: "ended" })];
    expect(await press("attach", PASSWORD)).toBe("attached");
  });

  it("값을 든 채 기다리는 사이에 다른 계정이 붙였으면 「다시」는 명령 없이 까닭을 말한다", async () => {
    world.shell.exits = { attach: 7 };
    await open();
    expect(await press("attach", PASSWORD)).toBe("not_attached");
    world.shell.rows = [row(8, { memberId: SOMEONE })];
    expect(await press("again")).toBe("blocked");
    expect(last).toMatchObject({ reason: "other_account" });
    expect(world.shell.ran).toEqual(["attach"]);
  });

  it("비밀번호가 틀리면 칸이 서지 않고 셸에 맡기는 것도 0이다", async () => {
    await open();
    expect(await press("attach", "틀린 것")).toBe("refused");
    expect(last).toMatchObject({ failure: { kind: "password_incorrect" } });
    expect(desk.pane).toBeNull();
    expect(world.shell.ran).toEqual([]);
    expect(world.shell.heard.map(([command]) => command)).toEqual(["repo_attach_list", "repo_attach_prepare"]);
    expect(await press("attach", PASSWORD)).toBe("attached");
  });
});

describe("D3-q 9 — 폴더 이름은 이 맥에만", () => {
  it("그 사이에 계정이 바뀌었으면 앞사람의 답을 보이지 않는다", async () => {
    world.shell.slow = true;
    await open();
    type();
    await click("attach");
    await waitFor(() => expect(desk.pane?.steps).toHaveLength(1));
    world.signedIn = `${WS}:${SOMEONE}`;
    await click("close");
    await waitFor(() => expect(said).toEqual(["not_attached"]));
    expect(last.list?.waiting).toHaveLength(1);
    expect(desk.list?.waiting).toEqual([]);
  });

  it("보는 화면이 없어진 뒤에 온 답은 들고 있지 않는다", async () => {
    world.shell.slow = true;
    const view = await open();
    type();
    await click("attach");
    await waitFor(() => expect(desk.pane?.steps).toHaveLength(1));
    view.unmount();
    await waitFor(() => expect(said).toEqual(["not_attached"]));
    show();
    expect(desk.list).toBeUndefined();
    await waitFor(() => expect(desk.list?.waiting).toHaveLength(1));
  });

  it("서버로 간 주소와 본문에 폴더가 없고, 연결의 이름은 정해진 말이다", async () => {
    await open();
    await press("attach", PASSWORD);
    await press("detach");
    expect(server.bodies.join()).not.toMatch(/비밀-저장소|projects|Users/);
    const sent = JSON.parse(server.bodies.find((one) => one.includes("currentPassword"))!) as Record<string, unknown>;
    expect(sent).toEqual({
      name: "Claude Code · Mac", tool: "claude_code", projectId: P1, currentPassword: PASSWORD,
      scopes: ["dev:identity", "dev:work:read", "dev:work:write", "dev:work:report"],
    });
  });
});

describe("D3-q 12 — 남은 연결", () => {
  const signIn = async () => {
    const view = show(<RepoAttachLeftovers />);
    // 늦게 받는 조각이라 한 박자 기다린다.
    await act(async () => { await import("./repoAttach"); });
    await settle();
    return view;
  };

  it("C1 전에 앱이 꺼졌으면 다음에 같은 사람이 로그인했을 때 그 번호를 한 번 끊는다", async () => {
    world.shell.toEnd = [left(1)];
    const view = await signIn();
    expect(ends()).toEqual([number(1)]);
    expect(world.shell.toEnd).toEqual([]);
    view.unmount();
    await signIn();
    expect(ends()).toHaveLength(1);
    expect(world.shell.ran).toEqual([]);
  });

  it("다른 사람의 것은 그 사람이 돌아올 때까지 둔다. 적힌 것이 없으면 읽기도 0이다", async () => {
    await signIn();
    expect(world.shell.reads).toBe(0);
    cleanup();
    world.shell.toEnd = [left(1, SOMEONE)];
    await signIn();
    expect(ends()).toEqual([]);
    expect(world.shell.toEnd).toHaveLength(1);
  });

  it("그 사이에 계정이 바뀌었으면 남의 이름으로 끊지 않는다", async () => {
    world.shell.toEnd = [left(1)];
    world.signedIn = `${WS}:${SOMEONE}`;
    await signIn();
    expect(ends()).toEqual([]);
  });

  it("「다시」를 기다리는 동안, 줄로 서 있는 것, 목록을 못 읽을 때는 0이다. 화면을 다시 읽으면 끊는다", async () => {
    world.shell.exits = { attach: 7 };
    await open();
    expect(await press("attach", PASSWORD)).toBe("not_attached");
    await signIn();
    expect(world.shell.toEnd).toHaveLength(1);
    expect(ends()).toEqual([]);
    cleanup();
    world.shell.forget();
    expect(world.shell.values).toEqual([]);
    world.shell.readable = false;
    await signIn();
    expect(ends()).toEqual([]);
    cleanup();
    world.shell.readable = true;
    world.shell.rows = [row(1)];
    await signIn();
    expect(ends()).toEqual([]);
    cleanup();
    world.shell.rows = [];
    await signIn();
    expect(ends()).toEqual([number(1)]);
  });

  it("붙은 것을 확인한 번호는 끊지 않고, 다시 붙인 뒤의 옛 번호는 한 번 끊는다", async () => {
    await open();
    await press("attach", PASSWORD);
    expect(ends()).toEqual([]);
    await press("attach", PASSWORD);
    await waitFor(() => expect(ends()).toEqual([number(1)]));
    expect(world.shell.toEnd).toEqual([]);
    expect(desk.list?.rows.map((one) => one.connectionId)).toEqual([number(2)]);
  });

  it("떼면서 `oort`가 서버에 못 닿았으면 사람 세션으로 끊는다", async () => {
    world.shell.exits = { detach: 7 };
    await open();
    await press("attach", PASSWORD);
    expect(await press("detach")).toBe("detached");
    await waitFor(() => expect(ends()).toEqual([number(1)]));
    expect(world.shell.toEnd).toEqual([]);
  });

  it("서버에 못 닿으면 적어 둔 채 다시 이어질 때 끊는다. 서버에 이미 없는 것은 끝난 것이다", async () => {
    world.shell.toEnd = [left(1)];
    server.down = true;
    const view = await signIn();
    expect(world.shell.toEnd).toHaveLength(1);
    server.down = false;
    server.gone = true;
    const again = () => <QueryClientProvider client={client}><RepoAttachLeftovers /></QueryClientProvider>;
    world.offline = true;
    view.rerender(again());
    await settle();
    expect(ends()).toHaveLength(1);
    world.offline = false;
    view.rerender(again());
    await waitFor(() => expect(ends()).toHaveLength(2));
    await waitFor(() => expect(world.shell.toEnd).toEqual([]));
  });
});

describe("맥 앱이 아닌 곳", () => {
  it.each(["Win32", "Linux x86_64"])("%s: 셸도 서버도 부르지 않는다", async (platform) => {
    vi.stubGlobal("navigator", { platform, userAgent: "" });
    show(<><Desk /><RepoAttachLeftovers /></>);
    await settle();
    expect(desk.list).toBeUndefined();
    expect(await press("attach", PASSWORD)).toBe("failed");
    expect(world.shell.heard).toEqual([]);
    expect(server.asked).toEqual([]);
  });
});
