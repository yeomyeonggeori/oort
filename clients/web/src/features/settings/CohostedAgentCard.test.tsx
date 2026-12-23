// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { chooseListbox } from "@/design/ui/listboxTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { CohostedAgentCard } from "./CohostedAgentCard";

// #3883 짝 UI (ADR-0203 D3·Q2): 카드는 서버가 알 때만, 운영자에게만 보이고, 잠금 선언 전에는 체크리스트뿐이며,
// 선언 뒤에야 찾은 결과와 한 번 클릭이 나온다. 도구 잠금은 운영자의 선언이라고 늘 말한다.

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  settingsRequest: api.request,
}));

// DM 열기(POST /dms)는 코어 lib/api의 `request`를 탄다. 설정 요청과 따로 가로챈다.
const dm = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  openDirectMessage: dm.open,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const STATUS = {
  schema: "momo.cohosted_agent.status.v0",
  declaration: "ready",
  endpointLabel: "http://hermes.railway.internal:8642/v1",
  toolsLockAttested: false,
  connectable: false,
};
const PROBE = {
  schema: "momo.cohosted_agent.probe.v0",
  state: "ok",
  requestsSent: 3,
  modelCount: 1,
  toolsLockAttested: true,
  toolsets: { signal: "none_listed", proof: false },
  connectable: true,
};

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "a",
      refreshToken: "r",
      member: { id: "m", workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

const flags = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let queryClient: QueryClient;

function LocationProbe() {
  return createElement("output", { "data-testid": "probe-path" }, useLocation().pathname);
}

let ko: AppLocale;
/** `korean`은 사전 문장을 단정하는 시험만 켠다(공급자가 없으면 번들된 영어로 물러난다). */
function mount(offline = false, korean = false, variant: "default" | "overview" = "default"): HTMLElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient = client;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const page = createElement(
    QueryClientProvider,
    { client },
    createElement(
      MemoryRouter,
      null,
      createElement(
        SessionProvider,
        { value: sessionValue() },
        createElement(CohostedAgentCard, { offline, workspaceId: WS, variant }),
        createElement(LocationProbe)
      )
    )
  );
  act(() => {
    root?.render(korean ? createElement(LocaleProvider, { locale: ko, children: page }) : page);
  });
  return host;
}

const q = (id: string) => host?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
async function until(id: string): Promise<HTMLElement> {
  await waitFor(() => {
    if (!q(id)) throw new Error(id);
  });
  return q(id) as HTMLElement;
}
const calls = () => api.request.mock.calls.map((call) => `${(call[1] as RequestInit | undefined)?.method ?? "GET"} ${call[0]}`);

