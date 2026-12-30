// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StepsByNumber } from "@momo/core/features/projects/steps";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { ApiError } from "@momo/core/lib/api";
import { dockGuestSnapshot, useDockGuest } from "@/features/workbench/local/dockGuest";
import { START_STORAGE_KEY } from "@/features/workbench/local/startLocation";
import { FakeRepoAttachShell } from "@/testing/repoAttachShell";

// 프로젝트의 「내 컴퓨터」를 진짜 단추로 (#8080, ADR-0190 D3-m · D3-q의 2 · 4 · 5 · 7 · 8 · 9). 셸은 IPC 자리의 대역, 서버는 HTTP 자리의 대역이다.

const WS = "0190ffff-0000-7000-8000-000000000001";
const ME = "0190aaaa-0000-7000-8000-000000000001";
const P1 = "0190cccc-0000-7000-8000-000000000001";
const P2 = "0190cccc-0000-7000-8000-000000000002";
const SOMEONE = "0190aaaa-0000-7000-8000-000000000002";
const APP = "/Users/x/projects/앱";
const API = "/Users/x/projects/서버";
const SECRET = "TESTvalueTESTvalueTESTvalueTESTvalue1234567";
const PASSWORD = "시험-비밀번호-1";
const number = (n: number) => `0190dddd-0000-7000-8000-00000000000${n}`;
const WORK = ["dev:identity", "dev:work:read", "dev:work:write", "dev:work:report"];

const world = vi.hoisted(() => ({ shell: null as unknown as FakeRepoAttachShell, picked: null as string | null | Error, tauri: true, silent: false, defaults: {} as object }));
const server = {
  asked: [] as string[],
  live: new Map<string, { tool: string; lastUsedAtMs?: number }>(),
  calls: {} as Record<string, { name: string; result: string }[]>,
  scopes: WORK as string[] | undefined,
  made: 0,
  refuse: null as string | null,
  checking: null as Promise<void> | null,
  fails: null as number | null,
};
const answer = async (path: string, init?: { method?: string; body?: string }): Promise<unknown> => {
  const method = init?.method ?? "GET";
  const at = path.replace(`/v1/workspaces/${WS}/dev-access`, "");
  server.asked.push(`${method} ${at}`);
  if (method === "GET" && server.fails !== null) throw new ApiError(server.fails, "no");
  if (method === "GET" && at === "") return { policy: "members", canCreate: true, canManageAll: false, ...(server.scopes ? { allowedScopes: server.scopes } : {}) };
  const card = (id: string, one: object) => ({ id, kind: "card", name: "x", tool: "claude_code", scopes: WORK, memberId: ME, channelRestricted: false, createdAtMs: 1, expiresAtMs: 2, projectId: P1, ...one });
  if (method === "GET" && at === "/credentials") return { credentials: [...server.live].map(([id, one]) => card(id, one)) };
  if (method === "POST") {
    if (server.checking) await server.checking;
    const body = JSON.parse(init!.body!) as { currentPassword: string; projectId: string; tool: string };
    if (server.refuse) throw new ApiError(409, "no", server.refuse);
    if (body.currentPassword !== PASSWORD) throw new ApiError(403, "no", "current_password_incorrect");
    const id = number((server.made += 1));
    server.live.set(id, { tool: body.tool, lastUsedAtMs: 100 });
    return { ...card(id, { tool: body.tool, projectId: body.projectId }), token: `momo_dev_v1.${WS}.${SECRET}` };
  }
  const calls = /^\/credentials\/([^/]+)\/calls$/.exec(at)?.[1];
  if (calls) return { calls: server.calls[calls] ?? [] };
  const ended = /^\/credentials\/(.+)$/.exec(at)?.[1];
  if (method === "DELETE" && ended) return { id: ended, kind: "card", revokedNow: server.live.delete(ended) };
  throw new Error(`${method} ${path}`);
};
vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<object>()),
  authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
    const body = await answer(path, init);
    return { json: () => body, jsonOrNull: () => body };
  },
}));
vi.mock("@momo/core/lib/sessionStamp", async (orig) => ({ ...(await orig<object>()), sessionStamp: () => ({ member: `${WS}:${ME}` }), isCurrentSession: () => true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args?: Record<string, unknown>) => {
    if (world.silent) throw new Error("silent");
    if (command !== "workbench_folder_pick") return world.shell.invoke(command, args);
    if (world.picked instanceof Error) throw world.picked;
    return world.picked === null ? null : { path: world.picked, name: world.picked.split("/").at(-1), repo: "ready" };
  },
  Channel: class { onmessage = () => {}; },
}));
vi.mock("@/lib/env", async (orig) => ({ ...(await orig<object>()), get IS_TAURI() { return world.tauri; } }));
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: WS, session: { member: { id: ME } } }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/settings/aiDefaultsStore", async (orig) => ({ ...(await orig<object>()), useAiDefaults: () => world.defaults }));
const { MyComputer } = await import("./MyComputer");

