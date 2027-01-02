// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useParams } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { OauthConnectDialog, type DotsBring } from "./OauthConnectDialog";
import { hostedListQueryKey, type HostedListRead } from "./hostedCredentialScope";
import { useOauthWatch, type OauthDoorNext } from "./OauthWaitPages";
import { renderHook } from "@testing-library/react";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// #6917 (ADR-0162 증보 11 OA1 · P1, 시안 12-11 2판 X-3 · X-4 · X-5): 주소를 붙여 넣은 뒤의 세 장.
// 요청 수는 가짜 fetch가 센다. 간격 5초 · 상한 「기한까지」는 코어 모형의 값을 글자 그대로 단정한다(#6952).
// 목록에서 연 창(`resume`)은 열자마자 한 번 읽는다(#6952) — 아래 시험의 요청 수는 그 한 번을 셈에 넣는다.

const WS = "00000000-0000-7000-8000-000000000001";
const ID = "00000000-0000-4000-8000-000000000001";
const AGENT = "00000000-0000-4000-8000-000000000002";
const CHANNEL = "00000000-0000-4000-8000-000000000003";
const handle = vi.hoisted(() => ({ value: "helper" }));
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/workspace/useWorkspace")>()),
  useDirectory: () => ({ directory: makeDirectory([{ id: AGENT, displayName: "Helper", handle: handle.value, kind: "agent" }] as never) }),
  useChannels: () => ({ groups: { channels: [{ id: CHANNEL, name: "general", kind: "public" }], dms: [] } }),
}));

const session = { session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS } }, workspaceId: WS } as unknown as SessionContextValue;
const T0 = Date.UTC(2026, 11, 12, 6, 10);
const pending = (extra: Partial<HostedAgentConnection> = {}): HostedAgentConnection => ({
  id: ID, agentMemberId: AGENT, status: "pairing_pending", authMode: "oauth", audience: "/v1/mcp/agent-port",
  approvedChannelIds: [], approvedScopes: [], createdAtMs: T0, updatedAtMs: T0, ...extra,
});

