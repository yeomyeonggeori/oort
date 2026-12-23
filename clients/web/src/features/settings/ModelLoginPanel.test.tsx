// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import type { HostPlatform } from "@momo/core/features/settings/cohostedAgent";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { CohostedModelLogin, ModelLoginPanel } from "./ModelLoginPanel";

// #4080 (ADR-0203 증보 2026-10-19 L4, ADR-0004 증보 7): 구독 로그인 화면. 붙여넣은 값과 기기 코드는 한 번 지나가고
// 상태·캐시·저장소·로그·화면에 남지 않는다. 운영자가 아니면 아무것도 그리지 않는다. 중계가 꺼져 있으면 셸 명령이다.

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  settingsRequest: api.request,
}));

const WS = "00000000-0000-7000-8000-000000000001";
const AGENT = "00000000-0000-7000-8000-0000000000aa";
const PASTE = "MARKER-PASTE-7f3a#MARKER-STATE-91c";
const CODE = "MARKER-CODE-5d2e";

const TARGETS = {
  schema: "momo.login_relay.targets.v0",
  targets: [
    { target: "openai-codex", connected: false },
    { target: "anthropic", connected: false },
  ],
};
const codexStart = {
  schema: "momo.login_relay.start.v0",
  loginId: "login_codex_0123456789",
  mode: "device",
  url: "https://auth.openai.com/codex/device",
  userCode: CODE,
  expiresAt: Math.floor(Date.now() / 1000) + 900,
};
const claudeStart = {
  schema: "momo.login_relay.start.v0",
  loginId: "login_claude_0123456789",
  mode: "paste",
  url: "https://claude.ai/oauth/authorize?code=true",
  expiresAt: Math.floor(Date.now() / 1000) + 300,
};
const status = (word: string, reason?: string) => ({
  schema: "momo.login_relay.status.v0",
  status: word,
  ...(reason ? { reason } : {}),
});

const flags = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient;

let ko: AppLocale;
/** 화면 문장은 사전에 있다: 한국어로 단정하려면 공급자를 씌운다(없으면 번들된 영어로 물러난다). */
const korean = (page: React.ReactElement) => createElement(LocaleProvider, { locale: ko, children: page });

interface MountOptions {
  platform?: HostPlatform;
  embedded?: boolean;
  onLogin?: (seen: boolean) => void;
}

function mount(
  offline = false,
  loggedIn: ReadonlySet<string> | null = null,
  { platform = "railway", embedded = false, onLogin }: MountOptions = {}
): HTMLElement {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      korean(
        createElement(
          QueryClientProvider,
          { client },
          createElement(ModelLoginPanel, { workspaceId: WS, agentId: AGENT, offline, loggedIn, platform, embedded, onLogin })
        )
      )
    );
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
const click = (el: HTMLElement) => act(() => el.click());
const calls = () =>
  api.request.mock.calls.map((call) => `${(call[1] as RequestInit | undefined)?.method ?? "GET"} ${call[0]}`);

