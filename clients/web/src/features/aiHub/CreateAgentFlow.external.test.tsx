// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager, useQuery } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { createHostedOauthConnection, listHostedConnections } from "@momo/core/features/hostedAgents/api";
import { ApiError } from "@momo/core/lib/api";
import { CreateAgentFlow } from "./CreateAgentFlow";

// #3523: 「외부」를 고르면 늘 프리셋 고르기가 먼저 서고(#8092), 고른 프리셋이 위저드 시작 값이 된다. 「그 밖」만 방법(주소 · 연결 값)을 묻는다.
// 추천은 감지가 앱을 봤을 때만, 웹에서도 프리셋은 고를 수 있다, dots 는 눌러도 아무 데도 안 간다.

const probe = vi.hoisted(() => ({ value: { desktop: false, ready: true, probes: [] as unknown[] } }));
const wizardLaunch = vi.hoisted(() => ({ value: undefined as HostedWizardLaunch | null | undefined, opens: 0 }));

vi.mock("@/features/hostedAgents/useHostedAgentProbe", () => ({ useHostedAgentProbe: () => probe.value }));
vi.mock("@/features/hostedAgents/HostedAgentWizard", () => ({
  HostedAgentWizard: ({ open, launch }: { open: boolean; launch?: HostedWizardLaunch | null }) => {
    if (open) {
      wizardLaunch.value = launch;
      wizardLaunch.opens += 1;
    }
    return open ? createElement("div", { "data-testid": "fake-wizard" }) : null;
  },
}));
vi.mock("@/features/agentHub/CreateAgentDialog", () => ({ CreateAgentDialog: () => null }));
vi.mock("@/features/welcome/harnessLogin/SubscriptionAgentStart", () => ({ SubscriptionAgentStart: () => null }));
vi.mock("@/features/welcome/SubscriptionAgentEntry", () => ({ useSubscriptionEntryState: () => "desktop-only" }));
vi.mock("@momo/core/features/hostedAgents/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/hostedAgents/api")>()),
  listHostedConnections: vi.fn(),
  createHostedOauthConnection: vi.fn(),
}));
const offline = vi.hoisted(() => ({ value: false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => offline.value }));
vi.mock("@momo/core/features/capabilities/serverSurfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/capabilities/serverSurfaces")>()),
  isSurfaceProvided: () => true,
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  offline.value = false;
  vi.mocked(listHostedConnections).mockResolvedValue({ connections: [] });
});

const WS = "00000000-0000-7000-8000-000000000001";
const session = {
  session: { member: { id: "00000000-0000-7000-8000-000000000101", workspaceId: WS, displayName: "이서연", handle: "seoyeon" } },
  workspaceId: WS,
} as unknown as SessionContextValue;

let host: HTMLElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = root = null;
  document.body.innerHTML = "";
  wizardLaunch.value = undefined;
  wizardLaunch.opens = 0;
});

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function mount(beside?: ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(
          SessionProvider,
          { value: session },
          beside,
          createElement(CreateAgentFlow, { open: true, onOpenChange: () => {}, mayCreate: true })
        )
      )
    );
  });
}

async function toPicker() {
  // #6917: 고르는 창은 서버 값(`oauthAvailable`)을 다 읽은 뒤에만 「다른 곳에서 도는 에이전트」를 연다.
  await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
  await act(() => new Promise((done) => setTimeout(done, 10)));
  act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
}

const pick = (id: string) => act(() => fireEvent.click(q(`external-preset-${id}`) as HTMLElement));