let reply: () => unknown = () => ({ connection: pending() });
const respond = async () => new Response(JSON.stringify(reply()), { status: 200, headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn(respond);
const reads = () => fetchMock.mock.calls.filter((call) => String((call as unknown[])[0]).includes(`/hosted-agent-connections/${ID}`)).length;
let hidden = false;
let host: HTMLElement | null = null;
let root: Root | null = null;
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const step = () => q("oauth-connect")?.getAttribute("data-step");
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(T0 + 2 * 60_000);
  vi.stubGlobal("fetch", fetchMock);
  // 앞 시험이 바꾼 응답(503 등)이 남지 않게 구현까지 되돌린다.
  fetchMock.mockReset().mockImplementation(respond);
  reply = () => ({ connection: pending() });
  hidden = false;
  handle.value = "helper";
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(resume: HostedAgentConnection, wrap = (tree: ReturnType<typeof createElement>) => tree, client = new QueryClient(), dots: DotsBring | null = null) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const dialog = createElement(OauthConnectDialog, { open: true, onOpenChange: () => {}, onCredential: () => {}, resume, dots });
  act(() => {
    root!.render(wrap(createElement(QueryClientProvider, { client },
      createElement(SessionProvider, { value: session },
        createElement(MemoryRouter, { initialEntries: ["/start"] },
          createElement(Routes, null,
            createElement(Route, { path: "/start", element: dialog }),
            createElement(Route, { path: "/c/:id", element: createElement("div", { "data-testid": "channel-page" }) })))))));
  });
}

describe("주소 연결 만들기 ② (#6917)", () => {
  it("X-3c: 목록에서 다시 연 연결은 기한을 모르면 만든 때 + 15분으로 셈하고, 누를 것은 「지금 확인」 하나다", async () => {
    mount(pending());
    expect(step()).toBe("waiting");
    // #6952 (#6917 r2): 열자마자 한 번 읽는다(첫 읽기까지 옛 상태 0), 그 뒤는 5초 간격.
    await tick(0);
    expect(reads()).toBe(1);
    await tick(4_999);
    expect(reads()).toBe(1);
    await tick(1);
    expect(reads()).toBe(2);
    expect(q("oauth-wait-time")?.hasAttribute("data-estimated")).toBe(true);
    expect(q("oauth-wait-estimate")?.textContent).toContain("15 minutes after the connection was created");
    expect(q("oauth-wait-bar")).toBeNull();
    const pressable = [...document.querySelectorAll("[data-testid=oauth-connect] button")].map((b) => b.getAttribute("data-testid") ?? b.getAttribute("aria-label"));
    expect(pressable).toEqual(["Close", "oauth-check", "oauth-close"]);
    expect(document.body.textContent).not.toMatch(/Reissue|reissue/);
  });

  it("X-3a · e: 서버가 준 기한으로 남은 시간을 세고, 곧 끝나면 색 · 줄이 바뀌어도 자리는 그대로, 낭독은 분 단위다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }));
    expect(q("oauth-wait-time")?.hasAttribute("data-estimated")).toBe(false);
    expect(q("oauth-wait-time")?.textContent).toContain("13 minutes left");
    expect(q("oauth-wait-spoken")?.textContent).toBe("13 minutes left");
    expect(q("oauth-wait-soon")?.className).toContain("invisible");
    expect(q("oauth-wait-bar")?.className).toContain("motion-reduce:transition-none");
    expect(q("oauth-wait-bar")?.style.getPropertyValue("--oauth-left")).toBe(`${(13 / 15) * 100}%`);
    await tick(1_000);
    expect(q("oauth-wait-time")?.textContent).toContain("12 minutes 59 seconds left");
    expect(q("oauth-wait-spoken")?.textContent).toBe("13 minutes left");
    expect(q("oauth-wait-spoken")?.getAttribute("role")).toBe("status");
    await tick(12 * 60_000);
    expect(q("oauth-wait-time")?.hasAttribute("data-soon")).toBe(true);
    expect(q("oauth-wait-soon")?.className).not.toContain("invisible");
    expect(q("oauth-wait-spoken")?.textContent).toBe("1 minute left");
  });

  it("스스로 도는 확인은 5초마다 · 기한까지(횟수 상한 없음), 가려지거나 닫히면 0건이다(#6952)", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    await tick(4_999);
    expect(reads()).toBe(1);
    await tick(1);
    expect(reads()).toBe(2);
    hidden = true;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(120_000);
    expect(reads()).toBe(2);
    hidden = false;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    // 다시 보이면 한 번 바로 읽고, 그 뒤로 다시 5초 간격이다.
    await tick(0);
    expect(reads()).toBe(3);
    await tick(4_999);
    expect(reads()).toBe(3);
    await tick(1);
    expect(reads()).toBe(4);
    // 예전 상한(30번)을 넘어도 기한 전이면 계속 읽는다.
    for (let round = 0; round < 40; round += 1) await tick(5_000);
    expect(reads()).toBe(44);
    expect(step()).toBe("waiting");
    // 기한을 넘기면 한 번 읽고(아직 대기) 기한 지남 — 그 뒤로는 읽지 않는다.
    for (let round = 0; round < 200; round += 1) await tick(5_000);
    expect(step()).toBe("expired");
    const atDeadline = reads();
    expect(atDeadline).toBeGreaterThan(44);
    await tick(5 * 60_000);
    expect(reads()).toBe(atDeadline);
    act(() => root?.unmount());
    root = null;
    fetchMock.mockClear();
    await tick(5 * 60_000);
    expect(reads()).toBe(0);
  });

  it("「지금 확인」은 겹쳐 눌러도 요청 한 번이고, 서버가 읽기에 기한을 주면 그 값으로 바뀐다", async () => {
    let release: () => void = () => {};
    reply = () => ({ connection: { ...pending(), authorizationExpiresAtMs: T0 + 10 * 60_000 } });
    fetchMock.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (release = done));
      return new Response(JSON.stringify(reply()), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    mount(pending());
    act(() => {
      fireEvent.click(q("oauth-check") as HTMLElement);
      fireEvent.click(q("oauth-check") as HTMLElement);
    });
    await tick(0);
    act(() => fireEvent.click(q("oauth-check") as HTMLElement));
    expect(reads()).toBe(1);
    await act(async () => release());
    await tick(0);
    expect(q("oauth-wait-time")?.hasAttribute("data-estimated")).toBe(false);
    expect(q("oauth-wait-time")?.textContent).toContain("8 minutes left");
  });

  it("X-4: 승인되면 다음 한 걸음(채널에서 불러 보기)만 권하고, 누르면 그 채널로 간다", async () => {
    mount(pending());
    reply = () => ({ connection: { ...pending(), status: "active", approvedChannelIds: [CHANNEL] } });
    await tick(5_000);
    expect(step()).toBe("connected");
    expect(q("oauth-connect-counter")?.textContent).toBe("5 / 5 · Connected");
    expect(document.body.textContent).toContain("You can call Helper (@helper) in the approved channels #general.");
    expect(document.body.textContent).not.toMatch(/address|credential|OAuth/i);
    act(() => fireEvent.click(q("oauth-try") as HTMLElement));
    expect(q("channel-page")).not.toBeNull();
  });

  it("X-5: 기한이 지나면 할 일은 「다시 연결하기」 하나, 다시 발급이 없는 까닭은 이 장에서 한 줄, 누르면 이름 장으로", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 7_000 }));
    expect(step()).toBe("waiting");
    // 열 때 1 · 5초 1 · 기한(7초) 때 1.
    await tick(7_000);
    expect(step()).toBe("expired");
    expect(reads()).toBe(3);
    expect(q("oauth-no-reissue")?.textContent).toContain("no “Reissue”");
    expect(document.body.textContent).toContain("@helper is tied to this connection");
    act(() => fireEvent.click(q("oauth-restart") as HTMLElement));
    expect(step()).toBe("name");
  });

  it("한국어: 라틴 핸들도 읽는 소리로 조사를 고른다(@bot은)", async () => {
    const ko = await koreanLocale();
    handle.value = "bot";
    vi.setSystemTime(T0 + 16 * 60_000);
    mount(pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }), (tree) => createElement(LocaleProvider, { locale: ko, children: tree }));
    await tick(0);
    expect(step()).toBe("expired");
    expect(document.body.textContent).toContain("@bot은 이 연결에 묶여 있어요");
  });

  it("연결이 바뀌면(다시 연결하기 뒤) 실패를 지우고 새 연결을 5초 뒤에 읽는다", async () => {
    const other = { ...pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }), id: "00000000-0000-4000-8000-0000000000aa" };
    fetchMock.mockImplementation(async () => new Response("{}", { status: 503 }));
    const { result, rerender } = renderHook(({ connection }) => useOauthWatch(WS, connection, undefined, () => {}), {
      initialProps: { connection: pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }) },
    });
    for (let round = 0; round < 3; round += 1) await tick(5_000);
    expect(reads()).toBe(3);
    expect(result.current.failed).toBe(true);
    fetchMock.mockClear();
    rerender({ connection: other });
    expect(result.current.failed).toBe(false);
    await tick(4_999);
    expect(fetchMock.mock.calls.filter((call) => String((call as unknown[])[0]).includes(other.id)).length).toBe(0);
    await tick(1);
    expect(fetchMock.mock.calls.filter((call) => String((call as unknown[])[0]).includes(other.id)).length).toBe(1);
  });
  // 리뷰 r1 H1: 「기한 지남」은 기기 시계만으로 정하지 않는다 — 기한 뒤에 서버를 한 번 읽고 그 답으로 장을 정한다.
  const approved = () => ({ connection: { ...pending(), status: "active", approvedChannelIds: [CHANNEL] } });
  const held = (done: (release: () => void) => void) => async () => {
    await new Promise<void>((resolve) => done(resolve));
    return new Response(JSON.stringify(reply()), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  it("H1: 5분째 다른 곳에서 승인하고 16분째 돌아오면, 가려진 동안 0건 · 돌아와 한 번 읽고 X-4다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    hidden = true;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(3 * 60_000);
    reply = approved;
    await tick(11 * 60_000);
    expect(reads()).toBe(1);
    hidden = false;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(0);
    expect(step()).toBe("connected");
    expect(reads()).toBe(2);
  });

  it("H1: 가려진 채 기한을 넘기고 돌아왔는데 정말 승인이 없으면, 돌아온 즉시 한 번 읽고 X-5다(더 읽지 않는다)", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    hidden = true;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(14 * 60_000);
    hidden = false;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(0);
    expect(step()).toBe("expired");
    expect(reads()).toBe(2);
    await tick(60_000);
    expect(reads()).toBe(2);
  });

  it("H1: 마지막 확인과 기한 사이에 승인하면 기한 때 한 번 읽고 X-4다(읽는 동안 X-5도 「1초 남았어요」도 그리지 않는다)", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 47_000 }));
    // 열 때 1 + 5초 간격 아홉(5 ~ 45초).
    await tick(0);
    for (let round = 0; round < 9; round += 1) await tick(5_000);
    expect(reads()).toBe(10);
    reply = approved;
    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(held((done) => (release = done)));
    await tick(2_000);
    expect(reads()).toBe(11);
    expect(step()).toBe("waiting");
    expect(q("oauth-restart")).toBeNull();
    // #6952 (#6917 r2): 기한 넘김 읽기 동안은 중립 「확인 중」 — 곧 끝남 색 · 줄 · 초 글자 없이.
    expect(q("oauth-wait-time")?.hasAttribute("data-holding")).toBe(true);
    expect(q("oauth-wait-time")?.hasAttribute("data-soon")).toBe(false);
    expect(q("oauth-wait-time")?.textContent).not.toMatch(/second/);
    expect(q("oauth-wait-spoken")?.textContent).toBe("Checking");
    expect(q("oauth-wait-soon")?.className).toContain("invisible");
    await act(async () => release());
    await tick(0);
    expect(step()).toBe("connected");
  });

  it("H1: 기한 전에 시작한 확인이 기한 뒤에 끝나 아직 대기라고 하면, 기한 뒤의 읽기를 한 번 더 하고 X-5다(멈춰 있지 않는다)", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 31_000 }));
    await tick(0);
    for (let round = 0; round < 5; round += 1) await tick(5_000);
    expect(reads()).toBe(6);
    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(held((done) => (release = done)));
    await tick(5_000);
    await tick(1_000);
    expect(reads()).toBe(7);
    expect(step()).toBe("waiting");
    expect(q("oauth-restart")).toBeNull();
    await act(async () => release());
    await tick(0);
    expect(reads()).toBe(8);
    expect(step()).toBe("expired");
    await tick(60_000);
    expect(reads()).toBe(8);
  });

  it("H1: 주소 장(복사 전)에서 기한이 지나도 한 번 읽은 뒤에 X-5다(읽는 동안은 주소 장 그대로 — 장 · 초점이 한 번만 옮겨 간다, #6952)", async () => {
    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(held((done) => (release = done)));
    const { result } = renderHook(() => useOauthWatch(WS, pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 5_000 }), "copy", () => {}));
    expect(result.current.view?.step).toBe("address");
    await tick(5_000);
    expect(reads()).toBe(1);
    expect(result.current.view?.step).toBe("address");
    expect(result.current.holding).toBe(true);
    await act(async () => release());
    await tick(0);
    expect(result.current.view?.step).toBe("expired");
    expect(reads()).toBe(1);
  });

  it("주소 장에서 기한 때 읽기가 실패하면 「불러오지 못했어요」 걸음(기다림)으로 내려가고 되풀이하지 않는다(#6952)", async () => {
    fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 503 }));
    const { result } = renderHook(() => useOauthWatch(WS, pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 5_000 }), "copy", () => {}));
    expect(result.current.view?.step).toBe("address");
    await tick(5_000);
    await tick(0);
    expect(reads()).toBe(1);
    expect(result.current.failed).toBe(true);
    expect(result.current.view?.step).toBe("waiting");
    await tick(60_000);
    expect(reads()).toBe(1);
  });

  it("H1: 정말 안 됐으면 X-5 — 기한 때 읽기가 실패하면 X-5 대신 「불러오지 못했어요」이고 되풀이하지 않는다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 7_000 }));
    await tick(5_000);
    expect(reads()).toBe(2);
    fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 503 }));
    await tick(2_000);
    expect(reads()).toBe(3);
    expect(step()).toBe("waiting");
    expect(q("oauth-retry")).not.toBeNull();
    await tick(60_000);
    expect(reads()).toBe(3);
    act(() => fireEvent.click(q("oauth-retry") as HTMLElement));
    await tick(0);
    expect(reads()).toBe(4);
    expect(step()).toBe("expired");
  });

  it("「지금 확인」 단추 글자는 스스로 도는 확인 때도 누른 때도 그대로다(폭 고정) — 누른 때만 옆에 「확인 중」", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(held((done) => (release = done)));
    await tick(5_000);
    expect(reads()).toBe(2);
    expect(q("oauth-check")?.textContent).toBe("Check now");
    expect(q("oauth-check")?.hasAttribute("data-busy")).toBe(false);
    expect(q("oauth-checking")?.className).toContain("invisible");
    await act(async () => release());
    await tick(0);
    fetchMock.mockImplementationOnce(held((done) => (release = done)));
    act(() => fireEvent.click(q("oauth-check") as HTMLElement));
    await tick(0);
    expect(reads()).toBe(3);
    expect(q("oauth-check")?.textContent).toBe("Check now");
    expect(q("oauth-check")?.getAttribute("aria-busy")).toBe("true");
    expect(q("oauth-checking")?.className).not.toContain("invisible");
    expect(q("oauth-checking")?.textContent).toBe("Checking");
    await act(async () => release());
    await tick(0);
    expect(q("oauth-checking")?.className).toContain("invisible");
  });

  it("X-5에서 같은 @이름으로 다시 만들면 서버의 409(핸들 겹침)는 핸들 문장이다 — 「주소 연결을 받지 않아요」가 아니다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 }));
    await tick(0);
    expect(step()).toBe("expired");
    // 기한이 지난 줄을 열면 기한 때 읽기 한 번뿐이다(열 때 읽기와 겹쳐 두 번 읽지 않는다, #6952).
    expect(reads()).toBe(1);
    act(() => fireEvent.click(q("oauth-restart") as HTMLElement));
    act(() => {
      fireEvent.change(q("oauth-display-name") as HTMLElement, { target: { value: "Helper" } });
      fireEvent.change(q("oauth-handle") as HTMLElement, { target: { value: "helper" } });
    });
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "handle already exists" }), { status: 409, headers: { "Content-Type": "application/json" } }));
    act(() => fireEvent.click(q("oauth-submit") as HTMLElement));
    await tick(0);
    expect(q("oauth-create-failed")?.textContent).toContain("같은 핸들의 멤버가 이미 있어요");
    expect(q("oauth-create-failed")?.textContent).not.toContain("isn’t accepting address connections");
    expect(q("oauth-create-failed")?.querySelector("button")).toBeNull();
  });
  it("창이 읽은 상태로 목록 줄도 바뀐다 — 상태가 그대로면 목록 캐시를 다시 쓰지 않는다(#6952, #6917 r2)", async () => {
    const client = new QueryClient();
    const seed: HostedListRead = { connections: [pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 })], oauthAvailable: true };
    client.setQueryData(hostedListQueryKey(WS), seed);
    mount(pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }), undefined, client);
    reply = () => ({ connection: pending({ authorizationExpiresAtMs: T0 + 15 * 60_000 }) });
    await tick(0);
    expect(reads()).toBe(1);
    expect(client.getQueryData(hostedListQueryKey(WS))).toBe(seed);
    reply = () => ({ connection: { ...pending(), status: "active", approvedChannelIds: [CHANNEL] } });
    await tick(5_000);
    expect(step()).toBe("connected");
    const after = client.getQueryData<HostedListRead>(hostedListQueryKey(WS));
    expect(after?.connections[0]?.status).toBe("active");
    expect(after?.connections[0]?.approvedChannelIds).toEqual([CHANNEL]);
    expect(after?.oauthAvailable).toBe(true);
  });
});