beforeEach(async () => {
  ko = await koreanLocale();
  flags.IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  api.request.mockReset();
  dm.open.mockReset();
  dm.open.mockResolvedValue({ channel: { id: "dm-1", kind: "dm", name: "Hermes" } });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("CohostedAgentCard", () => {
  // #5242: 서버가 답했는데 읽을 수 없거나 5xx이면 운영자에게 보이는 오류다. 옛 한 문장 배너는 원인을 말하는 한 줄이 됐다.
  it("서버가 오류로 답하면 제목 뒤에 이유가 붙은 한 줄이 서고, 다시 시도가 상태를 다시 읽는다", async () => {
    api.request.mockRejectedValue(new ApiError(500, "boom", "internal"));
    mount(false, true);
    const note = await until("ai-cohosted-error");
    expect(note.getAttribute("role")).toBe("alert");
    expect(note.textContent).toContain("같은 서버의 Hermes 상태를 불러오지 못했어요. 문제가 생겼어요.");
    expect(note.textContent).not.toMatch(/\d{3}/);
    const reads = api.request.mock.calls.length;
    await act(async () => {
      note.querySelector("button")?.click();
    });
    await waitFor(() => expect(api.request.mock.calls.length).toBeGreaterThan(reads));
    expect(note.className.split(/\s+/)).toContain("border-b");
  });

  it("개요 머리 카드(variant=overview) 오류 안내는 카드 안 여백과 아래 구분선 없이 정렬된다", async () => {
    api.request.mockRejectedValue(new ApiError(500, "boom", "internal"));
    mount(false, true, "overview");
    const note = await until("ai-cohosted-error");
    const card = q("ai-cohosted");
    expect(card?.getAttribute("role")).toBe("group");
    expect(card?.getAttribute("aria-labelledby")).toBe("ai-cohosted-title");
    const classes = note.className.split(/\s+/);
    expect(classes).toContain("px-0");
    expect(classes).toContain("py-0");
    expect(classes).not.toContain("px-4");
    expect(classes).not.toContain("border-b");
  });

  it("draws nothing for a stranger, an old server or an undeclared instance, and never probes", async () => {
    for (const outcome of [
      () => Promise.reject(new ApiError(403, "no")),
      () => Promise.reject(new ApiError(404, "no")),
      () => Promise.resolve({ ...STATUS, declaration: "not_declared" }),
    ]) {
      api.request.mockReset();
      api.request.mockImplementation(outcome);
      const el = mount();
      await waitFor(() => expect(api.request).toHaveBeenCalled());
      await act(async () => undefined);
      expect(el.querySelector("[data-testid='ai-cohosted']")).toBeNull();
      expect(calls().every((call) => call.startsWith("GET"))).toBe(true);
      act(() => root?.unmount());
      el.remove();
      root = null;
    }
  });

  it("before the operator attests, shows the checklist only and sends no probe or connect", async () => {
    api.request.mockResolvedValue(STATUS);
    mount();
    const row = await until("ai-cohosted-checklist-row");
    expect(row.textContent).toContain("체크리스트");
    expect(q("ai-cohosted-connect")).toBeNull();
    expect(q("ai-cohosted-found")).toBeNull();
    expect(row.textContent).not.toContain("연결할까요");
    expect(calls()).toEqual([`GET /v1/workspaces/${WS}/cohosted-agent`]);
    expect(q("ai-cohosted-checklist")?.getAttribute("href")).toContain("SELF_HOST_AGENT");
  });

  it("after attestation it finds the agent and connects with one click, saying the lock is the operator's own word", async () => {
    api.request.mockImplementation((path: string) => {
      if (path.endsWith("/probe")) return Promise.resolve(PROBE);
      if (path.endsWith("/connect")) {
        return Promise.resolve({ schema: "momo.cohosted_agent.connect.v0", agentId: "a1", displayName: "Hermes", handle: "hermes" });
      }
      return Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: true });
    });
    mount();
    const found = await until("ai-cohosted-found");
    expect(found.textContent).toContain("찾았어요. 연결하면 Hermes 에이전트가 생겨요.");
    expect(q("ai-cohosted-attest-note")?.textContent).toContain("운영자님이 서버에 직접 선언한 값");
    expect(q("ai-cohosted-attest-note")?.textContent).toContain("확인한 것이 아니에요");
    const probeBody = api.request.mock.calls.find((call) => String(call[0]).endsWith("/probe"))?.[1] as RequestInit;
    expect(JSON.parse(String(probeBody.body))).toEqual({ checkToolsets: true });

    api.request.mockImplementation((path: string) => {
      if (path.endsWith("/connect")) {
        return Promise.resolve({ schema: "momo.cohosted_agent.connect.v0", agentId: "a1", displayName: "Hermes", handle: "hermes" });
      }
      return Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: false, connectedAgentId: "a1" });
    });
    await act(async () => q("ai-cohosted-connect")?.click());
    const done = await until("ai-cohosted-connected");
    expect(done.textContent).toContain("Hermes 연결됨");
    expect(q("ai-cohosted-open-agent")?.getAttribute("href")).toBe("/agents?agent=a1");
    expect(calls().filter((call) => call.startsWith("POST") && call.endsWith("/connect"))).toHaveLength(1);
  });

  it("a toolsets caution is a warning, not a block, and the 'none listed' line says it proves nothing", async () => {
    api.request.mockImplementation((path: string) =>
      path.endsWith("/probe")
        ? Promise.resolve({ ...PROBE, toolsets: { signal: "dangerous_listed", listed: ["terminal"], proof: false } })
        : Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: true })
    );
    mount(false, true);
    const warn = await until("ai-cohosted-toolsets-warn");
    // 목록에 있다는 사실만 말한다. 켜져 있다고 말하지 않는다(#8153): 꺼진 도구도 이 신호에 든다.
    expect(warn.textContent).toBe("Hermes의 도구 목록에 있어요: 터미널. 꺼져 있는지 확인해 주세요.");
    expect(q("ai-cohosted-connect")?.hasAttribute("disabled")).toBe(false);
  });

  it("says what to do next when the agent does not answer, and offers to look again", async () => {
    api.request.mockImplementation((path: string) =>
      path.endsWith("/probe")
        ? Promise.resolve({ ...PROBE, state: "unreachable", connectable: false })
        : Promise.resolve({ ...STATUS, toolsLockAttested: true })
    );
    mount();
    const row = await until("ai-cohosted-not-found");
    expect(row.textContent).toContain("HERMES_BASE_URL");
    expect(row.textContent).toContain("다시 찾기");
    expect(q("ai-cohosted-connect")).toBeNull();
  });

  it("shows the server's refusal in context when connect fails", async () => {
    api.request.mockImplementation((path: string) => {
      if (path.endsWith("/connect")) return Promise.reject(new ApiError(409, "x", "cohosted_agent_not_reachable"));
      if (path.endsWith("/probe")) return Promise.resolve(PROBE);
      return Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: true });
    });
    mount();
    await until("ai-cohosted-found");
    await act(async () => q("ai-cohosted-connect")?.click());
    const banner = await until("ai-cohosted-connect-error");
    expect(banner.textContent).toContain("지금 답하지 않아");
  });

  it("does not probe while offline", async () => {
    api.request.mockResolvedValue({ ...STATUS, toolsLockAttested: true });
    mount(true);
    await until("ai-cohosted-offline");
    expect(calls().some((call) => call.endsWith("/probe"))).toBe(false);
  });

  describe("연결 성공 알림과 대화 (#4141)", () => {
    const attested = (connected: boolean) => (path: string) => {
      if (path.endsWith("/probe")) return Promise.resolve(PROBE);
      if (path.endsWith("/connect")) {
        return Promise.resolve({ schema: "momo.cohosted_agent.connect.v0", agentId: "a1", displayName: "Hermes", handle: "hermes" });
      }
      return Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: !connected, ...(connected ? { connectedAgentId: "a1" } : {}) });
    };
    const flipToConnected = () => {
      api.request.mockImplementation(attested(true));
    };
    const noticeText = () => q("ai-cohosted-connected-notice")?.textContent ?? "";
    const path = () => q("probe-path")?.textContent;

    it("카드 단추로 연결하면 「Hermes를 연결했어요」가 뜨고 카드가 연결됨으로 바뀌고 DM이 만들어진다", async () => {
      api.request.mockImplementation(attested(false));
      mount();
      await until("ai-cohosted-found");
      expect(q("ai-cohosted-connected-notice")).toBeNull();
      flipToConnected();
      await act(async () => q("ai-cohosted-connect")?.click());
      await until("ai-cohosted-connected");
      expect(noticeText()).toContain("Hermes를 연결했어요");
      expect(q("ai-cohosted-connected")?.textContent).toContain("Hermes 연결됨");
      expect(q("ai-cohosted-found")).toBeNull();
      await waitFor(() => expect(dm.open).toHaveBeenCalledWith(WS, "a1"));
      // 만들기만 하고 가지는 않는다: 사이드바에 보이면 충분하다.
      expect(path()).toBe("/");
    });

    it("알림의 「대화 열기」는 그 DM으로 간다", async () => {
      api.request.mockImplementation(attested(false));
      mount();
      await until("ai-cohosted-found");
      flipToConnected();
      await act(async () => q("ai-cohosted-connect")?.click());
      await until("ai-cohosted-connected-notice");
      await act(async () => q("ai-cohosted-notice-open-dm")?.click());
      await waitFor(() => expect(path()).toBe("/c/dm-1"));
    });

    it("처음 한 번 창에서 연결해도 같은 알림이 뜬다", async () => {
      api.request.mockImplementation(attested(false));
      mount();
      await waitFor(() => expect(document.querySelector("[data-testid='ai-cohosted-prompt']")).not.toBeNull());
      flipToConnected();
      await act(async () => document.querySelector<HTMLElement>("[data-testid='ai-cohosted-prompt-connect']")?.click());
      await until("ai-cohosted-connected-notice");
      expect(noticeText()).toContain("Hermes를 연결했어요");
      await waitFor(() => expect(dm.open).toHaveBeenCalledWith(WS, "a1"));
    });

    it("연결에 실패하면 알림도 DM도 없다", async () => {
      api.request.mockImplementation((p: string) => {
        if (p.endsWith("/connect")) return Promise.reject(new ApiError(409, "x", "cohosted_agent_not_reachable"));
        return attested(false)(p);
      });
      mount();
      await until("ai-cohosted-found");
      await act(async () => q("ai-cohosted-connect")?.click());
      await until("ai-cohosted-connect-error");
      expect(q("ai-cohosted-connected-notice")).toBeNull();
      expect(dm.open).not.toHaveBeenCalled();
    });

    it("이미 연결된 상태면 연결됨 줄의 「대화 열기」가 DM을 열어 간다 (알림은 없다)", async () => {
      api.request.mockImplementation(attested(true));
      mount();
      await until("ai-cohosted-connected");
      expect(q("ai-cohosted-connected-notice")).toBeNull();
      expect(dm.open).not.toHaveBeenCalled();
      await act(async () => q("ai-cohosted-open-dm")?.click());
      await waitFor(() => expect(path()).toBe("/c/dm-1"));
      expect(dm.open).toHaveBeenCalledWith(WS, "a1");
    });

    it("DM을 못 열면 그 자리에 문장으로 말하고 이동하지 않는다", async () => {
      dm.open.mockRejectedValue(new ApiError(403, "no"));
      api.request.mockImplementation(attested(true));
      mount(false, true);
      await until("ai-cohosted-connected");
      await act(async () => q("ai-cohosted-open-dm")?.click());
      const banner = await until("ai-cohosted-dm-error");
      expect(banner.textContent).toContain("다이렉트 메시지를 열 권한");
      expect(path()).toBe("/");
    });
  });

  describe("모델 구획 (#4145)", () => {
    const MODELS = {
      schema: "momo.cohosted_agent.models.v0",
      agentId: "a1",
      pinned: true,
      current: { provider: "anthropic", model: "claude-sonnet-5-5" },
      providers: [{ provider: "anthropic", models: [{ id: "claude-sonnet-5-5", featured: true, current: true }] }],
    };
    const serve = (connected: boolean, models: unknown = MODELS) => (path: string, init?: RequestInit) => {
      if (path.endsWith("/models")) return typeof models === "function" ? (models as () => Promise<unknown>)() : Promise.resolve(models);
      if (path.endsWith("/probe")) return Promise.resolve(PROBE);
      if (path.endsWith("/connect")) {
        return Promise.resolve({ schema: "momo.cohosted_agent.connect.v0", agentId: "a1", displayName: "Hermes", handle: "hermes" });
      }
      void init;
      return Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: !connected, ...(connected ? { connectedAgentId: "a1" } : {}) });
    };

    // 처음 한 번 창(#4113)이 초점을 잡고 있으면 초점 시험이 흐려진다: 먼저 닫는다.
    const closePrompt = async () => {
      await waitFor(() => expect(document.querySelector("[data-testid='ai-cohosted-prompt']")).not.toBeNull());
      await act(async () => document.querySelector<HTMLElement>("[data-testid='ai-cohosted-prompt-later']")?.click());
      await waitFor(() => expect(document.querySelector("[data-testid='ai-cohosted-prompt']")).toBeNull());
    };

    it("연결된 카드는 지금 답하는 모델을 말하고, 연결 전에는 모델을 읽지도 않는다", async () => {
      api.request.mockImplementation(serve(false));
      mount();
      await until("ai-cohosted-found");
      expect(calls().some((c) => c.endsWith("/models"))).toBe(false);
      act(() => root?.unmount());
      host?.remove();
      api.request.mockImplementation(serve(true));
      mount();
      const now = await until("ai-cohosted-model-select");
      expect(now.textContent).toBe("Claude Sonnet 5.5 · Anthropic");
    });

    it("연결 직후에는 「Hermes를 연결했어요」 다음에 「어떤 모델로 쓸까요?」를 묻고 초점이 그 구획으로 간다", async () => {
      api.request.mockImplementation(serve(false));
      mount();
      await until("ai-cohosted-found");
      await closePrompt();
      api.request.mockImplementation(serve(true));
      await act(async () => q("ai-cohosted-connect")?.click());
      await until("ai-cohosted-connected-notice");
      await until("ai-cohosted-model-select");
      expect(q("ai-cohosted-model")?.querySelector("h4")?.textContent).toBe("어떤 모델로 쓸까요?");
      expect(document.activeElement).toBe(q("ai-cohosted-model-anchor"));
    });

    it("이미 연결된 채 열면 묻지 않고 제목은 「모델」이다", async () => {
      api.request.mockImplementation(serve(true));
      mount();
      await until("ai-cohosted-model-select");
      expect(q("ai-cohosted-model")?.querySelector("h4")?.textContent).toBe("모델");
    });

    it("모델 구획이 보이지 않는 서버(403)에서는 연결 직후 초점이 연결됨 줄로 간다", async () => {
      const gone = () => Promise.reject(new ApiError(403, "no"));
      api.request.mockImplementation(serve(false, gone));
      mount();
      await until("ai-cohosted-found");
      await closePrompt();
      api.request.mockImplementation(serve(true, gone));
      await act(async () => q("ai-cohosted-connect")?.click());
      await until("ai-cohosted-connected");
      await waitFor(() => expect(document.activeElement).toBe(q("ai-cohosted-connected")));
      expect(q("ai-cohosted-model")).toBeNull();
    });

    it("모델 목록이 말한 로그인된 구독은 로그인 구획에서 명령 없이 접힌다", async () => {
      api.request.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path.includes("/model-login")) throw new ApiError(409, "off", "login_relay_off");
        const answer = await serve(true)(path, init);
        return path.endsWith("/cohosted-agent")
          ? { ...(answer as object), environment: { platform: "railway", loginRelay: "off" } }
          : answer;
      });
      mount();
      await until("model-login-shell");
      await until("ai-cohosted-model-select");
      await waitFor(() => expect(q("model-login-in-anthropic")).not.toBeNull());
      const shell = q("model-login-shell");
      expect(shell?.textContent).not.toContain("hermes auth add anthropic");
      expect(shell?.textContent).toContain("hermes auth add openai-codex");
    });
  });

  describe("개요의 첫 걸음 (#8153)", () => {
    const CODEX = [{ provider: "openai-codex", models: [{ id: "gpt-5.5", featured: true, current: false }] }];
    const CLAUDE = [{ provider: "anthropic", models: [{ id: "claude-sonnet-5-5", featured: true, current: true }] }];
    /** 상태가 있는 가짜 서버: 로그인 → 목록 → 모델 고르기. 실제 로그인은 하지 않는다. */
    function server(state: {
      providers: unknown[];
      current: { provider: string; model: string } | null;
      connected?: string[];
      /** 로그인이 끝나도 Hermes가 새 로그인을 아직 읽지 않은 서버. */
      lag?: boolean;
      platform?: string;
    }) {
      return (path: string, init?: RequestInit): Promise<unknown> => {
        const method = init?.method ?? "GET";
        if (path.endsWith("/model") && method === "PUT") {
          state.current = JSON.parse(String(init?.body));
          return Promise.resolve({ schema: "momo.cohosted_agent.model.v0", current: state.current });
        }
        if (path.endsWith("/models")) {
          return Promise.resolve({
            schema: "momo.cohosted_agent.models.v0",
            agentId: "a1",
            pinned: false,
            current: state.current,
            providers: state.providers,
          });
        }
        if (path.endsWith("/model-login") && method === "POST") {
          return Promise.resolve({
            schema: "momo.login_relay.start.v0",
            loginId: "login_steps_0123456789",
            mode: "device",
            url: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
            expiresAt: Math.floor(Date.now() / 1000) + 900,
          });
        }
        if (path.endsWith("/login_steps_0123456789")) {
          state.connected = ["openai-codex"];
          if (!state.lag) state.providers = CODEX;
          return Promise.resolve({ schema: "momo.login_relay.status.v0", status: "done" });
        }
        if (path.endsWith("/model-login")) {
          return Promise.resolve({
            schema: "momo.login_relay.targets.v0",
            targets: ["openai-codex", "anthropic"].map((target) => ({
              target,
              connected: state.connected?.includes(target) ?? false,
            })),
          });
        }
        return Promise.resolve({
          ...STATUS,
          toolsLockAttested: true,
          connectedAgentId: "a1",
          environment: { platform: state.platform ?? "compose", loginRelay: "on" },
        });
      };
    }
    const step = (name: string) => q(`ai-cohosted-step-${name}`);
    const steps = () =>
      ["login", "model", "talk"].map((name) => step(name)?.getAttribute("data-done") === "yes" ? "done" : step(name)?.getAttribute("data-state"));

    it("로그인 전: 걸음이 한눈에 서고 로그인 단추가 그 자리에 있다", async () => {
      api.request.mockImplementation(server({ providers: [], current: { provider: "anthropic", model: "claude-sonnet-5-5" } }));
      mount(false, true, "overview");
      await until("model-login-start-openai-codex");
      expect(steps()).toEqual(["now", "later", "later"]);
      expect(step("login")?.getAttribute("aria-current")).toBe("step");
      expect(q("ai-cohosted-status-chip")?.textContent).toBe("로그인 필요");
      expect(q("ai-cohosted-steps")?.textContent).not.toMatch(/모델 인증|아래에서 로그인|API 키|oort에는/);
      // 아직 할 수 없는 걸음은 단추가 없다.
      expect(q("ai-cohosted-open-dm")).toBeNull();
    });

    it("로그인이 끝나 모델 목록이 다시 와도 걸음이 남고 초점이 사라지지 않는다. 모델을 고르면 말 걸기가 열린다", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        // Hermes의 처음 모델은 로그인하지 않은 서비스다: 목록이 와도 고르기 전에는 답할 수 없다(ADR-0203 L5).
        api.request.mockImplementation(server({ providers: [], current: { provider: "anthropic", model: "claude-sonnet-5-5" } }));
        mount(false, true, "overview");
        const start = await until("model-login-start-openai-codex");
        await act(async () => start.click());
        await until("login-device-code");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4100);
        });
        await until("ai-cohosted-model-select");
        expect(steps()).toEqual(["done", "now", "later"]);
        expect(q("login-device-code")).toBeNull();
        expect(q("model-login-result")?.textContent).toBe("로그인됨");
        expect(document.activeElement).toBe(q("model-login-result"));
        expect(q("ai-cohosted-model-select")?.textContent).toBe("모델 고르기");
        chooseListbox(q("ai-cohosted-model-select"), "openai-codex\u0000gpt-5.5");
        await until("ai-cohosted-open-dm");
        expect(steps()).toEqual(["done", "done", "now"]);
        await act(async () => q("ai-cohosted-open-dm")?.click());
        await waitFor(() => expect(q("probe-path")?.textContent).toBe("/c/dm-1"));
      } finally {
        vi.useRealTimers();
      }
    });

    it("로그인은 됐는데 Hermes가 아직 읽지 않았으면 다시 시작하라고 말하고 다시 불러온다", async () => {
      const state = { providers: [] as unknown[], current: null, connected: ["openai-codex"], lag: true };
      api.request.mockImplementation(server(state));
      mount(false, true, "overview");
      const reload = await until("ai-cohosted-step-model-reload");
      expect(steps()).toEqual(["done", "now", "later"]);
      expect(step("model")?.textContent).toContain("Hermes를 다시 시작한 뒤");
      expect(q("ai-cohosted-status-chip")?.textContent).toBe("연결됨");
      state.providers = CODEX;
      await act(async () => reload.click());
      await until("ai-cohosted-model-select");
    });

    it("이미 다 된 Hermes를 열면 걸음 없이 모델과 「대화 열기」가 선다", async () => {
      api.request.mockImplementation(server({ providers: CLAUDE, current: { provider: "anthropic", model: "claude-sonnet-5-5" } }));
      mount(false, true, "overview");
      await until("ai-cohosted-model-select");
      expect(q("ai-cohosted-steps")).toBeNull();
      expect(q("ai-cohosted-open-dm")).not.toBeNull();
      // 이모티콘 보관함이 없는 화면이고 그림을 못 만드는 구독이다: 막다른 단추를 세우지 않는다.
      expect(q("ai-cohosted-make")).toBeNull();
    });

    it("모델 목록을 못 읽어도 로그인 단추가 서고, 모르는 동안 「연결됨」이라고 하지 않는다 (#8182)", async () => {
      const answer = server({ providers: [], current: null });
      let models: "fail" | "ok" = "fail";
      api.request.mockImplementation((path: string, init?: RequestInit) =>
        path.endsWith("/models") && models === "fail"
          ? Promise.reject(new ApiError(502, "busy", "cohosted_models_unavailable"))
          : answer(path, init)
      );
      mount(false, true, "overview");
      await until("model-login-start-openai-codex");
      await waitFor(() => expect(q("ai-cohosted-status-chip")?.textContent).toBe("로그인 필요"));
      const error = await until("ai-cohosted-model-error");
      expect(error.textContent).toContain("모델 목록을 주지 않았어요");
      // 「대화 열기」도 그대로다: 못 읽은 것은 목록뿐이다.
      expect(q("ai-cohosted-open-dm")).not.toBeNull();
      models = "ok";
      await act(async () => error.querySelector("button")?.click());
      await waitFor(() => expect(q("ai-cohosted-model-error")).toBeNull());
      expect(q("model-login-start-openai-codex")).not.toBeNull();
    });

    it("모델 목록이 답하지 않고 늦기만 해도 3초 뒤에는 로그인 단추가 선다 (#8182)", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
      try {
        const answer = server({ providers: [], current: null });
        api.request.mockImplementation((path: string, init?: RequestInit) =>
          path.endsWith("/models") ? new Promise(() => undefined) : answer(path, init)
        );
        mount(false, true, "overview");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(q("ai-cohosted-status-chip")?.textContent).toBe("확인 중");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(q("model-login-start-openai-codex")).not.toBeNull();
        expect(q("ai-cohosted-status-chip")?.textContent).toBe("로그인 필요");
      } finally {
        vi.useRealTimers();
      }
    });

    it("한 번 보인 뒤에는 어느 읽기가 늦거나 실패해도 로그인 단추를 치우지 않는다 (#8182)", async () => {
      const answer = server({ providers: [], current: null });
      let down = false;
      api.request.mockImplementation((path: string, init?: RequestInit) =>
        down ? Promise.reject(new TypeError("Failed to fetch")) : answer(path, init)
      );
      mount(false, true, "overview");
      const button = await until("model-login-start-openai-codex");
      down = true;
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      await until("model-login-error");
      expect(q("model-login-start-openai-codex")).toBe(button);
      expect(q("ai-cohosted-status-chip")?.textContent).toBe("로그인 필요");
    });

    it("로그인 상태도 목록도 못 읽으면 모른다고 말한다 (#8182)", async () => {
      const answer = server({ providers: [], current: null });
      api.request.mockImplementation((path: string, init?: RequestInit) =>
        /\/(models|model-login)$/.test(path) ? Promise.reject(new TypeError("Failed to fetch")) : answer(path, init)
      );
      mount(false, true, "overview");
      await until("model-login-start-openai-codex");
      expect(q("ai-cohosted-status-chip")?.textContent).toBe("로그인 확인 못 함");
    });

    it("대화 기록을 지우는 곳은 서버가 말한 배포 자리로만 말한다", async () => {
      for (const [platform, railway] of [["compose", false], ["railway", true]] as const) {
        api.request.mockImplementation(server({ providers: CLAUDE, current: { provider: "anthropic", model: "claude-sonnet-5-5" }, platform }));
        mount(false, true);
        const row = await until("ai-cohosted-connected");
        expect(row.textContent).toContain("Hermes의 대화 기록은 Hermes 쪽에 남아요.");
        expect(/railway/i.test(row.textContent ?? "")).toBe(railway);
        act(() => root?.unmount());
        host?.remove();
        root = null;
      }
    });
  });

  describe("first-time prompt (#4113)", () => {
    const attested = (path: string, probe: object = PROBE) =>
      path.endsWith("/probe") ? Promise.resolve(probe) : Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: true });
    const promptEl = () => document.querySelector<HTMLElement>("[data-testid='ai-cohosted-prompt']");
    const press = async (id: string) => act(async () => document.querySelector<HTMLElement>(`[data-testid='${id}']`)?.click());

    it("asks once, then stays quiet after 'later' on a fresh mount; the card stays", async () => {
      api.request.mockImplementation((path: string) => attested(path));
      mount(false, true);
      await waitFor(() => expect(promptEl()).not.toBeNull());
      expect(promptEl()?.textContent).toContain("같은 서버에서 Hermes를 찾았어요. 연결할까요?");
      expect(promptEl()?.textContent).toContain("개요");
      expect(promptEl()?.textContent).toContain("모델과 키");
      expect(promptEl()?.textContent).not.toContain("맨 위에서");
      await press("ai-cohosted-prompt-later");
      await waitFor(() => expect(promptEl()).toBeNull());
      expect(calls().some((c) => c.startsWith("POST") && c.endsWith("/connect"))).toBe(false);
      act(() => root?.unmount());
      host?.remove();
      mount(false, true);
      await until("ai-cohosted-found");
      await act(async () => undefined);
      expect(promptEl()).toBeNull();
    });

    it("explains the new Overview and Models and keys placement in English locale too (#6554)", async () => {
      api.request.mockImplementation((path: string) => attested(path));
      mount(false, false);
      await waitFor(() => expect(promptEl()).not.toBeNull());
      expect(promptEl()?.textContent).toContain("Overview or Models and keys");
    });

    it("does not ask again after Esc, and asks again for another Hermes address", async () => {
      api.request.mockImplementation((path: string) => attested(path));
      mount();
      await waitFor(() => expect(promptEl()).not.toBeNull());
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await waitFor(() => expect(promptEl()).toBeNull());
      act(() => root?.unmount());
      host?.remove();
      mount();
      await until("ai-cohosted-found");
      expect(promptEl()).toBeNull();
      // 다른 Hermes 주소는 새 후보다.
      act(() => root?.unmount());
      host?.remove();
      api.request.mockImplementation((path: string) =>
        path.endsWith("/probe")
          ? Promise.resolve(PROBE)
          : Promise.resolve({ ...STATUS, toolsLockAttested: true, connectable: true, endpointLabel: "http://other:8642/v1" })
      );
      mount();
      await waitFor(() => expect(promptEl()).not.toBeNull());
    });

    it("connects from the prompt with one POST", async () => {
      api.request.mockImplementation((path: string) =>
        path.endsWith("/connect")
          ? Promise.resolve({ schema: "momo.cohosted_agent.connect.v0", agentId: "a1", displayName: "Hermes", handle: "hermes" })
          : attested(path)
      );
      mount();
      await waitFor(() => expect(promptEl()).not.toBeNull());
      await press("ai-cohosted-prompt-connect");
      await waitFor(() => expect(calls().filter((c) => c.startsWith("POST") && c.endsWith("/connect"))).toHaveLength(1));
      expect(promptEl()).toBeNull();
    });

    it("never asks when already connected, not connectable, unreachable, dangerous signal, offline or before attestation", async () => {
      const cases: Array<[string, (path: string) => Promise<unknown>, boolean]> = [
        ["connected", (p) => (p.endsWith("/probe") ? Promise.resolve(PROBE) : Promise.resolve({ ...STATUS, toolsLockAttested: true, connectedAgentId: "a1" })), false],
        ["not connectable", (p) => attested(p, { ...PROBE, connectable: false }), false],
        ["unreachable", (p) => attested(p, { ...PROBE, state: "unreachable", connectable: false }), false],
        ["dangerous signal", (p) => attested(p, { ...PROBE, toolsets: { signal: "dangerous_listed", listed: ["terminal"], proof: false } }), false],
        ["not attested", () => Promise.resolve(STATUS), false],
        ["offline", (p) => attested(p), true],
      ];
      for (const [name, impl, offline] of cases) {
        window.localStorage.clear();
        api.request.mockReset();
        api.request.mockImplementation(impl);
        mount(offline);
        await waitFor(() => expect(api.request).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 30));
        await act(async () => undefined);
        expect(promptEl(), name).toBeNull();
        act(() => root?.unmount());
        host?.remove();
        root = null;
      }
    });

    it("keeps the caution line to a real dangerous signal and folds the explanatory sentences under 자세히", async () => {
      api.request.mockImplementation((path: string) => attested(path));
      mount(false, true);
      await until("ai-cohosted-found");
      expect(q("ai-cohosted-toolsets-warn")).toBeNull();
      const more = q("ai-cohosted-more") as HTMLDetailsElement;
      expect(more.open).toBe(false);
      expect(more.textContent).toContain("자세히");
      expect(more.textContent).toContain("Hermes의 대화 기록");
      expect((q("ai-cohosted-found")?.textContent ?? "").replace(more.textContent ?? "", "")).not.toContain("평소처럼 채널에 초대해");
      expect(more.querySelector("summary")?.textContent).toBe("자세히");
    });
  });
});