const row = (n: number, over: object = {}) => {
  const one = world.shell.row({ folder: APP, connectionId: number(n), workspaceId: WS, memberId: ME, projectId: P1, ...over });
  world.shell.rows.push(one);
  if (one.state === "on") server.live.set(one.connectionId, { tool: one.tool, lastUsedAtMs: 100 });
  server.made = Math.max(server.made, n);
  return one;
};
const held = (n: number, by: string): [WorkItem, [number, unknown]] => [
  { number: n, title: `업무 ${n}`, status: "inProgress", proposal: false, flow: { held: true } } as unknown as WorkItem,
  [n, { steps: [{ outcome: "open", holderMemberId: ME, holderConnectionId: by }] }],
];
/** 터미널 판의 자리. 진짜 판은 `LocalTerminalDock.guest.test.tsx`가 잰다. */
function Dock() {
  const guest = useDockGuest();
  return guest === null ? null : <aside data-testid="dock"><h3>{guest.title}</h3><button onClick={guest.onClose}>dock close</button>{guest.body}</aside>;
}
const stands = vi.fn();
let client: QueryClient;
const open = async (over: { archived?: boolean; isGuest?: boolean; held?: ReturnType<typeof held>[] } = {}) => {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MyComputer project={{ id: P1, archived: over.archived ?? false }} isGuest={over.isGuest ?? false} work={(over.held ?? []).map(([item]) => item)} steps={new Map((over.held ?? []).map(([, steps]) => steps)) as unknown as StepsByNumber} onStands={stands} />
        <Dock />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await waitFor(() => expect(stands).toHaveBeenCalled());
  await settle();
  return view;
};
/** 요청 캐시는 알림을 다음 차례(타이머)에 보낸다. */
const settle = () => act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((done) => setTimeout(done, 0)); });
const says = () => [...document.querySelectorAll<HTMLElement>("[data-attach-row]")].map((li) => [li.querySelector(".attach-name")!.textContent, li.dataset.say]);
const press = async (el: HTMLElement) => { await act(async () => void fireEvent.click(el)); await settle(); };
const menu = async (el: HTMLElement) => { await act(async () => void fireEvent.keyDown(el, { key: "Enter" })); };
const pickFolder = async (name: string | RegExp) => { await menu(screen.getByTestId("attach-add")); await press(await screen.findByRole("menuitem", { name })); };
const type = (value = PASSWORD) => act(async () => void fireEvent.input(screen.getByTestId("attach-password"), { target: { value } }));
const submit = () => press(screen.getByTestId("attach-submit"));
const attach = async (name = "앱", tool?: string) => {
  await pickFolder(name);
  if (tool) await press(screen.getByRole("radio", { name: new RegExp(tool) }));
  await type();
  await submit();
};
const detach = async (name: RegExp) => {
  await menu(screen.getByRole("button", { name }));
  await press(await screen.findByRole("menuitem", { name: "떼기" }));
  // 확정은 선 뒤 0.5초 동안 눌림을 받지 않는다.
  await act(async () => void (await new Promise((done) => setTimeout(done, 520))));
  await press(screen.getByTestId("attach-detach-confirm"));
};