// #7058 (#6952 검수 M3): 5초 확인 한 번의 실패로 「불러오지 못했어요」 장이 서지 않는다.
describe("자동 확인의 실패 (#7058)", () => {
  const fail = () => fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 503 }));

  it("한 번 실패로는 X-3 · 「지금 확인」 초점 그대로, 실패 사이에 성공이 끼면 다시 세고, 잇달아 셋이면 「불러오지 못했어요」", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    const check = q("oauth-check") as HTMLElement;
    act(() => check.focus());
    fail();
    await tick(5_000);
    expect(reads()).toBe(2);
    expect(step()).toBe("waiting");
    expect(q("oauth-retry")).toBeNull();
    expect(q("oauth-check")).toBe(check);
    expect(document.activeElement).toBe(check);
    fail();
    await tick(5_000);
    expect(q("oauth-retry")).toBeNull();
    // 셋째는 성공: 센 것이 처음으로 돌아간다.
    await tick(5_000);
    fail();
    await tick(5_000);
    fail();
    await tick(5_000);
    expect(reads()).toBe(6);
    expect(q("oauth-retry")).toBeNull();
    expect(document.activeElement).toBe(check);
    fail();
    await tick(5_000);
    expect(reads()).toBe(7);
    expect(q("oauth-retry")).not.toBeNull();
    expect(q("oauth-check")).toBeNull();
    // 스스로 도는 확인은 계속되고, 되면 X-3으로 돌아온다.
    await tick(5_000);
    expect(reads()).toBe(8);
    expect(q("oauth-retry")).toBeNull();
    expect(q("oauth-check")).not.toBeNull();
  });

  it("사람이 누른 확인이 실패하면 한 번에 「불러오지 못했어요」다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    fail();
    act(() => fireEvent.click(q("oauth-check") as HTMLElement));
    await tick(0);
    expect(reads()).toBe(2);
    expect(q("oauth-retry")).not.toBeNull();
  });

  it("오래 걸린 요청 하나에 5초 확인이 여럿 겹쳐 실패해도 실패는 한 번으로 센다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(0);
    expect(reads()).toBe(1);
    let release: () => void = () => {};
    fetchMock.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (release = done));
      return new Response("{}", { status: 503 });
    });
    await tick(5_000);
    await tick(5_000);
    await tick(5_000);
    expect(reads()).toBe(2);
    await act(async () => release());
    await tick(0);
    expect(q("oauth-retry")).toBeNull();
    expect(step()).toBe("waiting");
  });
});

