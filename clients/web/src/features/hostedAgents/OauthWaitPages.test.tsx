// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { OauthConnectDialog } from "./OauthConnectDialog";
import { useOauthWatch } from "./OauthWaitPages";
import { renderHook } from "@testing-library/react";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

// #6917 (ADR-0162 증보 11 OA1 · P1, 시안 12-11 2판 X-3 · X-4 · X-5): 주소를 붙여 넣은 뒤의 세 장.
// 요청 수는 가짜 fetch가 센다. 간격 30초 · 상한 30번은 코어 모형의 값을 글자 그대로 단정한다.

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
const fetchMock = vi.fn(async () => new Response(JSON.stringify(reply()), { status: 200, headers: { "Content-Type": "application/json" } }));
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
  fetchMock.mockClear();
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

function mount(resume: HostedAgentConnection, wrap = (tree: ReturnType<typeof createElement>) => tree) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const dialog = createElement(OauthConnectDialog, { open: true, onOpenChange: () => {}, onCredential: () => {}, resume });
  act(() => {
    root!.render(wrap(createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(SessionProvider, { value: session },
        createElement(MemoryRouter, { initialEntries: ["/start"] },
          createElement(Routes, null,
            createElement(Route, { path: "/start", element: dialog }),
            createElement(Route, { path: "/c/:id", element: createElement("div", { "data-testid": "channel-page" }) })))))));
  });
}

describe("주소 연결 만들기 ② (#6917)", () => {
  it("X-3c: 목록에서 다시 연 연결은 기한을 모르면 만든 때 + 15분으로 셈하고, 누를 것은 「지금 확인」 하나다", () => {
    mount(pending());
    expect(step()).toBe("waiting");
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

  it("스스로 도는 확인은 30초마다 · 30번까지, 가려지거나 닫히면 0건이다", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }));
    await tick(29_999);
    expect(reads()).toBe(0);
    await tick(1);
    expect(reads()).toBe(1);
    hidden = true;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(120_000);
    expect(reads()).toBe(1);
    hidden = false;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await tick(30_000);
    expect(reads()).toBe(2);
    for (let round = 0; round < 40; round += 1) await tick(30_000);
    expect(reads()).toBe(30);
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
    await tick(30_000);
    expect(step()).toBe("connected");
    expect(q("oauth-connect-counter")?.textContent).toBe("5 / 5 · Connected");
    expect(document.body.textContent).toContain("You can call Helper (@helper) in the approved channels #general.");
    expect(document.body.textContent).not.toMatch(/address|credential|OAuth/i);
    act(() => fireEvent.click(q("oauth-try") as HTMLElement));
    expect(q("channel-page")).not.toBeNull();
  });

  it("X-5: 기한이 지나면 할 일은 「다시 연결하기」 하나, 다시 발급이 없는 까닭은 이 장에서 한 줄, 누르면 이름 장으로", async () => {
    mount(pending({ authorizationExpiresAtMs: T0 + 2 * 60_000 + 5_000 }));
    expect(step()).toBe("waiting");
    await tick(5_000);
    expect(step()).toBe("expired");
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
    expect(step()).toBe("expired");
    expect(document.body.textContent).toContain("@bot은 이 연결에 묶여 있어요");
  });

  it("연결이 바뀌면(다시 연결하기 뒤) 확인 횟수 · 실패를 처음부터 센다", async () => {
    const other = { ...pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }), id: "00000000-0000-4000-8000-0000000000aa" };
    fetchMock.mockImplementation(async () => new Response("{}", { status: 503 }));
    const { result, rerender } = renderHook(({ connection }) => useOauthWatch(WS, connection, undefined, () => {}), {
      initialProps: { connection: pending({ authorizationExpiresAtMs: T0 + 60 * 60_000 }) },
    });
    for (let round = 0; round < 31; round += 1) await tick(30_000);
    expect(reads()).toBe(30);
    expect(result.current.failed).toBe(true);
    fetchMock.mockClear();
    rerender({ connection: other });
    expect(result.current.failed).toBe(false);
    await tick(30_000);
    expect(fetchMock.mock.calls.filter((call) => String((call as unknown[])[0]).includes(other.id)).length).toBe(1);
  });
});