vi.mock("@/i18n/useFormatMessage", async () => {
  const { createLocaleService, resolveLocaleContext } = await import("@momo/core/i18n");
  const { catalog } = await import("@momo/core/i18n/generated/ko-KR");
  const service = createLocaleService({ ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }), catalog });
  return { useFormatMessage: () => service.formatMessage };
});

beforeEach(() => {
  vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "", clipboard: { writeText: vi.fn(async () => undefined) } });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  window.localStorage.clear();
  const facts = (path: string) => ({ path, name: path.split("/").at(-1), repo: "ready" });
  window.localStorage.setItem(START_STORAGE_KEY, JSON.stringify({ choice: { kind: "home" }, recent: [APP, API].map(facts) }));
  world.shell = new FakeRepoAttachShell();
  Object.assign(world, { picked: null, tauri: true, silent: false, defaults: {} });
  Object.assign(server, { asked: [], live: new Map(), calls: {}, scopes: WORK, made: 0, refuse: null, checking: null, fails: null });
  client = new QueryClient();
  stands.mockClear();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("서는 자리", () => {
  it("맥 앱이고, 앱에 `oort`가 있고, 서버가 프로젝트의 연결을 알 때만 선다", async () => {
    await open();
    expect(screen.getByTestId("my-computer")).not.toBeNull();
    expect(stands).toHaveBeenLastCalledWith(true);
  });

  const absent: [string, () => void, object?][] = [
    ["웹", () => { world.tauri = false; }],
    ["앱에 oort가 없음", () => { const list = world.shell.invoke; Object.assign(world.shell, { invoke: async (c: string, a?: Record<string, unknown>) => ({ ...(await list(c, a) as object), blocked: "no_tool", oort: null }) }); }],
    ["옛 서버", () => { server.scopes = undefined; }],
    ["관리자가 업무를 막음", () => { server.scopes = ["dev:identity", "dev:channels:read"]; }],
    ["셸이 답하지 않음", () => { world.silent = true; }],
    ["손님", () => {}, { isGuest: true }],
    ["보관한 프로젝트", () => {}, { archived: true }],
  ];
  it.each(absent)("%s: 서지 않는다", async (name, make, over) => {
    make();
    if (name === "웹") {
      // 맥 앱이 아니면 목록을 읽지 않는다. 그래서 답도 하지 않는다: `ProjectTeam`이 이 화면을 받지도 않는다.
      render(<QueryClientProvider client={client}><MemoryRouter><MyComputer project={{ id: P1, archived: false }} isGuest={false} work={[]} steps={new Map()} onStands={stands} /></MemoryRouter></QueryClientProvider>);
      await settle();
    } else {
      await open(over);
      expect(stands).toHaveBeenLastCalledWith(false);
    }
    expect(screen.queryByTestId("my-computer")).toBeNull();
    expect(world.shell.ran).toEqual([]);
  });

  it("선 뒤에 서버가 거절하면 받아 둔 답으로 서 있지 않고, 잠깐의 실패에는 그대로다", async () => {
    await open();
    const again = async (status: number) => {
      server.fails = status;
      await act(async () => void (await client.invalidateQueries()));
      await settle();
      return screen.queryByTestId("my-computer") !== null;
    };
    expect([await again(503), await again(403)]).toEqual([true, false]);
    expect(stands).toHaveBeenLastCalledWith(false);
  });

  it("붙은 것이 있으면 보관한 뒤에도 남아 떼기만 된다", async () => {
    row(1, { state: "ended" });
    await open({ archived: true });
    expect(says()).toEqual([["앱Claude Code", "failed"]]);
    expect(screen.queryByTestId("attach-add")).toBeNull();
    expect(screen.queryByRole("button", { name: /다시 붙이기/ })).toBeNull();
    expect(screen.getByRole("button", { name: /더 보기/ })).not.toBeNull();
  });

  it("목록을 못 읽었으면 비었다고 하지 않고, 사람이 칠 명령을 말한다", async () => {
    world.shell.readable = false;
    await open();
    expect(screen.getByTestId("my-computer").textContent).toContain(`${FakeRepoAttachShell.OORT} attached --start-over`);
    expect(screen.queryByTestId("attach-add")).toBeNull();
    expect(world.shell.ran).toEqual([]);
  });
});