describe("CreateAgentFlow 외부 프리셋 (#3523)", () => {
  it("웹: 추천 없이 그록봇·일반을 고를 수 있고 dots 는 곧 지원으로 잠긴다", async () => {
    probe.value = { desktop: false, ready: true, probes: [] };
    mount();
    await toPicker();
    expect(q("external-preset-picker")).not.toBeNull();
    expect(q("external-preset-grok")?.getAttribute("data-state")).toBe("available");
    expect(q("external-preset-grok")?.getAttribute("data-recommended")).toBeNull();
    expect(q("external-preset-grok-badge")).toBeNull();
    expect(q("external-preset-dots")?.getAttribute("aria-disabled")).toBe("true");
    // 회색 「곧 지원」 표지 대신 자물쇠와 까닭 한 줄이 말한다(#8108).
    expect(q("external-preset-dots-badge")).toBeNull();
    expect(q("external-preset-dots")?.querySelector("svg")).not.toBeNull();
    expect(q("external-preset-dots")?.textContent).toContain("This server doesn’t accept Dots yet");
    act(() => fireEvent.click(q("external-preset-dots") as HTMLElement));
    expect(q("fake-wizard")).toBeNull();
    expect(q("external-preset-picker")).not.toBeNull();
    act(() => fireEvent.click(q("external-preset-generic") as HTMLElement));
    expect(q("fake-wizard")).not.toBeNull();
    expect(wizardLaunch.value).toEqual({ presetId: "generic", displayName: "", handle: "" });
  });

  it("데스크탑에서 앱이 보이면 그록봇이 추천이고 위저드에 이름·핸들이 프리필된다", async () => {
    probe.value = { desktop: true, ready: true, probes: [{ id: "grok", bundlePresent: true, processRunning: false }] };
    mount();
    await toPicker();
    expect(q("external-preset-grok")?.getAttribute("data-recommended")).toBe("true");
    expect(q("external-preset-grok-badge")?.textContent).toBe("Recommended");
    act(() => fireEvent.click(q("external-preset-grok") as HTMLElement));
    expect(wizardLaunch.value).toEqual({ presetId: "grok", displayName: "이서연's Grok Bot", handle: "seoyeon-grokbot", seedNumber: 1 });
  });

  it.each([
    ["뮤즈만", ["muse"]],
    ["닷츠만", ["dots"]],
    ["뮤즈와 닷츠", ["muse", "dots"]],
  ])("%s 찾은 맥은 아무것도 못 찾은 맥과 글자까지 같다(#8092)", async (_name, found) => {
    const rows = async (ids: string[]) => {
      probe.value = {
        desktop: true,
        ready: true,
        probes: ["muse", "dots", "grok"].map((id) => ({ id, bundlePresent: ids.includes(id), processRunning: ids.includes(id) })),
      };
      mount();
      await toPicker();
      const list = q("external-preset-picker")?.querySelector("ul");
      const seen = ["dots", "grok", "generic"].map((id) => {
        const row = q(`external-preset-${id}`);
        return [id, row?.getAttribute("data-recommended"), row?.getAttribute("data-state"), row?.textContent];
      });
      expect([...(list?.querySelectorAll("[data-testid]") ?? [])].map((row) => row.getAttribute("data-testid")).filter((id) => /^external-preset-[a-z]+$/.test(id ?? "")))
        .toEqual(seen.map(([id]) => `external-preset-${id}`));
      act(() => root?.unmount());
      document.body.innerHTML = "";
      return seen;
    };
    const none = await rows([]);
    expect(none[1]?.[1]).toBeNull();
    expect(await rows(found)).toEqual(none);
    // 그록봇이 함께 있으면 추천은 그대로 그록봇 하나다.
    expect((await rows([...found, "grok"])).map((row) => row[1])).toEqual([null, "true", null]);
  });

  it("데스크탑에서 앱을 못 찾았으면 추천도 못 찾았다는 말도 없이 이어갈 수 있다", async () => {
    probe.value = { desktop: true, ready: true, probes: [{ id: "grok", bundlePresent: false, processRunning: false }] };
    mount();
    await toPicker();
    expect(q("external-preset-grok")?.getAttribute("data-recommended")).toBeNull();
    expect(q("external-preset-grok")?.textContent).toBe("Grok Bot");
    expect(q("external-preset-grok")?.getAttribute("data-state")).toBe("available");
  });
});