const spies: Array<ReturnType<typeof vi.spyOn>> = [];
beforeEach(async () => {
  ko = await koreanLocale();
  flags.IS_REACT_ACT_ENVIRONMENT = true;
  api.request.mockReset();
  window.localStorage.clear();
  window.sessionStorage.clear();
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    spies.push(vi.spyOn(console, method).mockImplementation(() => undefined));
  }
});
afterEach(async () => {
  vi.useRealTimers();
  act(() => root?.unmount());
  // 언마운트가 미룬 취소(한 틱 뒤)를 이 시험 안에서 끝낸다.
  await new Promise((resolve) => setTimeout(resolve, 5));
  host?.remove();
  root = null;
  host = null;
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** 값이 남을 수 있는 모든 곳을 한 덩어리로 직렬화한다(화면·캐시·저장소·콘솔). */
function everywhere(): string {
  const cache = client
    .getQueryCache()
    .getAll()
    .map((query) => JSON.stringify({ key: query.queryKey, data: query.state.data }))
    .join("|");
  const mutations = client
    .getMutationCache()
    .getAll()
    .map((mutation) => JSON.stringify({ v: mutation.state.variables, d: mutation.state.data }))
    .join("|");
  const logs = spies.flatMap((spy) => spy.mock.calls.map((call) => call.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))).join("|");
  const inputs = Array.from(host?.querySelectorAll("input") ?? [])
    .map((input) => input.value)
    .join("|");
  return [
    host?.innerHTML ?? "",
    inputs,
    cache,
    mutations,
    logs,
    JSON.stringify({ ...window.localStorage }),
    JSON.stringify({ ...window.sessionStorage }),
  ].join("\n");
}

describe("ModelLoginPanel", () => {
  it("draws nothing for a non-operator (403) and keeps asking nothing else", async () => {
    api.request.mockRejectedValue(new ApiError(403, "no"));
    const el = mount();
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    // 읽는 동안은 「불러오는 중」이 서 있다. 403 이 도착해 그것마저 사라진 뒤에야 아무것도 없음을 본다.
    await waitFor(() => expect(q("model-login-loading")).toBeNull());
    expect(el.querySelector("[data-testid='model-login']")).toBeNull();
    expect(calls()).toEqual([`GET /v1/workspaces/${WS}/agents/${AGENT}/model-login`]);
  });

  it("shows a loading state, then the two subscriptions by the name people pay for, with no explanations around them (#8153)", async () => {
    api.request.mockResolvedValue(TARGETS);
    mount();
    expect(q("model-login-loading")).not.toBeNull();
    await until("model-login-codex");
    expect(q("model-login-codex")?.textContent).toBe("ChatGPT 구독로그인");
    expect(q("model-login-claude")?.textContent).toBe("Claude 구독로그인");
    // 눈에는 「로그인」뿐이라 단추의 이름이 어느 구독인지 말한다.
    expect(q("model-login-start-openai-codex")?.getAttribute("aria-label")).toBe("ChatGPT 구독으로 로그인");
    expect(q("model-login")?.querySelector("h4")?.textContent).toBe("로그인");
    expect(q("model-login")?.textContent).not.toMatch(/Codex|모델 인증|API 키|로그인 안 됨|oort에는/);
  });

  it("shows the shell command instead when the relay is off (409 login_relay_off), starting nothing", async () => {
    api.request.mockRejectedValue(new ApiError(409, "off", "login_relay_off"));
    mount();
    const shell = await until("model-login-shell");
    expect(shell.textContent).toContain("hermes auth add openai-codex --type oauth --no-browser");
    expect(shell.textContent).toContain("hermes auth add anthropic --type oauth --no-browser");
    expect(q("model-login-start-openai-codex")).toBeNull();
    expect(calls().every((call) => call.startsWith("GET"))).toBe(true);
  });

  it("off on a server that is not Railway: says where to sign in and shows no Railway command (#8153, ADR-0203 F7)", async () => {
    for (const platform of ["compose", "unknown"] as const) {
      api.request.mockReset();
      api.request.mockRejectedValue(new ApiError(409, "off", "login_relay_off"));
      const el = mount(false, null, { platform });
      const shell = await until("model-login-shell");
      expect(shell.textContent).toContain("Hermes가 실행되는 서버의 터미널에서 로그인해 주세요");
      expect(shell.textContent).not.toMatch(/railway/i);
      expect(shell.querySelector("code")).toBeNull();
      // 셸에서 로그인한 것은 화면이 모른다: 다시 확인하는 길이 있다.
      const before = calls().length;
      click(q("model-login-recheck") as HTMLElement);
      await waitFor(() => expect(calls().length).toBeGreaterThan(before));
      act(() => root?.unmount());
      el.remove();
      root = null;
    }
  });

  describe("로그인된 제공자는 접는다 (#4145)", () => {
    const off = () => api.request.mockRejectedValue(new ApiError(409, "off", "login_relay_off"));

    it("셸 안내에서 로그인된 제공자는 명령 없이 「로그인됨」 줄이고, 안 된 제공자만 명령을 보인다", async () => {
      off();
      mount(false, new Set(["anthropic"]));
      const shell = await until("model-login-shell");
      expect(q("model-login-in-anthropic")?.textContent).toContain("로그인됨");
      expect(shell.textContent).not.toContain("hermes auth add anthropic");
      expect(q("model-login-todo-anthropic")).toBeNull();
      expect(shell.textContent).toContain("hermes auth add openai-codex --type oauth --no-browser");
      expect(shell.textContent).toContain("로그인해 주세요");
      // 일부만 로그인된 상태는 줄마다의 「로그인됨」이 말한다. 제목에 회색 표지를 겹치지 않는다(#8108).
      expect(q("model-login")?.querySelector("h4")?.textContent).toBe("로그인");
    });

    it("로그인 정보를 못 읽었으면(null) 아무것도 접지 않는다", async () => {
      off();
      mount(false, null);
      const shell = await until("model-login-shell");
      expect(shell.textContent).toContain("hermes auth add anthropic");
      expect(shell.textContent).toContain("hermes auth add openai-codex");
      expect(q("model-login")?.hasAttribute("data-folded")).toBe(false);
    });

    it("둘 다 로그인됐으면 블록 전체가 한 줄로 접히고 명령도 안내도 없다", async () => {
      off();
      mount(false, new Set(["anthropic", "openai-codex"]));
      const shell = await until("model-login-shell");
      expect(q("model-login")?.hasAttribute("data-folded")).toBe(true);
      expect(q("model-login-fold")?.textContent).toContain("모두 로그인됨");
      // #4161: 접힌 블록도 이름이 있다.
      const labelled = q("model-login")?.getAttribute("aria-labelledby") ?? "";
      expect(document.getElementById(labelled)?.textContent).toBe("로그인");
      expect(shell.textContent).not.toContain("hermes auth add");
      expect(shell.textContent).not.toContain("로그인해 주세요");
    });

    it("화면 로그인이 켜진 서버에서도 모델 목록이 말한 로그인은 알약으로 읽힌다", async () => {
      api.request.mockResolvedValue(TARGETS);
      mount(false, new Set(["anthropic"]));
      const claude = await until("model-login-claude");
      expect(claude.textContent).toContain("로그인됨");
      // 안 된 구독은 회색 알약 대신 「로그인」 단추가 말한다.
      expect(q("model-login-codex")?.querySelector("[data-tone]")).toBeNull();
      expect(q("model-login-start-openai-codex")?.textContent).toBe("로그인");
    });
  });

  it("reports a load failure with a retry", async () => {
    api.request.mockRejectedValueOnce(new ApiError(502, "bad"));
    mount();
    await until("model-login-error");
    api.request.mockResolvedValue(TARGETS);
    click(q("model-login-error")?.querySelector("button") as HTMLElement);
    await until("model-login-codex");
  });

  it("Codex: shows the host and the device code from the start response, polls to done, then drops the code", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    api.request.mockImplementation((path: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(codexStart);
      if (path.endsWith("/login_codex_0123456789")) return Promise.resolve(status("done"));
      return Promise.resolve(TARGETS);
    });
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    click(q("model-login-start-openai-codex") as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(q("login-host")?.textContent).toBe("auth.openai.com");
    expect(q("login-device-code")?.textContent).toContain(CODE);
    const open = q("login-open") as HTMLAnchorElement;
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(open.getAttribute("href")).toBe("https://auth.openai.com/codex/device");
    expect(q("login-paste")).toBeNull();
    // 폴링은 상태만 읽고, 끝나면 코드가 화면에서 사라진다.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(q("model-login-result")?.getAttribute("data-status")).toBe("done");
    expect(everywhere()).not.toContain(CODE);
    expect(q("login-device-code")).toBeNull();
  });

  it("Claude: asks for the terms line before starting, and sends nothing until confirmed", async () => {
    api.request.mockResolvedValue(TARGETS);
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    const terms = await until("model-login-claude-terms");
    expect(terms.textContent).toContain("이 로그인은 운영자 본인 구독이며 약관 책임은 운영자에게 있어요");
    expect(calls().every((call) => call.startsWith("GET"))).toBe(true);
  });

  it("Claude: pastes once, clears the field before the request returns, and leaves the value nowhere", async () => {
    let release: (value: unknown) => void = () => undefined;
    api.request.mockImplementation((path: string, init?: RequestInit) => {
      if (init?.method === "POST" && path.endsWith("/complete")) {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      if (init?.method === "POST") return Promise.resolve(claudeStart);
      return Promise.resolve(TARGETS);
    });
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    click(await until("model-login-claude-confirm"));
    const input = (await until("login-paste")) as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: PASTE } });
    expect(input.value).toBe(PASTE);
    click(q("login-paste-send") as HTMLElement);
    // 요청이 아직 돌아오지 않았는데도 칸은 비어 있다.
    await waitFor(() => expect(calls().some((call) => call.endsWith("/complete"))).toBe(true));
    expect(input.value).toBe("");
    expect(everywhere()).not.toContain("MARKER-PASTE");
    expect(everywhere()).not.toContain("MARKER-STATE");
    await act(async () => release(status("submitted")));
    expect(everywhere()).not.toContain("MARKER-PASTE");
    // 양성 대조: 값은 정확히 한 번, 본문으로만 나갔다.
    const bodies = api.request.mock.calls.map((call) => String((call[1] as RequestInit | undefined)?.body ?? ""));
    expect(bodies.filter((body) => body.includes("MARKER-PASTE"))).toHaveLength(1);
    expect(bodies.find((body) => body.includes("MARKER-PASTE"))).toBe(JSON.stringify({ pasted: PASTE }));
    expect(q("login-status")?.textContent).toContain("확인하고 있어요");
  });

  it("Claude: a refused paste shows a fixed sentence without the value and leaves the field empty", async () => {
    api.request.mockImplementation((path: string, init?: RequestInit) => {
      if (init?.method === "POST" && path.endsWith("/complete")) {
        return Promise.reject(new ApiError(400, `echo ${PASTE}`, "state_mismatch"));
      }
      if (init?.method === "POST") return Promise.resolve(claudeStart);
      return Promise.resolve(TARGETS);
    });
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    click(await until("model-login-claude-confirm"));
    const input = (await until("login-paste")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: PASTE } });
    click(q("login-paste-send") as HTMLElement);
    const banner = await until("login-send-error");
    expect(banner.textContent).toContain("이 로그인에서 받은 것이 아니에요");
    expect(input.value).toBe("");
    expect(everywhere()).not.toContain("MARKER-PASTE");
  });

  it("cancel ends the login on the server and drops the address", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(init?.method === "POST" ? codexStart : TARGETS)
    );
    mount();
    await until("model-login-codex");
    click(q("model-login-start-openai-codex") as HTMLElement);
    await until("login-session");
    click(q("login-cancel") as HTMLElement);
    expect(q("login-session")).toBeNull();
    expect(calls().some((call) => call.startsWith("DELETE") && call.endsWith("/login_codex_0123456789"))).toBe(true);
    expect(everywhere()).not.toContain(CODE);
  });

  it("unmounting mid-login cancels it on the server", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(init?.method === "POST" ? codexStart : TARGETS)
    );
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    click(q("model-login-start-openai-codex") as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    act(() => root?.unmount());
    root = null;
    await vi.advanceTimersByTimeAsync(10);
    expect(calls().some((call) => call.startsWith("DELETE") && call.endsWith("/login_codex_0123456789"))).toBe(true);
  });

  it("a start refusal (429) says why in a fixed sentence and keeps the choices", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === "POST" ? Promise.reject(new ApiError(429, "slow")) : Promise.resolve(TARGETS)
    );
    mount();
    await until("model-login-codex");
    click(q("model-login-start-openai-codex") as HTMLElement);
    const banner = await until("model-login-start-error");
    expect(banner.textContent).toContain("너무 자주");
    expect(q("login-session")).toBeNull();
  });

  it("offline: the start buttons are locked and the reason is said", async () => {
    api.request.mockResolvedValue(TARGETS);
    mount(true);
    await until("model-login-codex");
    expect(q("model-login-start-openai-codex")?.getAttribute("aria-disabled")).toBe("true");
    expect(q("model-login-offline")).not.toBeNull();
  });

  it("refuses an address on a lookalike host even over https", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(init?.method === "POST" ? { ...claudeStart, url: "https://claude.ai.evil.example/x" } : TARGETS)
    );
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    click(await until("model-login-claude-confirm"));
    await until("login-url-refused");
    expect(q("login-open")).toBeNull();
  });

  it("moves focus to the new block's first action, and back to the start button when it closes", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(init?.method === "POST" ? claudeStart : init?.method === "DELETE" ? status("cancelled") : TARGETS)
    );
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    const confirm = await until("model-login-claude-confirm");
    await waitFor(() => expect(document.activeElement).toBe(confirm));
    click(confirm);
    const open = await until("login-open");
    await waitFor(() => expect(document.activeElement).toBe(open));
    click(q("login-cancel") as HTMLElement);
    await waitFor(() => expect(document.activeElement).toBe(q("model-login-start-anthropic")));
  });

  it("cancelling the terms step returns focus to the start button, and a start error sits in the row that was clicked", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === "POST" ? Promise.reject(new ApiError(429, "slow")) : Promise.resolve(TARGETS)
    );
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    const terms = await until("model-login-claude-terms");
    const cancel = Array.from(terms.querySelectorAll("button")).find((b) => b.textContent === "취소") as HTMLElement;
    click(cancel);
    await waitFor(() => expect(document.activeElement).toBe(q("model-login-start-anthropic")));
    click(q("model-login-start-openai-codex") as HTMLElement);
    const banner = await until("model-login-start-error");
    expect(q("model-login-codex")?.contains(banner)).toBe(true);
  });

  it("a poll that finds the login erased (404) ends it and drops the address", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    api.request.mockImplementation((path: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(codexStart);
      if (path.endsWith("/login_codex_0123456789")) return Promise.reject(new ApiError(404, "gone", "login_not_found"));
      return Promise.resolve(TARGETS);
    });
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    click(q("model-login-start-openai-codex") as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(q("model-login-result")?.getAttribute("data-status")).toBe("expired");
    expect(everywhere()).not.toContain(CODE);
  });

  it("an expired countdown cancels the login and drops the code, even when the server clock is far off", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(init?.method === "POST" ? { ...codexStart, expiresAt: 1 } : TARGETS)
    );
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    click(q("model-login-start-openai-codex") as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    // 서버 시각이 이 기기보다 한참 과거여도 시작 즉시 만료되지 않는다.
    expect(q("login-device-code")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(301_000);
    });
    expect(q("model-login-result")?.getAttribute("data-status")).toBe("expired");
    expect(q("login-device-code")).toBeNull();
    expect(calls().some((call) => call.startsWith("DELETE"))).toBe(true);
    expect(everywhere()).not.toContain(CODE);
  });

  it("a target read that fails mid-login takes away neither the buttons nor the code on screen (#8182)", async () => {
    let readOk = true;
    api.request.mockImplementation((_path: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(codexStart);
      if (init?.method === "DELETE") return Promise.resolve(status("cancelled"));
      return readOk ? Promise.resolve(TARGETS) : Promise.reject(new ApiError(502, "bad"));
    });
    mount();
    await until("model-login-codex");
    click(q("model-login-start-openai-codex") as HTMLElement);
    await until("login-device-code");
    readOk = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["login-relay"] });
    });
    // 까닭과 「다시 불러오기」는 그 자리에 서고, 진행 중인 로그인과 다른 구독의 단추는 그대로다.
    await until("model-login-error");
    expect(q("login-device-code")).not.toBeNull();
    expect(q("model-login-start-anthropic")).not.toBeNull();
    readOk = true;
    click(q("model-login-error")?.querySelector("button") as HTMLElement);
    await waitFor(() => expect(q("model-login-error")).toBeNull());
    expect(q("login-device-code")).not.toBeNull();
  });

  it("no answer yet: the login buttons stand after a short wait, and a start does not wait for the read (#8182)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === "POST" ? Promise.resolve(codexStart) : init?.method === "DELETE" ? Promise.resolve(status("cancelled")) : new Promise(() => undefined)
    );
    mount();
    expect(q("model-login-start-openai-codex")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(q("model-login-loading")).not.toBeNull();
    click(q("model-login-start-openai-codex") as HTMLElement);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(q("login-device-code")).not.toBeNull();
  });

  it("reads again by itself twice after a failure, then leaves it to the person (#8182)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    api.request.mockRejectedValue(new TypeError("Failed to fetch"));
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(calls()).toHaveLength(3);
    expect(q("model-login-error")).not.toBeNull();
    expect(q("model-login-start-openai-codex")).not.toBeNull();
  });

  it("cancels a login whose start finished after the panel was gone", async () => {
    let release: (value: unknown) => void = () => undefined;
    api.request.mockImplementation((_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve(TARGETS);
    });
    mount();
    await until("model-login-codex");
    click(q("model-login-start-openai-codex") as HTMLElement);
    act(() => root?.unmount());
    root = null;
    await act(async () => release(codexStart));
    await waitFor(() => expect(calls().some((call) => call.startsWith("DELETE") && call.endsWith("/login_codex_0123456789"))).toBe(true));
  });

  it("refuses to open an address that is not https", async () => {
    api.request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(init?.method === "POST" ? { ...claudeStart, url: "http://evil.example/x" } : TARGETS)
    );
    mount();
    await until("model-login-claude");
    click(q("model-login-start-anthropic") as HTMLElement);
    click(await until("model-login-claude-confirm"));
    await until("login-url-refused");
    expect(q("login-open")).toBeNull();
  });
});