describe("붙이기 (D3-q 2 · 4 · 8)", () => {
  it("그리기 · 메뉴 · 창 · 취소는 명령 0이고, 「붙이기」를 누르면 한 번씩이다", async () => {
    await open();
    expect([world.shell.ran, world.shell.reads]).toEqual([[], 1]);
    await pickFolder("앱");
    expect(screen.getByRole("heading", { name: "앱 붙이기" })).not.toBeNull();
    await type();
    await press(screen.getByRole("button", { name: "취소" }));
    expect([world.shell.ran, server.made]).toEqual([[], 0]);
    await attach();
    expect(world.shell.ran).toEqual(["attach", "add"]);
    expect(says()).toEqual([["앱Claude Code", "nextOpen"]]);
    expect(screen.queryByTestId("attach-dialog")).toBeNull();
  });

  it("비밀번호가 틀리면 창이 닫히지 않고, 명령도 칸도 없다", async () => {
    await open();
    await pickFolder("앱");
    await type("틀린 것");
    await submit();
    expect(within(screen.getByTestId("attach-dialog")).getByRole("alert").textContent).toBe("현재 비밀번호가 맞지 않아요. 다시 입력해 주세요.");
    expect([world.shell.ran, screen.queryByTestId("dock"), says()]).toEqual([[], null, []]);
    expect(screen.getByTestId<HTMLInputElement>("attach-password").value).toBe("");
    expect(screen.getByTestId("attach-submit").hasAttribute("disabled")).toBe(true);
    await type();
    await submit();
    expect(says()).toEqual([["앱Claude Code", "nextOpen"]]);
  });

  it("칸에는 정해진 글만 서고, 값과 비밀번호는 화면과 저장소 어디에도 없다", async () => {
    await open();
    await attach();
    expect(screen.getByTestId("attach-pane").querySelector(".spinner-busy")).toBeNull();
    expect(screen.getByTestId("attach-pane").textContent).toBe(
      "~/projects/앱oort login --server https://oort.example --with-token --here로그인했어요. 이 프로젝트의 업무만 써요."
      + "claude mcp add --scope user oort -- oort mcp --tool claude_codeClaude Code에 넣었어요.붙였어요. 새로 여는 Claude Code부터 이어져요."
    );
    const kept = JSON.stringify([document.documentElement.outerHTML, { ...window.localStorage }, client.getQueryCache().getAll().map((q) => q.state)]);
    for (const secret of [SECRET, PASSWORD]) expect(kept).not.toContain(secret);
    // 폴더 이름은 서버로 가지 않고, 연결마다의 기억에도 없다.
    expect(JSON.stringify([server.asked, window.localStorage.getItem("oort.work.attached")])).not.toContain("앱");
  });

  it("도는 동안 줄이 「붙이는 중」이고, 칸에 친 글자는 어디에도 가지 않는다. 칸을 닫으면 끝나고 「다시」는 비밀번호를 묻지 않는다", async () => {
    world.shell.slow = true;
    await open();
    await attach();
    expect(says()).toEqual([["앱Claude Code", "running"]]);
    expect(dockGuestSnapshot()?.busy).toBe(true);
    const before = world.shell.heard.length;
    const pane = screen.getByTestId("attach-pane");
    // 도는 표시는 도는 줄 하나에만 서고, 말은 글이 한다.
    const marks = pane.querySelectorAll(".spinner-busy");
    expect([marks.length, marks[0]?.getAttribute("aria-hidden"), marks[0]?.closest("p")?.textContent]).toEqual([1, "true", "로그인 중"]);
    for (const key of ["a", "Enter", "c"]) fireEvent.keyDown(pane, { key });
    fireEvent.input(pane, { data: "rm" });
    fireEvent.paste(pane, { clipboardData: { getData: () => "rm" } });
    await settle();
    expect(world.shell.heard.length).toBe(before);
    await press(screen.getByText("dock close"));
    expect([says(), screen.queryByTestId("dock"), world.shell.ran]).toEqual([[["앱Claude Code", "failed"]], null, ["attach"]]);
    world.shell.slow = false;
    await press(screen.getByRole("button", { name: "앱 다시 붙이기" }));
    expect([says(), world.shell.ran, server.made]).toEqual([[["앱Claude Code", "nextOpen"]], ["attach", "attach", "add"], 1]);
  });

  it("확인하는 사이에 취소하면 명령이 돌지 않고, 만든 연결은 끊긴다", async () => {
    let go = () => {};
    server.checking = new Promise((done) => { go = done; });
    await open();
    await attach();
    expect(screen.getByTestId("attach-submit").getAttribute("aria-busy")).toBe("true");
    await press(screen.getByRole("button", { name: "취소" }));
    expect(screen.queryByTestId("attach-dialog")).toBeNull();
    await act(async () => go());
    await settle();
    expect([world.shell.ran, says(), [...server.live]]).toEqual([[], [], []]);
  });

  it("막힌 까닭을 말하고 누를 수 없다. 연결을 만들지 않는다", async () => {
    world.shell.blocked = "no_claude";
    await open();
    await pickFolder("앱");
    expect(screen.getByRole("alert").textContent).toBe("이 맥에서 Claude Code를 찾지 못했어요.");
    await type();
    expect(screen.getByTestId("attach-submit").hasAttribute("disabled")).toBe(true);
    expect(server.made).toBe(0);
  });

  it("연결이 꽉 찼으면 연결 목록으로 보낸다", async () => {
    server.refuse = "dev_credential_limit";
    await open();
    await attach();
    expect(screen.getByRole("link", { name: "연결 목록 보기" }).getAttribute("href")).toBe(`/settings?section=devTools&project=${P1}`);
    expect(world.shell.ran).toEqual([]);
  });

  it("계정 프로필로 여는 도구면 그 말을 더한다", async () => {
    world.defaults = { localTerminal: { kind: "profile", harness: "claude", label: "일" } };
    await open();
    await pickFolder("앱");
    const dialog = screen.getByTestId("attach-dialog");
    expect(dialog.textContent).toContain("기본 계정으로 연 도구에서만 이어져요.");
    await press(screen.getByRole("radio", { name: /Codex/ }));
    expect(dialog.textContent).not.toContain("기본 계정으로");
  });

  it.each([
    ["repository", null],
    ["below", "이 폴더와 그 아래에서 연 도구만 써요."],
    ["plain", "바로 이 폴더에서 연 도구만 써요."],
    ["worktree", "이 워크트리에서만 써요. 저장소 전체에 쓰려면 본 폴더를 골라 주세요."],
  ])("어디서 통하는지 말한다. 저장소의 뿌리면 말하지 않는다: %s", async (reach, words) => {
    const real = world.shell.invoke.bind(world.shell);
    Object.assign(world.shell, { invoke: async (command: string, args?: Record<string, unknown>) => {
      const said = await real(command, args);
      return said !== null && typeof said === "object" && "reach" in said ? { ...said, reach } : said;
    } });
    await open();
    await pickFolder("앱");
    expect(document.querySelector(".attach-reach")?.textContent ?? null).toBe(words);
  });

  it("홈 밖을 고르면 그 자리에서 말한다", async () => {
    world.picked = new Error("refused: folder is outside the home directory");
    await open();
    await pickFolder(/폴더 고르기/);
    expect(screen.getByRole("alert").textContent).toBe("홈 안의 폴더만 붙일 수 있어요.");
    expect(screen.queryByTestId("attach-dialog")).toBeNull();
  });
});