// #6903 (ADR-0162 증보 11 OA1, 시안 12-11 2판 X-1 · X-2): 서버가 `oauthAvailable: true`를 알려 줄 때만 주소 연결 창이 선다.
describe("CreateAgentFlow 주소 연결 (#6903)", () => {
  const created = (createdAtMs: number) => ({
    connection: {
      id: "00000000-0000-4000-8000-000000000001",
      agentMemberId: "00000000-0000-4000-8000-000000000002",
      status: "pairing_pending", authMode: "oauth", audience: "/v1/mcp/agent-port",
      approvedChannelIds: [], approvedScopes: [], createdAtMs, updatedAtMs: createdAtMs,
      authorizationExpiresAtMs: createdAtMs + 900_000,
    },
    authorizationExpiresAtMs: createdAtMs + 900_000,
  } as Awaited<ReturnType<typeof createHostedOauthConnection>>);

  async function toOauth(available: unknown) {
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [], oauthAvailable: available });
    mount();
    await toPicker();
    expect(q("oauth-connect")).toBeNull();
    pick("generic");
  }

  function toName() {
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    act(() => {
      fireEvent.change(q("oauth-display-name") as HTMLElement, { target: { value: "Agent" } });
      fireEvent.change(q("oauth-handle") as HTMLElement, { target: { value: "agent" } });
    });
  }

  it("값이 참이 아니면 「그 밖」이 바로 연결 값 마법사다(주소 연결 줄도, 새 창도 없음)", async () => {
    for (const available of [undefined, false, "true"]) {
      await toOauth(available);
      expect(q("oauth-connect")).toBeNull();
      expect(q("fake-wizard")).not.toBeNull();
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  // #6952 (시안 2판 X-1b): 값을 읽는 동안 고르면 새 창이 읽는 중 장으로 서고, 읽은 값대로 바뀐다(#6917 M2의 잠금을 갈음).
  it("X-1b: 읽는 동안 고르면 고를 것 없는 방법 장이 서고 「계속」이 잠기며, 참이면 X-1a · 거짓이면 지금 흐름(X-1c)이다(#6952)", async () => {
    for (const available of [true, false]) {
      let answer: (value: unknown) => void = () => {};
      vi.mocked(listHostedConnections).mockReturnValue(new Promise((done) => (answer = done)));
      mount();
      await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
      act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
      // 읽는 동안에도 고르는 창은 서고, 닷츠는 거절이 아니라 읽는 중이라고 말한다(#8092).
      expect(q("external-preset-dots")?.getAttribute("aria-disabled")).toBe("true");
      expect(q("external-preset-dots")?.textContent).not.toContain("doesn’t accept");
      pick("generic");
      expect(q("external-preset-picker")).toBeNull();
      expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
      expect(q("oauth-method-reading")).not.toBeNull();
      // #7058: 낭독 글자는 걸음 이름이 아니라 「불러오는 중」(시안 X-1b)이다.
      expect(q("oauth-method-reading")?.textContent).toBe("Loading");
      expect(q("oauth-method")).toBeNull();
      expect(q("oauth-continue")?.getAttribute("aria-disabled")).toBe("true");
      act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
      expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
      expect(q("external-preset-picker")).toBeNull();
      await act(async () => answer({ connections: [], oauthAvailable: available }));
      await waitFor(() => expect(q("oauth-method-reading")).toBeNull());
      if (available) {
        expect((document.getElementById("oauth-method-address") as HTMLInputElement).checked).toBe(true);
        expect(q("oauth-continue")?.getAttribute("aria-disabled")).toBeNull();
      } else {
        await waitFor(() => expect(q("fake-wizard")).not.toBeNull());
        expect(q("oauth-connect")).toBeNull();
        expect(wizardLaunch.value?.presetId).toBe("generic");
      }
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  it("X-1d: 읽지 못하면 연결 값 줄 하나 + 안내 띠, 「계속」은 지금 흐름, 「다시 확인」이 되면 X-1a(#6952)", async () => {
    vi.mocked(listHostedConnections).mockRejectedValue(new ApiError(503, "HTTP 503"));
    mount();
    await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
    pick("generic");
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
    expect(q("oauth-method-check-failed")?.textContent).toContain("couldn’t check whether address connections are available");
    expect(document.getElementById("oauth-method-address")).toBeNull();
    // 먼저 골라 둔 「주소 연결」 줄이 없으니 남은 한 줄이 골라져 있다(「계속」이 제자리를 돌지 않는다).
    expect((document.getElementById("oauth-method-credential") as HTMLInputElement).checked).toBe(true);
    let recheck: (value: unknown) => void = () => {};
    vi.mocked(listHostedConnections).mockReturnValue(new Promise((done) => (recheck = done)));
    const again = q("oauth-method-check-failed")?.querySelector("button") as HTMLElement;
    again.focus();
    await act(async () => fireEvent.click(again));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    // 다시 확인하는 동안은 X-1d 그대로(띠와 단추가 남고 단추만 돈다).
    expect(q("oauth-method-check-failed")?.querySelector("button")).toBe(again);
    expect(again.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(again);
    await act(async () => recheck({ connections: [], oauthAvailable: true }));
    await waitFor(() => expect(document.getElementById("oauth-method-address")).not.toBeNull());
    expect(q("oauth-method-check-failed")).toBeNull();
    // 띠의 단추가 사라져도 초점은 body로 떨어지지 않고 장 제목으로 간다.
    expect(document.activeElement?.textContent).toBe("How do you want to connect?");
    expect((document.getElementById("oauth-method-address") as HTMLInputElement).checked).toBe(true);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    vi.mocked(listHostedConnections).mockRejectedValue(new ApiError(503, "HTTP 503"));
    mount();
    await waitFor(() => expect(listHostedConnections).toHaveBeenCalledWith(WS));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
    pick("generic");
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    expect(q("oauth-connect")).toBeNull();
    expect(q("fake-wizard")).not.toBeNull();
  });

  it("고르는 창은 목록 쿼리와 같은 캐시를 읽는다: 목록을 먼저 읽고 나중에 창을 열어도 목록 요청은 한 번뿐이다(#6952)", async () => {
    vi.mocked(listHostedConnections).mockClear();
    vi.mocked(listHostedConnections).mockResolvedValue({ connections: [], oauthAvailable: true });
    function ListConsumer() {
      const list = useQuery(hostedListQuery(WS));
      return createElement("span", { "data-testid": "list-consumer" }, String(list.data?.length ?? "-"));
    }
    // 앱 차례 그대로: 목록 화면이 먼저 읽고(시험 캐시는 staleTime 0 — 곧바로 낡음), 그 뒤에 고르는 창을 연다.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (open: boolean) =>
      createElement(QueryClientProvider, { client },
        createElement(SessionProvider, { value: session },
          createElement(ListConsumer),
          createElement(CreateAgentFlow, { open, onOpenChange: () => {}, mayCreate: true })));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(tree(false)));
    await waitFor(() => expect(q("list-consumer")?.textContent).toBe("0"));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    act(() => root!.render(tree(true)));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
    pick("generic");
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
    expect(document.getElementById("oauth-method-address")).not.toBeNull();
    await act(() => new Promise((done) => setTimeout(done, 10)));
    expect(listHostedConnections).toHaveBeenCalledTimes(1);
  });

  it("오프라인이라 값을 읽지 못하고 멈춰 있으면 잠그지 않고 지금 흐름으로 간다(#6917 M2)", () => {
    onlineManager.setOnline(false);
    try {
      mount();
      act(() => fireEvent.click(q("create-kind-external") as HTMLElement));
      pick("generic");
      expect(q("oauth-connect")).toBeNull();
      expect(q("fake-wizard")).not.toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("X-1: 방법은 주소 연결이 먼저 골라져 있고, 연결 값을 고르면 지금 흐름이 열린다", async () => {
    await toOauth(true);
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("method");
    expect((document.getElementById("oauth-method-address") as HTMLInputElement).checked).toBe(true);
    expect(q("oauth-method-address-tag")?.textContent).toBe("Recommended");
    expect(q("oauth-method-credential-tag")).toBeNull();
    expect(document.activeElement?.textContent).toBe("How do you want to connect?");
    expect(q("oauth-connect-counter")?.textContent).toBe("1 / 5 · Method");
    act(() => fireEvent.click(document.getElementById("oauth-method-credential") as HTMLElement));
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    expect(q("oauth-connect")).toBeNull();
    expect(wizardLaunch.value?.presetId).toBe("generic");
  });

  it("X-1 · X-2: 이름 검사는 지금 창 문장, 두 번 눌러도 한 번 만들고, 복사하면 주 단추가 넘어간다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    let resolve: (value: Awaited<ReturnType<typeof createHostedOauthConnection>>) => void = () => {};
    vi.mocked(createHostedOauthConnection).mockReturnValue(new Promise((done) => (resolve = done)));
    await toOauth(true);
    q("oauth-continue")?.focus();
    act(() => fireEvent.click(q("oauth-continue") as HTMLElement));
    expect(document.activeElement?.textContent).toBe("What should we call it?");
    act(() => fireEvent.click(q("oauth-submit") as HTMLElement));
    expect(document.body.textContent).toContain("에이전트가 뭐라고 불릴지 입력하세요.");
    expect(createHostedOauthConnection).not.toHaveBeenCalled();
    act(() => fireEvent.click(q("oauth-back") as HTMLElement));
    toName();
    await act(async () => {
      fireEvent.click(q("oauth-submit") as HTMLElement);
      fireEvent.click(q("oauth-submit") as HTMLElement);
    });
    expect(createHostedOauthConnection).toHaveBeenCalledTimes(1);
    expect(createHostedOauthConnection).toHaveBeenCalledWith(WS, { displayName: "Agent", handle: "agent" });
    expect(q("oauth-submit")?.getAttribute("aria-busy")).toBe("true");
    expect(q("oauth-back")?.getAttribute("aria-disabled")).toBe("true");
    q("oauth-submit")?.focus();
    await act(async () => resolve(created(Date.now())));
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("address");
    expect(document.activeElement?.textContent).toBe("Copy the address and paste it into that service");
    expect(q("oauth-address")?.textContent).toBe(`${window.location.origin}/v1/mcp/agent-port`);
    expect(q("oauth-due")?.textContent).toContain("After 15 minutes");
    expect(q("oauth-pasted")?.className).toContain("bg-control");
    await act(async () => fireEvent.click(q("oauth-copy") as HTMLElement));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/v1/mcp/agent-port`);
    expect(q("oauth-copy")?.textContent).toBe("Copied");
    expect(q("oauth-pasted")?.className).toContain("bg-primary");
    // #6917: 「붙여 넣었어요」 뒤에는 창을 닫지 않고 기다림 장(X-3)으로 잇는다.
    act(() => fireEvent.click(q("oauth-pasted") as HTMLElement));
    expect(q("oauth-connect")?.getAttribute("data-step")).toBe("waiting");
    expect(q("oauth-connect-counter")?.textContent).toBe("4 / 5 · Wait for approval");
  });

  it("만들기 실패: 이름은 남고, 거절 · 권한 · 일시 오류가 다른 문장으로, 오프라인이면 막힌다", async () => {
    await toOauth(true);
    toName();
    // #7058: 「주소 연결을 받지 않아요」는 서버가 hosted_oauth_disabled로 이름 붙인 400일 때만이다(#6958).
    for (const [error, retry, sentence] of [
      [new ApiError(400, "HTTP 400", "hosted_oauth_disabled"), false, "isn’t accepting address connections"],
      [new ApiError(400, "HTTP 400"), false, "이름이나 핸들을 서버가 거절했어요"],
      [new ApiError(403, "HTTP 403"), false, "관리자"],
      [new ApiError(503, "HTTP 503"), true, "잠시 뒤"],
    ] as const) {
      vi.mocked(createHostedOauthConnection).mockRejectedValueOnce(error);
      await act(async () => fireEvent.click(q("oauth-submit") as HTMLElement));
      const banner = await waitFor(() => {
        expect(q("oauth-create-failed")?.textContent).toContain(sentence);
        return q("oauth-create-failed");
      });
      expect(banner?.querySelector("button") !== null).toBe(retry);
      if (error.code === undefined) expect(banner?.textContent).not.toContain("isn’t accepting address connections");
      expect((q("oauth-display-name") as HTMLInputElement).value).toBe("Agent");
    }
    act(() => root?.unmount());
    offline.value = true;
    await toOauth(true);
    toName();
    expect(q("oauth-connect-offline")).not.toBeNull();
    expect(q("oauth-submit")?.getAttribute("aria-disabled")).toBe("true");
    vi.mocked(createHostedOauthConnection).mockClear();
    await act(async () => fireEvent.click(q("oauth-submit") as HTMLElement));
    expect(createHostedOauthConnection).not.toHaveBeenCalled();
  });
  it("주소 복사가 막히면 사전 문장 한 줄이 서고 단추는 「주소 복사」 그대로다(#6952)", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    vi.mocked(createHostedOauthConnection).mockResolvedValue(created(Date.now()));
    await toOauth(true);
    toName();
    await act(async () => fireEvent.click(q("oauth-submit") as HTMLElement));
    expect(q("oauth-copy-failed")).toBeNull();
    await act(async () => fireEvent.click(q("oauth-copy") as HTMLElement));
    expect(q("oauth-copy-failed")?.textContent).toBe("Couldn’t copy the address. Select the address text and copy it yourself.");
    expect(q("oauth-copy")?.textContent).toBe("Copy address");
  });

  // #8092: 문이 열린 서버에서는 닷츠도 고를 수 있다. 이름과 주소가 한 장이고 단추는 하나다: 주소를 복사하고, 연결을 만들고, ChatGPT를 연다.
  describe("닷츠", () => {
    const writeText = vi.fn();
    let opened: string[] = [];
    let restore: () => void = () => {};
    /** 맥의 브라우저인 척한다. `touch`가 있으면 아이패드다. */
    function machine(platform: string, touch = 0) {
      const spies = [
        vi.spyOn(navigator, "platform", "get").mockReturnValue(platform),
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"),
        vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
          opened.push(this.href);
        }),
      ];
      const held = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
      Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: touch });
      restore = () => {
        for (const spy of spies) spy.mockRestore();
        if (held) Object.defineProperty(navigator, "maxTouchPoints", held);
        else delete (navigator as unknown as Record<string, unknown>).maxTouchPoints;
      };
    }
    beforeEach(() => {
      opened = [];
      writeText.mockReset().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      vi.mocked(createHostedOauthConnection).mockReset().mockResolvedValue(created(Date.now()));
    });
    afterEach(() => {
      restore();
      restore = () => {};
    });

    async function toDots() {
      vi.mocked(listHostedConnections).mockResolvedValue({ connections: [], oauthAvailable: true });
      mount();
      await toPicker();
      expect(q("external-preset-dots")?.getAttribute("data-state")).toBe("available");
      pick("dots");
    }
    const start = () => act(async () => fireEvent.click(q("oauth-submit") as HTMLElement));
    const address = `${window.location.origin}/v1/mcp/agent-port`;
    const taken = new ApiError(409, "HTTP 409", "agent_handle_taken");

    it("고르면 방법을 묻지 않고, 채워진 이름과 주소가 한 장에 서며 아직 아무것도 만들지 않는다", async () => {
      await toDots();
      expect(q("fake-wizard")).toBeNull();
      expect(q("external-preset-picker")).toBeNull();
      expect((q("oauth-display-name") as HTMLInputElement).value).toBe("이서연's Dots");
      expect(q("oauth-connect")?.textContent).toContain("@seoyeon-dots");
      expect(q("oauth-address")?.textContent).toBe(address);
      expect(q("oauth-back")).toBeNull();
      expect(q("oauth-connect-counter")).toBeNull();
      expect(document.querySelectorAll("[data-testid=oauth-connect] .bg-primary")).toHaveLength(1);
      expect(createHostedOauthConnection).not.toHaveBeenCalled();
    });

    it("단추 하나가 주소를 복사하고 연결을 만든 뒤에 ChatGPT를 연다. 못 만들었으면 열지 않는다", async () => {
      machine("MacIntel");
      let resolve: (value: Awaited<ReturnType<typeof createHostedOauthConnection>>) => void = () => {};
      vi.mocked(createHostedOauthConnection).mockReturnValue(new Promise((done) => (resolve = done)));
      await toDots();
      await start();
      await start();
      expect(writeText.mock.calls).toEqual([[address]]);
      expect(createHostedOauthConnection).toHaveBeenCalledTimes(1);
      expect(opened).toEqual([]);
      await act(async () => resolve(created(Date.now())));
      expect(opened).toEqual(["codex://skills"]);
      // 앱이 안 열렸으면 그 자리에서 다시 연다.
      act(() => fireEvent.click(q("oauth-open-chatgpt") as HTMLElement));
      expect(opened).toHaveLength(2);
      act(() => root?.unmount());
      document.body.innerHTML = "";

      opened = [];
      vi.mocked(createHostedOauthConnection).mockReset().mockRejectedValue(new ApiError(503, "HTTP 503"));
      await toDots();
      await start();
      await waitFor(() => expect(q("oauth-create-failed")).not.toBeNull());
      expect(opened).toEqual([]);
      expect((q("oauth-display-name") as HTMLInputElement).value).toBe("이서연's Dots");
    });

    it("이름이 겹치면 번호를 올려 스스로 다시 묻고, 끝없이 묻지 않는다", async () => {
      vi.mocked(createHostedOauthConnection).mockReset().mockRejectedValueOnce(taken).mockResolvedValueOnce(created(Date.now()));
      await toDots();
      await start();
      await waitFor(() => expect(q("oauth-connect")?.getAttribute("data-step")).toBe("address"));
      expect(vi.mocked(createHostedOauthConnection).mock.calls.map((call) => call[1])).toEqual([
        { displayName: "이서연's Dots", handle: "seoyeon-dots" },
        { displayName: "이서연's Dots 2", handle: "seoyeon-dots-2" },
      ]);
      act(() => root?.unmount());
      document.body.innerHTML = "";

      vi.mocked(createHostedOauthConnection).mockReset().mockRejectedValue(taken);
      await toDots();
      await start();
      await waitFor(() => expect(q("oauth-create-failed")).not.toBeNull());
      expect(createHostedOauthConnection).toHaveBeenCalledTimes(6);
    });

    it("기다리는 장은 어디에 넣는지만 말하고 「붙여 넣었어요」가 없다. ChatGPT를 열 수 없는 기기면 복사만 하고 닫기다", async () => {
      for (const [name, touch, opens] of [["MacIntel", 0, true], ["MacIntel", 5, false], ["Win32", 0, false]] as const) {
        machine(name, touch);
        opened = [];
        await toDots();
        expect(q("oauth-submit")?.textContent).toBe(opens ? "Copy address and open ChatGPT" : "Copy address");
        await start();
        await waitFor(() => expect(q("oauth-copy")).not.toBeNull());
        expect(q("oauth-copy")?.textContent).toBe("Copied");
        expect(q("oauth-connect")?.textContent).toContain("In the ChatGPT app, add this address under Plugins\u00a0› Add");
        expect(q("oauth-connect")?.querySelector("ol")).toBeNull();
        expect(q("oauth-pasted")).toBeNull();
        expect(opened).toHaveLength(opens ? 1 : 0);
        expect(q("oauth-open-chatgpt") === null).toBe(!opens);
        expect(q("oauth-close") === null).toBe(opens);
        act(() => root?.unmount());
        document.body.innerHTML = "";
        restore();
      }
    });

    it("복사가 막혀도 연결은 만들어지고, 손으로 복사하라고 말한다", async () => {
      writeText.mockRejectedValue(new Error("denied"));
      await toDots();
      await start();
      await waitFor(() => expect(q("oauth-copy-failed")).not.toBeNull());
      expect(q("oauth-copy")?.textContent).toBe("Copy address");
    });
  });
});
