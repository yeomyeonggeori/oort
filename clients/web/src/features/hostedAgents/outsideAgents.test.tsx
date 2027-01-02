// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRunProgressFromWire, type AgentRunProgress, type RosterMember } from "@momo/core/lib/api";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { AsleepLines } from "@/features/agents/AsleepLine";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { koreanLocale } from "@/testing/koLocale";
import { AgentEnteredPage } from "./AgentEnteredPage";
import { AgentPhotoFailed, AgentPhotoPickError, AgentPhotoSlot, useAgentPhoto } from "./agentPhoto";
import { AgentProductRow } from "./AgentProductChoice";
import { ConsentSignals } from "./ConsentSignals";
import { DoorbellSection } from "./DoorbellSection";
import { GrokWakeForm } from "./GrokWakeForm";
import { Dialog, DialogContent } from "@/design/ui/dialog";

// #8092: 새 자리마다 「서는가 · 무엇을 보내는가 · 답 뒤에 무엇이 남는가」를 가짜 서버로 본다.

vi.mock("@/features/sidebar/useMemberAvatar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sidebar/useMemberAvatar")>()),
  primeMemberAvatar: vi.fn(async () => undefined),
}));

const ko = await koreanLocale();
const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const BOT = "00000000-0000-7000-8000-0000000000a1";
const CONN = "00000000-0000-7000-8000-0000000000c1";
const RUN = "00000000-0000-7000-8000-0000000000f1";

const session = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" }, realtimeWebSocketUrl: "" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
} as unknown as SessionContextValue;
const me = { id: ME, workspaceId: WS, kind: "human", role: "owner", status: "active", displayName: "한지후", handle: "jihu", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 } as unknown as RosterMember;
const bot = (over: Partial<RosterMember> = {}) =>
  ({ id: BOT, workspaceId: WS, kind: "agent", status: "active", displayName: "한지후의 닷츠", handle: "jihu-dots", ownerHumanId: ME, executionPlace: "external_connection", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over }) as unknown as RosterMember;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let server: { workspace: Record<string, unknown>; roster: RosterMember[]; route: (method: string, path: string, body: unknown) => Response | Promise<Response> | null };
let calls: [string, string, unknown][];
const wrote = () => calls.filter(([method]) => method !== "GET").map(([method, path, body]) => [method, path.replace(`/v1/workspaces/${WS}`, ""), body]);

let root: Root | null = null;
let client: QueryClient;
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => void fireEvent.click(q(id)!));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  calls = [];
  server = { workspace: {}, roster: [me, bot()], route: () => null };
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://x.test").pathname;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push([method, path, body]);
    const routed = await server.route(method, path, body);
    if (routed) return routed;
    if (path === `/v1/workspaces/${WS}`) return json({ workspace: { id: WS, slug: "t", name: "팀", updatedAtMs: 1, roleLabels: {}, ...server.workspace } });
    if (path.endsWith("/members") || path.endsWith("/roster")) return json({ members: server.roster });
    return json({}, 404);
  }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  client.clear();
  vi.unstubAllGlobals();
});

function mount(tree: ReactElement) {
  client.setQueryData(rosterQueryKey(WS), server.roster);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const wrap = (child: ReactElement) => (
    <QueryClientProvider client={client}>
      <LocaleProvider locale={ko}>
        <SessionProvider value={session}>
          <MemoryRouter>{child}</MemoryRouter>
        </SessionProvider>
      </LocaleProvider>
    </QueryClientProvider>
  );
  act(() => root!.render(wrap(tree)));
  return (next: ReactElement) => act(() => root!.render(wrap(next)));
}