describe("폴더 목록", () => {
  it("다른 프로젝트에 붙은 폴더는 까닭과 함께 잠기고, 이미 붙은 도구는 표시된다", async () => {
    row(1);
    row(2, { folder: API, projectId: P2 });
    await open();
    await menu(screen.getByTestId("attach-add"));
    const [app, api] = [await screen.findByRole("menuitem", { name: /^앱/ }), screen.getByRole("menuitem", { name: /^서버/ })];
    expect([app.hasAttribute("data-disabled"), within(app).getByRole("img").getAttribute("aria-label")]).toEqual([false, "Claude Code 붙음"]);
    expect([api.hasAttribute("data-disabled"), api.textContent]).toEqual([true, "서버다른 프로젝트에 붙어 있어요"]);
    await press(app);
    expect(screen.getAllByRole<HTMLInputElement>("radio").map((one) => [one.value, one.disabled, one.checked])).toEqual([["claude_code", true, false], ["codex", false, true]]);
  });

  it("다른 계정이 이 프로젝트에 붙여 둔 폴더도 까닭과 함께 잠긴다. 끝난 줄은 잠그지 않는다", async () => {
    row(1, { memberId: SOMEONE });
    row(2, { folder: API, memberId: SOMEONE, state: "ended" });
    await open();
    expect(says()).toEqual([]);
    await menu(screen.getByTestId("attach-add"));
    const [app, api] = [await screen.findByRole("menuitem", { name: /^앱/ }), screen.getByRole("menuitem", { name: /^서버/ })];
    expect([app.hasAttribute("data-disabled"), app.textContent]).toEqual([true, "앱다른 계정이 붙여 뒀어요"]);
    expect([api.hasAttribute("data-disabled"), api.textContent]).toEqual([false, "서버"]);
  });

  it("다른 계정의 폴더를 직접 골라도 비밀번호 앞에서 까닭을 말하고, 연결을 만들지 않는다", async () => {
    row(1, { tool: "codex", memberId: SOMEONE });
    server.made = 0;
    world.picked = APP;
    await open();
    await pickFolder(/폴더 고르기/);
    for (const tool of [/Claude Code/, /Codex/]) {
      await press(screen.getByRole("radio", { name: tool }));
      expect(screen.getByRole("alert").textContent).toBe("다른 계정이 붙여 둔 폴더예요. 그 계정으로 로그인해 떼 주세요.");
      await type();
      expect(screen.getByTestId("attach-submit").hasAttribute("disabled")).toBe(true);
    }
    expect([server.made, world.shell.ran]).toEqual([0, []]);
  });

  it("보이지 않는 글자만 다른 이웃은 목록에서도, 고른 뒤 창의 제목에서도 다르게 보인다", async () => {
    const twin = "/Users/x/projects/앱\u200b";
    const facts = (path: string) => ({ path, name: "앱", repo: "ready" });
    window.localStorage.setItem(START_STORAGE_KEY, JSON.stringify({ choice: { kind: "home" }, recent: [APP, twin].map(facts) }));
    await open();
    await menu(screen.getByTestId("attach-add"));
    const shown = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(shown.slice(0, 2)).toEqual(["앱", "앱\ufffd"]);
    await press(screen.getByRole("menuitem", { name: "앱\ufffd" }));
    expect(screen.getByRole("heading", { name: "앱\ufffd 붙이기" })).not.toBeNull();
  });

  it("이름이 같은 두 폴더는 서로 다르게 보인다", async () => {
    row(1);
    row(2, { folder: "/Users/x/옛것/앱" });
    await open();
    expect(says().map(([name]) => name)).toEqual(["projects/앱Claude Code", "옛것/앱Claude Code"]);
    // 앞이 같은 긴 이름은 좁은 줄에서 같은 글로 줄어든다. 올리면 전체 이름이다.
    expect([...document.querySelectorAll<HTMLElement>(".attach-name > span")].map((one) => one.title)).toEqual(["projects/앱", "옛것/앱"]);
  });
});