describe("CohostedModelLogin (welcome door)", () => {
  function mountDoor(): HTMLElement {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        korean(createElement(QueryClientProvider, { client }, createElement(CohostedModelLogin, { workspaceId: WS, offline: false })))
      );
    });
    return host;
  }
  const STATUS = {
    schema: "momo.cohosted_agent.status.v0",
    declaration: "ready",
    toolsLockAttested: true,
    connectable: false,
  };

  it("draws nothing for a stranger or while no Hermes is connected, and asks no login route", async () => {
    for (const outcome of [() => Promise.reject(new ApiError(403, "no")), () => Promise.resolve(STATUS)]) {
      api.request.mockReset();
      api.request.mockImplementation(outcome);
      const el = mountDoor();
      await waitFor(() => expect(api.request).toHaveBeenCalled());
      await act(async () => undefined);
      expect(el.querySelector("[data-testid='model-login']")).toBeNull();
      expect(calls()).toEqual([`GET /v1/workspaces/${WS}/cohosted-agent`]);
      act(() => root?.unmount());
      el.remove();
      root = null;
    }
  });

  it("shows the panel for the operator once Hermes is connected", async () => {
    api.request.mockImplementation((path: string) =>
      Promise.resolve(path.endsWith("/cohosted-agent") ? { ...STATUS, connectedAgentId: AGENT } : TARGETS)
    );
    mountDoor();
    await until("model-login-codex");
    expect(calls()).toContain(`GET /v1/workspaces/${WS}/agents/${AGENT}/model-login`);
  });
});