// #7058 (#6958 착륙 뒤): 만들기 400은 서버의 안정 코드로 가른다. 응답 꼴은 서버 오류 봉투 그대로다.
describe("만들기 400 가르기 (#7058)", () => {
  const refuse = (error: Record<string, string>) =>
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ error }), { status: 400, headers: { "Content-Type": "application/json" } })
    );
  async function toName() {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 }));
    await tick(0);
    expect(step()).toBe("expired");
    act(() => fireEvent.click(q("oauth-restart") as HTMLElement));
    act(() => {
      fireEvent.change(q("oauth-display-name") as HTMLElement, { target: { value: "Helper" } });
      fireEvent.change(q("oauth-handle") as HTMLElement, { target: { value: "helper2" } });
    });
  }
  const submit = async () => {
    act(() => fireEvent.click(q("oauth-submit") as HTMLElement));
    await tick(0);
  };
  const fieldError = (id: string) => document.getElementById(`${id}-error`);

  it("hosted_oauth_disabled일 때만 「주소 연결을 받지 않아요」, 코드 없는 400은 일반 거절 문장이다", async () => {
    await toName();
    refuse({ message: "authMode must equal static_bearer", code: "hosted_oauth_disabled" });
    await submit();
    expect(step()).toBe("name");
    expect(q("oauth-create-failed")?.textContent).toContain("isn’t accepting address connections");
    expect(fieldError("oauth-display-name")).toBeNull();
    expect(fieldError("oauth-handle")).toBeNull();
    refuse({ message: "authMode must equal static_bearer" });
    await submit();
    expect(q("oauth-create-failed")?.textContent).not.toContain("isn’t accepting address connections");
    expect(q("oauth-create-failed")?.textContent).toContain("이름이나 핸들을 서버가 거절했어요");
  });

  it("이름 · 핸들 거절은 띠가 아니라 그 칸 옆 오류이고, 그 칸을 고치면 걷힌다", async () => {
    await toName();
    refuse({ message: "displayName is required", code: "display_name_invalid" });
    await submit();
    expect(q("oauth-create-failed")).toBeNull();
    expect(fieldError("oauth-display-name")?.textContent).toBe("Enter a display name.");
    expect(q("oauth-display-name")?.getAttribute("aria-invalid")).toBe("true");
    expect(fieldError("oauth-handle")).toBeNull();
    act(() => fireEvent.change(q("oauth-display-name") as HTMLElement, { target: { value: "Helper Two" } }));
    expect(fieldError("oauth-display-name")).toBeNull();
    refuse({ message: "handle must be 2-32 chars of a-z, 0-9, _ or -", code: "handle_invalid" });
    await submit();
    expect(q("oauth-create-failed")).toBeNull();
    expect(fieldError("oauth-handle")?.textContent).toBe(
      "Handle must be 2 to 32 characters using lowercase letters, numbers, hyphens, or underscores."
    );
    expect(fieldError("oauth-display-name")).toBeNull();
    act(() => fireEvent.change(q("oauth-handle") as HTMLElement, { target: { value: "helper3" } }));
    expect(fieldError("oauth-handle")).toBeNull();
  });
});