describe("안 될 때와 다시 (D3-q 7)", () => {
  it("도구에 넣지 못했으면 지우는 명령을 글로 말하고, 「다시」는 그것만 한 번 더 한다", async () => {
    world.shell.exits.add = 1;
    await open();
    await attach();
    expect(says()).toEqual([["앱Claude Code", "failed"]]);
    expect(screen.getByTestId("attach-pane").textContent).toContain("claude mcp remove --scope user oort");
    world.shell.exits = {};
    await press(screen.getByRole("button", { name: "앱 다시 붙이기" }));
    expect([says(), world.shell.ran, server.made]).toEqual([[["앱Claude Code", "nextOpen"]], ["attach", "add", "add"], 1]);
  });

  it.each(["ended", "changed"] as const)("%s: 「다시」는 비밀번호부터이고 도구를 바꾸지 못한다", async (state) => {
    row(1, { state });
    await open();
    await press(screen.getByRole("button", { name: "앱 다시 붙이기" }));
    expect(world.shell.ran).toEqual([]);
    expect(screen.getAllByRole<HTMLInputElement>("radio").map((one) => one.value)).toEqual(["claude_code"]);
    await type();
    await submit();
    expect(says()).toEqual([["앱Claude Code", "nextOpen"]]);
  });

  it("서버에서 지운 연결의 줄은 「안 붙었어요」다", async () => {
    row(1);
    server.live.clear();
    world.shell.claude = FakeRepoAttachShell.OORT;
    await open();
    expect(says()).toEqual([["앱Claude Code", "failed"]]);
  });

  it("붙이기보다 먼저 읽은 서버의 목록으로는 지워졌다고 하지 않는다", async () => {
    row(1, { attachedAtMs: Date.now() + 60_000 });
    server.live.clear();
    world.shell.claude = FakeRepoAttachShell.OORT;
    await open();
    expect(says()).toEqual([["앱Claude Code", "nextOpen"]]);
  });

  it("폴더가 없어졌으면 폴더부터 고르고, 붙은 뒤 옛 줄을 뗀다", async () => {
    row(1, { state: "missing" });
    world.picked = API;
    await open();
    await press(screen.getByRole("button", { name: "앱 다시 붙이기" }));
    expect(screen.getByRole("heading", { name: "서버 붙이기" })).not.toBeNull();
    await type();
    await submit();
    expect(says()).toEqual([["서버Claude Code", "nextOpen"]]);
    expect(world.shell.ran.filter((one) => one === "detach")).toHaveLength(1);
  });
});