describe("무엇인지 고르기", () => {
  const Row = () => {
    const agent = memberFor(useDirectory(WS).directory, BOT);
    return agent && <AgentProductRow agent={agent} offline={false} />;
  };
  const KNOWN = { agentProductEditable: true, hostedAgentProducts: ["muse", "dots", "grokbot", "pickle", "hermes"] };

  it("비어 있으면 조용한 한 줄이고, 고르면 답을 기다리지 않고 명부의 얼굴이 바뀐다", async () => {
    server.workspace = KNOWN;
    let release: (response: Response) => void = () => {};
    server.route = (method, path) => (method === "PUT" && path.endsWith("/product") ? new Promise((done) => (release = done)) : null);
    mount(<Row />);
    await waitFor(() => expect(q("agent-product-row")?.textContent).toBe("어떤 에이전트예요?고르기"));
    expect(q("agent-product")).toBeNull();
    await press("agent-product-open");
    expect([...document.querySelectorAll("[data-testid^=agent-product-] , input")].filter((el) => el.tagName === "INPUT").map((el) => el.getAttribute("data-testid")))
      .toEqual(["dots", "grokbot", "hermes", "pickle", "muse", "other"].map((id) => `agent-product-${id}`));
    await press("agent-product-dots");
    const shown = () => client.getQueryData<RosterMember[]>(rosterQueryKey(WS))?.find((row) => row.id === BOT)?.product;
    await waitFor(() => expect(shown()).toBe("dots"));
    expect(wrote()).toEqual([["PUT", `/agents/${BOT}/product`, { product: "dots" }]]);
    server.roster = [me, bot({ product: "dots" })];
    await act(async () => release(json({ product: "dots" })));
    expect((q("agent-product-dots") as HTMLInputElement).checked).toBe(true);
  });

  it("거절되면 얼굴을 되돌리고 한 줄로 말한다", async () => {
    server.workspace = KNOWN;
    server.route = (method, path) => (method === "PUT" && path.endsWith("/product") ? json({ error: { message: "no", code: "agent_has_no_connection" } }, 409) : null);
    mount(<Row />);
    await waitFor(() => expect(q("agent-product-open")).not.toBeNull());
    await press("agent-product-open");
    await press("agent-product-grokbot");
    await waitFor(() => expect(q("agent-product-failed")).not.toBeNull());
    expect(client.getQueryData<RosterMember[]>(rosterQueryKey(WS))?.find((row) => row.id === BOT)?.product).toBeUndefined();
  });

  it.each([
    ["옛 서버", { hostedAgentProducts: ["dots"] }, {}, {}],
    ["여기서 도는 에이전트", KNOWN, { executionPlace: "oort_server" }, {}],
    ["남의 에이전트를 보는 보통 멤버", KNOWN, { ownerHumanId: "00000000-0000-7000-8000-000000000999" }, { role: "member" }],
  ])("%s에는 자리가 없다", async (_name, workspace, agent, viewer) => {
    server.workspace = workspace;
    server.roster = [{ ...me, ...viewer } as RosterMember, bot(agent as Partial<RosterMember>)];
    mount(<Row />);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(q("agent-product-row")).toBeNull();
  });
});

describe("들어온 뒤의 화면", () => {
  it("이름을 부르고 「인사하기」 하나가 1:1을 연다. 무엇인지 모르면 그 자리에서 고른다", async () => {
    server.workspace = { agentProductEditable: true, hostedAgentProducts: ["dots"] };
    server.route = (method, path) => (method === "POST" && path.endsWith("/dms") ? json({ channel: { id: RUN, workspaceId: WS, kind: "dm", name: "" }, created: true }) : null);
    const onClose = vi.fn();
    mount(<Dialog open><DialogContent><AgentEnteredPage agentMemberId={BOT} fallbackName="닷츠" onClose={onClose} /></DialogContent></Dialog>);
    await waitFor(() => expect(q("agent-product")).not.toBeNull());
    expect(q("agent-arrival")?.textContent).toContain("한지후의 닷츠가 들어왔어요");
    expect(q("agent-greet")?.textContent).toBe("인사하기");
    await press("agent-greet");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(wrote()).toMatchObject([["POST", "/dms", {}]]);
    expect(JSON.stringify(wrote()[0]?.[2])).toContain(BOT);
  });

  it("무엇인지 이미 알면 묻지 않는다", async () => {
    server.workspace = { agentProductEditable: true, hostedAgentProducts: ["dots"] };
    server.roster = [me, bot({ product: "dots" })];
    mount(<Dialog open><DialogContent><AgentEnteredPage agentMemberId={BOT} fallbackName="닷츠" onClose={() => undefined} /></DialogContent></Dialog>);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(q("agent-arrival")).not.toBeNull();
    expect(q("agent-product")).toBeNull();
  });
});