// #7131 (#7058 검수 · 시안 2판 X-3): 「지금 확인」 · 「다시 시도」가 사라지는 전환에서 초점은 창 밖으로 빠지지 않고 새 장의 제목으로 간다.
describe("실패 장으로 바뀔 때의 초점 (#7131)", () => {
  const fail = () => fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 503 }));
  const title = () => document.querySelector<HTMLElement>("[data-testid=oauth-connect] h2");
  const focused = () => document.activeElement as HTMLElement | null;

  it("자동 확인이 잇달아 실패하면 둘째까지는 「지금 확인」, 셋째에는 「불러오지 못했어요」 제목에 초점이 있다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(0);
    const check = q("oauth-check") as HTMLElement;
    act(() => check.focus());
    fail();
    await tick(5_000);
    expect(focused()).toBe(check);
    fail();
    await tick(5_000);
    expect(focused()).toBe(check);
    fail();
    await tick(5_000);
    expect(reads()).toBe(4);
    expect(q("oauth-check")).toBeNull();
    expect(focused()).toBe(title());
    expect(focused()?.textContent).toBe("Couldn’t load the connection status");
  });

  it("누른 확인은 한 번 실패로 제목, 다시 시도로 기다림에 돌아오면 새 제목, 같은 장의 시간 갱신 · 스스로 도는 확인은 초점을 옮기지 않는다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(0);
    const check = q("oauth-check") as HTMLElement;
    act(() => check.focus());
    fail();
    act(() => fireEvent.click(check));
    await tick(0);
    expect(q("oauth-check")).toBeNull();
    expect(focused()).toBe(title());
    expect(focused()?.textContent).toBe("Couldn’t load the connection status");
    const retry = q("oauth-retry") as HTMLElement;
    act(() => retry.focus());
    act(() => fireEvent.click(retry));
    await tick(0);
    expect(q("oauth-retry")).toBeNull();
    expect(focused()).toBe(title());
    expect(focused()?.textContent).toBe("Waiting for approval on their side");
    const again = q("oauth-check") as HTMLElement;
    act(() => again.focus());
    const before = q("oauth-wait-time")?.textContent;
    await tick(1_000);
    expect(q("oauth-wait-time")?.textContent).not.toBe(before);
    expect(focused()).toBe(again);
    await tick(5_000);
    expect(reads()).toBe(4);
    expect(focused()).toBe(again);
  });
});