describe("쓰였나 (D3-m)", () => {
  beforeEach(() => { world.shell.claude = FakeRepoAttachShell.OORT; });

  it("붙을 때 스스로 묻는 「나는 누구」는 쓴 것이 아니다", async () => {
    row(1);
    server.calls[number(1)] = [{ name: "GET /v1/workspaces/{ws}/dev-access/self", result: "success" }, { name: "oort_me_work_list", result: "scope_denied" }];
    await open();
    expect(says()).toEqual([["앱Claude Code", "nextOpen"]]);
  });

  it("한 번 본 것은 기억한다. 떼면 잊는다", async () => {
    row(1);
    server.calls[number(1)] = [{ name: "oort_me_work_list", result: "success" }];
    const view = await open();
    expect(says()).toEqual([["앱Claude Code", "idle"]]);
    view.unmount();
    server.calls = {};
    client = new QueryClient();
    await open();
    expect(says()).toEqual([["앱Claude Code", "idle"]]);
    await detach(/앱, Claude Code 더 보기/);
    expect(JSON.parse(window.localStorage.getItem("oort.work.attached")!)).toEqual({});
  });

  it("「마지막 사용」이 붙인 바로 뒤보다 늦으면 쓴 것이다", async () => {
    row(1);
    await open();
    expect(says()).toEqual([["앱Claude Code", "nextOpen"]]);
    server.live.get(number(1))!.lastUsedAtMs = 900;
    await act(async () => void (await client.invalidateQueries()));
    await settle();
    expect(says()).toEqual([["앱Claude Code", "idle"]]);
  });

  it("쥔 업무를 말하고, 여럿이면 첫 업무와 나머지의 수다", async () => {
    row(1);
    row(2, { folder: API });
    await open({ held: [held(3, number(1)), held(5, number(1)), held(8, number(2))] });
    expect([...document.querySelectorAll(".attach-said")].map((one) => one.textContent)).toEqual(["업무 3 외 1개", "업무 8"]);
  });

  it("다시 붙인 뒤 옛 연결이 쥔 업무가 남았으면 이어받을 번호를 말한다", async () => {
    row(1, { state: "ended" });
    await open({ held: [held(12, number(1))] });
    await press(screen.getByRole("button", { name: "앱 다시 붙이기" }));
    await type();
    await submit();
    expect(document.querySelector(".attach-said")?.textContent).toBe("12번 업무는 새 세션에서 이어받아 주세요");
  });
});