describe("데려올 때 고른 사진", () => {
  const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (char) => char.charCodeAt(0));
  const Slot = () => {
    const photo = useAgentPhoto(WS);
    return (
      <>
        {photo.offered && <AgentPhotoSlot photo={photo} name="닷츠" face={null} />}
        <AgentPhotoPickError photo={photo} />
        <AgentPhotoFailed photo={photo} />
        <button data-testid="made" onClick={() => photo.send(BOT)} />
      </>
    );
  };
  const choose = (file: File) => act(async () => void fireEvent.change(q("agent-photo-input")!, { target: { files: [file] } }));

  it("만들기 전에는 아무것도 올리지 않고, 만든 뒤에 못 올리면 「사진만 못 올렸어요 · 다시」이며 다시 누르면 같은 에이전트에 올린다", async () => {
    server.workspace = { agentAvatarEditable: true };
    server.route = (method, path) => (method === "POST" && path.includes("/avatar/") ? json({ error: { message: "x" } }, 503) : null);
    mount(<Slot />);
    await waitFor(() => expect(q("agent-photo")).not.toBeNull());
    await choose(new File([PNG], "face.png", { type: "image/png" }));
    await waitFor(() => expect(q("agent-photo-preview")?.getAttribute("src")).toMatch(/^data:image\/png/));
    expect(wrote()).toEqual([]);
    await press("made");
    await waitFor(() => expect(q("agent-photo-failed")?.textContent).toBe("사진만 못 올렸어요·다시"));
    const tries = wrote().length;
    expect(wrote().every(([, path]) => String(path).startsWith(`/agents/${BOT}/avatar/`))).toBe(true);
    await press("agent-photo-again");
    await waitFor(() => expect(wrote().length).toBeGreaterThan(tries));
  });

  it("사진이 아닌 파일은 그 자리에서 말하고 올리지 않는다. 옛 서버에는 자리가 없다", async () => {
    server.workspace = { agentAvatarEditable: true };
    mount(<Slot />);
    await waitFor(() => expect(q("agent-photo")).not.toBeNull());
    await choose(new File(["x"], "note.txt", { type: "text/plain" }));
    expect(q("agent-photo-error")).not.toBeNull();
    await press("made");
    expect(wrote()).toEqual([]);
    act(() => root?.unmount());
    client.clear();
    server.workspace = {};
    mount(<Slot />);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(q("agent-photo")).toBeNull();
  });
});