describe("문에서 만든 연결의 「연결됨」 장 (#7150, 시안 E-1a3 · E-3a2 · E-3a3 · E-3b · E-3d · E-7a2)", () => {
  const DM = "00000000-0000-4000-8000-0000000000d1";
  const active = (extra: Partial<HostedAgentConnection> = {}) => ({ connection: { ...pending(), status: "active", ...extra } });
  let dm: () => Response | Promise<Response>;
  const posts = () => fetchMock.mock.calls.filter((call) => String((call as unknown[])[0]).endsWith("/dms"));
  beforeEach(() => {
    dm = () => new Response(JSON.stringify({ channel: { id: DM, workspaceId: WS, kind: "dm", name: "" }, created: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    fetchMock.mockImplementation(async (...args: unknown[]) => (String(args[0]).endsWith("/dms") ? dm() : respond()));
  });

  async function mountDoor(next: OauthDoorNext, connection = pending()) {
    const ko = await koreanLocale();
    reply = () => active({ agentMemberId: connection.agentMemberId });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const dialog = createElement(OauthConnectDialog, { open: true, onOpenChange: () => {}, onCredential: () => {}, resume: connection, next });
    act(() => {
      root!.render(createElement(LocaleProvider, { locale: ko, children: createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(SessionProvider, { value: session },
          createElement(MemoryRouter, { initialEntries: ["/start"] },
            createElement(Routes, null,
              createElement(Route, { path: "/start", element: dialog }),
              createElement(Route, { path: "/c/:id", element: createElement(ChannelPage) }))))) }));
    });
    await tick(0);
    expect(step()).toBe("connected");
  }

  it("E-3a2 → E-3a3: 1:1에서 시작했으면 다음 걸음은 그 에이전트와의 1:1이고, 누르면 승인 없이 그 1:1로 간다", async () => {
    await mountDoor({ kind: "openDm", leadKey: "hostedAgents.entry.dmLead" });
    // 개인 연결은 승인한 채널이 없다 — 「부를 곳이 없어요」가 아니라 「지금 1:1에서 부를 수 있어요」다.
    expect(document.body.textContent).toContain("(@helper)");
    expect(document.body.textContent).toContain("지금 나와의 1:1에서 부를 수 있어요. 채널에서는 추가가 승인된 뒤에 불러요.");
    expect(q("oauth-no-channel")).toBeNull();
    expect(q("oauth-try")).toBeNull();
    const block = q("oauth-connected-next") as HTMLElement;
    expect(block.textContent).toContain("1:1에서 바로 써 보세요");
    expect(block.textContent).toContain("나와의 1:1은 승인 없이 열려요. 멘션 없이 써도 답해요.");
    expect(q("oauth-open-dm")?.textContent).toMatch(/^Helper(과|와) 1:1 열기$/);
    expect(q("oauth-door-hint")?.textContent).toBe("채널에 들이려면 「내 도구」의 카드에서 추가를 요청해요.");
    // 같은 틱에 두 번 눌러도 요청은 하나다.
    act(() => {
      fireEvent.click(q("oauth-open-dm") as HTMLElement);
      fireEvent.click(q("oauth-open-dm") as HTMLElement);
    });
    await tick(0);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(String((posts()[0] as unknown[] as [string, RequestInit])[1].body))).toEqual({ memberId: AGENT });
    expect(q("channel-page")?.getAttribute("data-id")).toBe(DM);
  });

  it("명부가 새 에이전트를 아직 몰라도 연결의 멤버 id로 1:1을 연다(누름이 헛돌지 않는다)", async () => {
    const fresh = "00000000-0000-4000-8000-0000000000e1";
    await mountDoor({ kind: "openDm", leadKey: "hostedAgents.entry.dmLead" }, pending({ agentMemberId: fresh }));
    act(() => fireEvent.click(q("oauth-open-dm") as HTMLElement));
    await tick(0);
    expect(JSON.parse(String((posts()[0] as unknown[] as [string, RequestInit])[1].body))).toEqual({ memberId: fresh });
    expect(q("channel-page")?.getAttribute("data-id")).toBe(DM);
  });

  it("E-3b · E-3d: 여는 동안 단추는 「여는 중」, 실패하면 이 장에 남아 까닭과 「다시 시도」, 다시 시도로 1:1에 간다", async () => {
    let release!: () => void;
    dm = () => new Promise<Response>((done) => { release = () => done(new Response("{}", { status: 503 })); });
    await mountDoor({ kind: "openDm", leadKey: "hostedAgents.entry.dmLead" });
    // 사람이 누른 것처럼 단추에 초점을 두고 누른다(그 단추가 사라질 때 초점이 어디로 가는지 본다).
    act(() => (q("oauth-open-dm") as HTMLElement).focus());
    act(() => fireEvent.click(q("oauth-open-dm") as HTMLElement));
    await tick(0);
    expect(q("oauth-open-dm")?.textContent).toBe("여는 중");
    expect(q("oauth-open-dm")?.hasAttribute("data-busy")).toBe(true);
    await act(async () => release());
    await tick(0);
    expect(step()).toBe("connected");
    expect(q("channel-page")).toBeNull();
    const band = q("oauth-open-dm-failed") as HTMLElement;
    expect(band.textContent).toContain("1:1을 열지 못했어요. 연결은 끝났어요. 네트워크를 확인하고 다시 시도하세요.");
    // E-3d: 실패한 장에는 까닭과 「다시 시도」 · 「닫기」뿐이다(다음 걸음 상자 · 아래 줄은 걷힌다).
    expect(q("oauth-open-dm")).toBeNull();
    expect(q("oauth-door-hint")).toBeNull();
    expect(q("oauth-close")).not.toBeNull();
    // 누른 단추가 사라져도 초점은 창 안(제목)에 있다.
    const title = q("oauth-connect")?.querySelector("h2, [tabindex='-1']");
    expect(document.activeElement).toBe(title);
    dm = () => new Response(JSON.stringify({ channel: { id: DM, workspaceId: WS, kind: "dm", name: "" }, created: false }), { status: 200, headers: { "Content-Type": "application/json" } });
    act(() => fireEvent.click(band.querySelector("button") as HTMLElement));
    await tick(0);
    expect(posts()).toHaveLength(2);
    expect(q("channel-page")?.getAttribute("data-id")).toBe(DM);
  });

  it("E-1a3(앞부분): 채널에서 시작했으면 같은 「연결됨」 머리이고, 요청 창이 들어오기 전에는 갈 곳 없는 단추를 세우지 않는다", async () => {
    await mountDoor({ kind: "requestAddition", channelId: CHANNEL, leadKey: "hostedAgents.entry.channelLead" });
    expect(document.body.textContent).toContain("지금 나와의 1:1에서 부를 수 있어요. 채널에서는 추가가 승인된 뒤에 불러요.");
    expect(q("oauth-no-channel")).toBeNull();
    expect(q("oauth-open-dm")).toBeNull();
    expect(q("oauth-try")).toBeNull();
    expect(q("oauth-connected-next")).toBeNull();
    expect(q("oauth-close")).not.toBeNull();
  });

  it("서버가 승인한 채널을 실어 오면 문에서 열었어도 X-4 그대로다(그 채널에서 불러 보기)", async () => {
    const ko = await koreanLocale();
    reply = () => active({ approvedChannelIds: [CHANNEL] });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(LocaleProvider, { locale: ko, children: createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(SessionProvider, { value: session }, createElement(MemoryRouter, null,
        createElement(OauthConnectDialog, { open: true, onOpenChange: () => {}, onCredential: () => {}, resume: pending(), next: { kind: "openDm", leadKey: "hostedAgents.entry.dmLead" } })))) })));
    await tick(0);
    expect(step()).toBe("connected");
    expect(q("oauth-try")).not.toBeNull();
    expect(q("oauth-open-dm")).toBeNull();
  });

  it("E-7a2: 좁은 창에서 다음 걸음 단추는 문장 아래로 내려가고(감싸는 줄), 문장은 낱말 사이에서 줄을 바꾼다", async () => {
    await mountDoor({ kind: "openDm", leadKey: "hostedAgents.entry.dmLead" });
    const block = q("oauth-connected-next") as HTMLElement;
    expect(block.className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-wrap", "min-w-0"]));
    expect(block.firstElementChild?.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
    expect(block.contains(q("oauth-open-dm"))).toBe(true);
    expect((q("oauth-door-hint") as HTMLElement).className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "break-keep", "break-words"]));
  });

  it("문 밖(설정 · AI 화면)에서 연 창은 지금 그대로다: 승인한 채널이 없으면 「부를 곳이 없어요」, 1:1 단추 없음", async () => {
    reply = () => active();
    mount(pending());
    await tick(0);
    expect(step()).toBe("connected");
    expect(q("oauth-no-channel")).not.toBeNull();
    expect(q("oauth-open-dm")).toBeNull();
    expect(q("oauth-door-hint")).toBeNull();
  });
});