describe("Codex", () => {
  it("넣을 글을 복사하고 닫으면 다시 묻지 않는다. 복사하지 않고 닫으면 그대로다", async () => {
    await open();
    await attach("앱", "Codex");
    expect([says(), world.shell.ran]).toEqual([[["앱Codex CLI", "codexOnce"]], ["attach"]]);
    const lines = `[mcp_servers.oort]\ncommand = "${FakeRepoAttachShell.OORT}"\nargs = ["mcp", "--tool", "codex"]`;
    expect(screen.getByTestId("attach-pane").textContent).toContain(lines);
    await press(screen.getByRole("button", { name: "넣을 글 보기" }));
    await press(screen.getByRole("button", { name: "닫기" }));
    expect(says()).toEqual([["앱Codex CLI", "codexOnce"]]);
    await press(screen.getByRole("button", { name: "넣을 글 보기" }));
    await press(screen.getByTestId("codex-copy"));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(lines);
    await press(screen.getByRole("button", { name: "닫기" }));
    expect(says()).toEqual([["앱Codex CLI", "nextOpen"]]);
    // 두 번째 저장소에서는 글을 다시 보이지 않는다.
    await attach("서버", "Codex");
    expect(says()).toEqual([["앱Codex CLI", "nextOpen"], ["서버Codex CLI", "nextOpen"]]);
    expect(screen.getByTestId("attach-pane").textContent).not.toContain("mcp_servers");
  });
});

describe("떼기", () => {
  it("묻고, 누르면 그 줄만 사라진다", async () => {
    row(1);
    row(2, { tool: "codex" });
    row(3, { folder: API });
    Object.assign(world.shell, { claude: FakeRepoAttachShell.OORT, codex: FakeRepoAttachShell.OORT });
    await open();
    await menu(screen.getByRole("button", { name: /앱, Codex CLI 더 보기/ }));
    await press(await screen.findByRole("menuitem", { name: "떼기" }));
    expect(screen.getByRole("alertdialog").textContent).toContain("앱에서 Codex CLI를 뗄까요?");
    await press(screen.getByTestId("attach-detach-cancel"));
    expect(world.shell.ran).toEqual([]);
    await detach(/앱, Codex CLI 더 보기/);
    expect([says(), world.shell.ran]).toEqual([[["앱Claude Code", "nextOpen"], ["서버Claude Code", "nextOpen"]], ["detach"]]);
  });

  it("떼지 못했으면 줄도 창도 그대로다", async () => {
    row(1);
    world.shell.exits.detach = 1;
    await open();
    await detach(/앱, Claude Code 더 보기/);
    expect(screen.getByTestId("attach-detach-error").textContent).toBe("떼지 못했어요. 다시 해 주세요.");
    expect(says()).toHaveLength(1);
  });
});

it("화면을 떠나면 칸도 사라지고 돌던 것도 끝난다", async () => {
  world.shell.slow = true;
  const view = await open();
  await attach();
  view.unmount();
  await settle();
  expect(dockGuestSnapshot()).toBeNull();
  expect(world.shell.heard.filter(([command]) => command === "repo_attach_stop")).toHaveLength(1);
});