describe("그록봇의 웹훅", () => {
  const saved = (ring: unknown) => json({ connectionId: CONN, url: "https://hooks.test/grok", secretMasked: "••••wxyz", registeredAtMs: 2, ring });
  const type = (id: string, value: string) => act(() => void fireEvent.change(q(id)!, { target: { value } }));

  it("저장하면 울리는 중이라고 하다가 결과를 말하고, 키는 끝자리만 남는다", async () => {
    const secret = crypto.randomUUID();
    let release: (response: Response) => void = () => {};
    server.route = (method, path) => (method === "PUT" && path.endsWith("/doorbell") ? new Promise((done) => (release = done)) : null);
    mount(<GrokWakeForm connectionId={CONN} />);
    await press("grok-wake-save");
    expect(wrote()).toEqual([]);
    type("grok-wake-url", "https://hooks.test/grok");
    type("grok-wake-secret", secret);
    await press("grok-wake-save");
    await waitFor(() => expect(q("doorbell-ringing")?.textContent).toBe("한 번 울려 보는 중"));
    await act(async () => release(saved({ result: "delivered", status: "http_200" })));
    await waitFor(() => expect(q("doorbell-first-ring")?.textContent).toBe("받았어요. 이제 부르면 바로 깨어나요."));
    expect(q("grok-wake-key")?.textContent).toContain("••••wxyz");
    expect(document.body.innerHTML).not.toContain(secret);
    expect(JSON.stringify(client.getMutationCache().getAll().map((item) => item.state))).not.toContain(secret);
    expect(q("grok-wake-again")).toBeNull();
  });

  it("401이면 키를 다시 보라고 하고 다시 넣을 수 있다. 저장이 실패하면 친 것이 남는다", async () => {
    server.route = (method, path) => (method === "PUT" && path.endsWith("/doorbell") ? saved({ result: "failed", status: "http_401" }) : null);
    mount(<GrokWakeForm connectionId={CONN} />);
    const fill = () => {
      type("grok-wake-url", "https://hooks.test/grok");
      type("grok-wake-secret", crypto.randomUUID());
    };
    fill();
    await press("grok-wake-save");
    await waitFor(() => expect(q("doorbell-first-ring")?.textContent).toBe("키를 다시 확인해 주세요."));
    await press("grok-wake-again");
    expect((q("grok-wake-secret") as HTMLInputElement).value).toBe("");
    server.route = (method, path) => (method === "PUT" && path.endsWith("/doorbell") ? json({ error: { message: "x" } }, 503) : null);
    fill();
    await press("grok-wake-save");
    await waitFor(() => expect(q("grok-wake-failed")).not.toBeNull());
    expect((q("grok-wake-secret") as HTMLInputElement).value).not.toBe("");
  });

  it("설정의 초인종도 저장하면 결과를 말하고, 그 자리에는 시험 단추가 없다", async () => {
    server.workspace = { doorbellEnabled: true };
    server.route = (method, path) => (method === "PUT" && path.endsWith("/doorbell") ? saved({ result: "limited", nextAllowedAtMs: Date.now() + 60_000 }) : null);
    const connection = { id: CONN, agentMemberId: BOT, status: "active", authMode: "static_bearer", audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1 } as const;
    const tree = (over: object = {}) => (
      <DoorbellSection workspaceId={WS} connectionId={CONN} connection={{ ...connection, approvedChannelIds: [], approvedScopes: [], ...over }} loading={false} offline={false} writesLocked={false} doorbellAvailable={false} />
    );
    const again = mount(tree());
    await waitFor(() => expect(q("hosted-doorbell-url")).not.toBeNull());
    type("hosted-doorbell-url", "https://hooks.test/grok");
    type("hosted-doorbell-secret", crypto.randomUUID());
    await press("hosted-doorbell-register");
    await waitFor(() => expect(wrote()).toHaveLength(1));
    again(tree({ doorbellUrl: "https://hooks.test/grok", doorbellSecretMasked: "••••wxyz", doorbellRegisteredAtMs: 2 }));
    await waitFor(() => expect(q("doorbell-first-ring")?.getAttribute("data-result")).toBe("limited"));
    expect(q("hosted-doorbell-test")).toBeNull();
  });
});