function ChannelPage() {
  const { id } = useParams();
  return createElement("div", { "data-testid": "channel-page", "data-id": id });
}

// #8092: 닷츠를 데려오는 창은 주소 장이 곧 기다리는 장이고, 장마다 ChatGPT나 브라우저에서 누를 것 하나를 말한다.
describe("닷츠를 데려오는 창 (#8092)", () => {
  const dots: DotsBring = {
    seed: { displayName: "Dots 2", handle: "dots-2", number: 2 },
    next: (seed) => ({ displayName: `Dots ${seed.number + 1}`, handle: `dots-${seed.number + 1}`, number: seed.number + 1 }),
  };
  const open = (resume: HostedAgentConnection) => mount(resume, undefined, undefined, dots);

  it("목록에서 다시 열어도 주소 장이고, 거기서 5초마다 스스로 확인해 승인 · 들어옴으로 넘어가고, 채널을 골랐어도 1:1로 인사한다", async () => {
    open(pending());
    await tick(0);
    expect(step()).toBe("address");
    expect(reads()).toBe(1);
    reply = () => ({ connection: pending({ status: "detected", updatedAtMs: T0 + 2 * 60_000 }) });
    await tick(5_000);
    expect(step()).toBe("finishing");
    expect(document.body.textContent).toContain("Press “Open” in your browser");
    // 닷츠의 창은 걸음을 세지 않는다.
    expect(q("oauth-connect-counter")).toBeNull();
    reply = () => ({ connection: pending({ status: "active", approvedChannelIds: [CHANNEL] }) });
    await tick(5_000);
    expect(step()).toBe("connected");
    expect(document.body.textContent).toContain("Helper has joined");
    expect(q("oauth-try")).toBeNull();
    expect(q("agent-greet")).not.toBeNull();
    // 상대가 연결을 풀면 「들어왔어요」가 남지 않는다.
    reply = () => ({ connection: pending({ status: "cleanup_pending" }) });
    for (let round = 0; round < 12; round += 1) await tick(5_000);
    expect(document.body.textContent).not.toContain("Helper has joined");
    expect(q("agent-greet")).toBeNull();
    expect(q("oauth-restart")).not.toBeNull();
  });

  it("채널을 고르지 않고 승인해도 막다른 장이 아니다: 1:1을 연다", async () => {
    reply = () => ({ connection: pending({ status: "active" }) });
    open(pending({ status: "active" }));
    await tick(0);
    expect(document.body.textContent).toContain("Helper has joined");
    expect(document.querySelectorAll("[data-testid=oauth-connect] .bg-primary")).toHaveLength(1);
  });

  it("승인 뒤 10분이 지나도록 들어오지 않으면 시간이 지났다고 하고, 「다시 연결」은 다음 이름으로 채운 장이다", async () => {
    const approvedAt = T0 + 2 * 60_000;
    reply = () => ({ connection: pending({ status: "detected", updatedAtMs: approvedAt }) });
    open(pending({ status: "detected", updatedAtMs: approvedAt }));
    await tick(9 * 60_000);
    expect(q("oauth-restart")).toBeNull();
    for (let round = 0; round < 13; round += 1) await tick(5_000);
    expect(document.body.textContent).toContain("Time ran out");
    act(() => fireEvent.click(q("oauth-restart") as HTMLElement));
    expect(step()).toBe("name");
    expect(q("oauth-connect")?.textContent).toContain("@dots-2");
  });
});