describe("승인 화면의 신호 줄", () => {
  const data = (over: object) => ({ clientId: "c", redirectUri: "", resource: "", issuer: "", requestedScopes: [], expiresAtMs: 1, candidates: [], ...over }) as never;
  const held = (enabled: boolean, installEnabled = true) => {
    server.route = (method, path) => (path.endsWith("/agent-port-events") ? json({ enabled: method === "PUT" ? true : enabled, installEnabled }) : null);
  };
  const asked = () => calls.filter(([, path]) => path.endsWith("/agent-port-events")).length;

  it("관리자가 켜야 하면 그 한 줄뿐이고 묻지도 켜지도 않는다", async () => {
    held(false);
    mount(<ConsentSignals data={data({ turnsOnSignals: false, signalsNeedAdmin: true })} workspaceId={WS} role="member" disabled={false} />);
    expect(q("oauth-consent-signals-admin")?.textContent).toBe("신호는 관리자가 켜야 해요.");
    expect(document.querySelector("button")).toBeNull();
    expect(asked()).toBe(0);
  });

  it("관리자가 보고 있고 신호가 꺼져 있으면 그 자리에서 켠다", async () => {
    held(false);
    mount(<ConsentSignals data={data({ turnsOnSignals: false, signalsNeedAdmin: false })} workspaceId={WS} role="admin" disabled={false} />);
    await waitFor(() => expect(q("oauth-consent-signals-on")).not.toBeNull());
    await press("oauth-consent-signals-on");
    await waitFor(() => expect(q("oauth-consent-signals-on")).toBeNull());
    expect(q("oauth-consent-signals-off")?.textContent).not.toBe("");
    expect(wrote()).toEqual([["PUT", "/agent-port-events", { enabled: true }]]);
  });

  it.each([
    ["이미 켜져 있으면", { turnsOnSignals: false, signalsNeedAdmin: false }, "admin", true, true, 1],
    ["신호를 안 쓰는 서버면", { turnsOnSignals: false, signalsNeedAdmin: false }, "owner", false, false, 1],
    ["관리자가 아니면", { turnsOnSignals: false, signalsNeedAdmin: false }, "member", false, true, 0],
    ["칸이 없는 옛 서버면", {}, "admin", false, true, 0],
  ] as const)("%s 아무 말도 하지 않는다", async (_name, over, role, enabled, install, reads) => {
    held(enabled, install);
    mount(<ConsentSignals data={data(over)} workspaceId={WS} role={role} disabled={false} />);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(document.querySelector("[data-testid^=oauth-consent-signals]")).toBeNull();
    expect(asked()).toBe(reads);
  });
});

describe("지금은 자고 있어요", () => {
  const run = (over: Record<string, unknown> = {}): AgentRunProgress =>
    agentRunProgressFromWire({
      id: RUN, channelId: CONN, agentMemberId: BOT, triggerMessageId: CONN, status: "queued", phase: "queued", leaseState: "none",
      stepCount: 0, createdAtMs: 1, updatedAtMs: 1, ...over,
    });
  const Lines = ({ runs, alone = false }: { runs: AgentRunProgress[]; alone?: boolean }) => {
    const directory: Directory = useDirectory(WS).directory;
    return <AsleepLines runs={runs} directory={directory} alone={alone} />;
  };

  it("서버가 말한 부름에만 서고, 받으면 말없이 사라진다. 여럿이면 누구인지 부른다", async () => {
    server.roster = [me, bot({ product: "muse", displayName: "한지후의 뮤즈" })];
    const show = mount(<Lines runs={[run()]} />);
    expect(q("assistant-asleep")).toBeNull();
    show(<Lines runs={[run({ asleepAtMs: 1 })]} />);
    expect(q("assistant-asleep")).toBeNull();
    show(<Lines runs={[run({ asleep: true })]} />);
    expect(q("assistant-asleep")?.textContent).toContain("한지후의 뮤즈");
    expect(q("assistant-asleep")?.textContent).toContain("지금 자고 있어요");
    show(<Lines runs={[run({ asleep: true })]} alone />);
    expect(q("assistant-asleep")?.querySelector("p")?.textContent).toBe("지금은 자고 있어요");
    expect(q("assistant-asleep-open")?.getAttribute("href")).toMatch(/^https:/);
    show(<Lines runs={[run({ asleep: true, status: "running", phase: "claimed", leaseState: "live" })]} />);
    expect(q("assistant-asleep")).toBeNull();
  });

  it("여는 단추는 남에게 보이지 않고, 「부르기 취소」는 지금 있는 취소 길로 간다", async () => {
    server.roster = [me, bot({ product: "muse", ownerHumanId: CONN })];
    server.route = (method, path) => (method === "POST" && path.includes(RUN) ? json({ run: { id: RUN, status: "cancelled" }, linkedWorkSessionIds: [], workSessionsTerminated: false }) : null);
    mount(<Lines runs={[run({ asleep: true })]} />);
    expect(q("assistant-asleep-open")).toBeNull();
    expect(q("agent-work-panel-stop-arm")?.textContent).toBe("부르기 취소");
    await press("agent-work-panel-stop-arm");
    expect(wrote()).toEqual([]);
    await press("agent-work-panel-stop-commit");
    await waitFor(() => expect(wrote()).toHaveLength(1));
    expect(wrote()[0]?.[1]).toContain("/cancel");
  });
});
