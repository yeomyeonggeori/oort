// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  logout,
  type JoinResponse,
  type LoginResponse,
  type Member,
} from "@momo/core/lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import { NetworkError } from "@momo/core/lib/http";
import { getServerBase, setServerBase } from "@/lib/serverBase";
import { applyLogin, clearSession } from "@/lib/session";
import { useRestoredSession } from "@/app/session";
import { clearRecentServers } from "./recentServers";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { ConnectPage } from "./ConnectPage";
import { INVITE_HOLD_MS, pageInvite, releaseInvite } from "./heldInvite";
import { SessionNotice } from "@/app/SessionNotice";
import {
  clearSessionNotices,
  getBootUnreachableNotice,
  markBootUnreachableNotice,
  markServerSwitchSignedOutNotice,
  markSessionExpiredNotice,
} from "@/lib/sessionNotice";
import { resetUpdateStoreForTest, seedUpdateStateForTest } from "@/features/updates/store";
import { formatNewWorkspaceEntryGuide } from "./loginWorkspaceEntry";
import {
  clearPhoneLinkCardForTests,
  readPhoneLinkCard,
} from "@/features/welcome/phoneLinkCardStore";
import { firstAgentIsPending } from "@/features/welcome/firstAgentStore";
import { releaseSessionRestore, holdSessionRestore, sessionRestoreHeld } from "./onboardingSessionHold";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";

const FRESH_SIGNUP_SLOT = "oort.freshSignup.v1";

const login = vi.hoisted(() => vi.fn());
const actualLogin = vi.hoisted(() => ({
  fn: null as null | typeof import("@momo/core/lib/api").login,
}));
const previewJoin = vi.hoisted(() => vi.fn());
const joinWithInvite = vi.hoisted(() => vi.fn());
const changeMyDisplayName = vi.hoisted(() => vi.fn());
const fetchRoster = vi.hoisted(() => vi.fn());
const navigateTo = vi.hoisted(() => vi.fn());
const restoreSession = vi.hoisted(() => vi.fn());
const releaseSessionRestoreMock = vi.hoisted(() => vi.fn());
const discoveryMock = vi.hoisted(() =>
  vi.fn(
    (): {
      servers: { base: string; displayHost: string }[];
      available: boolean;
      searching: boolean;
    } => ({ servers: [], available: false, searching: false })
  )
);

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  actualLogin.fn = actual.login;
  return {
    ...actual,
    login: (...args: unknown[]) => login(...args) as Promise<LoginResponse>,
    previewJoin,
    joinWithInvite: (...args: unknown[]) =>
      joinWithInvite(...args) as Promise<JoinResponse>,
    changeMyDisplayName: (...args: unknown[]) =>
      changeMyDisplayName(...args) as Promise<Member>,
    fetchRoster: (...args: unknown[]) => fetchRoster(...args) as Promise<unknown[]>,
    restoreSession: () => restoreSession() as Promise<LoginResponse | null>,
  };
});

vi.mock("./onboardingSessionHold", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./onboardingSessionHold")>();
  return {
    ...actual,
    releaseSessionRestore: () => {
      releaseSessionRestoreMock();
      actual.releaseSessionRestore();
    },
  };
});

vi.mock("./discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./discovery")>();
  return {
    ...actual,
    useDiscovery: () => discoveryMock(),
  };
});

vi.mock("./claimHandoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./claimHandoff")>();
  return { ...actual, navigateTo: (href: string) => navigateTo(href) };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let reducedMotion = false;
let online = true;

const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "한지후",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  reducedMotion = false;
  login.mockReset();
  previewJoin.mockReset().mockResolvedValue([]);
  joinWithInvite.mockReset();
  changeMyDisplayName.mockReset();
  fetchRoster.mockReset();
  fetchRoster.mockResolvedValue([]);
  navigateTo.mockReset();
  online = true;
  restoreSession.mockReset();
  login.mockResolvedValue(session);
  joinWithInvite.mockResolvedValue({ ...session, createdMember: true });
  restoreSession.mockResolvedValue(session);
  discoveryMock.mockReturnValue({ servers: [], available: false, searching: false });
  releaseSessionRestore();
  releaseSessionRestoreMock.mockClear();
  clearSession();
  setServerBase(null);
  clearRecentServers();
  clearPhoneLinkCardForTests(session.member.workspaceId);
  sessionStorage.removeItem(FRESH_SIGNUP_SLOT);
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reducedMotion && query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => online,
  });
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  setServerBase(null);
  clearRecentServers();
  releaseSessionRestore();
  releaseInvite();
  clearSession();
  vi.unstubAllGlobals();
});

// 실패 문장은 사전에서 오므로(#6064) 화면을 한국어 언어 객체 아래에 세운다. 아직 옮기지 않은 가입 화면 글은 그대로다.
const koLocale = await koreanLocale();
const inKorean = (child: ReturnType<typeof createElement>) =>
  createElement(LocaleProvider, { locale: koLocale, children: child });

function mount(
  onLoggedIn: (next: LoginResponse) => void = () => undefined,
  locale = koLocale,
): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(createElement(LocaleProvider, { locale, children: createElement(ConnectPage, { onLoggedIn }) }));
  });
  return host;
}

function SessionGate() {
  const { session: current, signIn, status } = useRestoredSession();
  if (status === "restoring") {
    return createElement("div", { "data-testid": "session-restoring" });
  }
  if (!current) return createElement(ConnectPage, { onLoggedIn: signIn });
  return createElement("div", { "data-testid": "signed-in-shell" });
}

function mountGate(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(inKorean(createElement(SessionGate)));
  });
  return host;
}

function click(testId: string) {
  const node = document.querySelector(`[data-testid="${testId}"]`);
  expect(node, testId).not.toBeNull();
  act(() => {
    (node as HTMLElement).click();
  });
}

function fill(testId: string, value: string) {
  const node = document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null;
  expect(node, testId).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(node, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const CODE = "Ab3-_xYz0123456789abcdefghij01";
const INVITE_LINK = `oort://join?server=https%3A%2F%2Fteam.example.com&code=${CODE}`;
const CLAIM_TOKEN = "A".repeat(20) + "b-_" + "9".repeat(20);

function q(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function focused(): string | null {
  return document.activeElement?.getAttribute("data-testid") ?? null;
}

function guideLine(): string | undefined {
  return q("cometto-guide-line")?.textContent ?? undefined;
}

/** 말풍선을 든 안내자(D1·D1′) 또는 D0 말풍선의 표정. */
function guideExpression(): string | null {
  return (
    q("cometto-guide")?.getAttribute("data-expression") ??
    q("cometto-guide-bubble")?.getAttribute("data-expression") ??
    null
  );
}

/** ⋯ 메뉴를 키보드로 연다(Radix 메뉴는 jsdom에서 누름 이벤트로 열리지 않는다). */
function openMore() {
  act(() => {
    q("connect-more")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(q("connect-more-menu")).not.toBeNull();
}

function submitEntry(value: string) {
  fill("connect-entry", value);
  click("connect-entry-submit");
}

async function submitForm() {
  await act(async () => {
    click("login-submit");
  });
}

/**
 * 필수 입력 화면 세기 (#2809·#2810 시험). 온보딩 화면(`data-onboarding-screen`) 중
 * 사람이 채우는 칸(`input`)이 있는 화면을, 마운트부터 앱으로 들어갈 때까지 센다.
 */
function watchInputScreens(): { seen: string[]; stop: () => void } {
  const seen: string[] = [];
  const record = () => {
    for (const node of document.querySelectorAll("[data-onboarding-screen]")) {
      const id = node.getAttribute("data-onboarding-screen") ?? "";
      const fields = node.querySelectorAll("input:not([type=hidden])").length;
      if (fields > 0 && seen[seen.length - 1] !== id) seen.push(id);
    }
  };
  const observer = new MutationObserver(record);
  observer.observe(document.body, { childList: true, subtree: true });
  record();
  return { seen, stop: () => observer.disconnect() };
}

describe("D0 환영 (#2808 OB2-2)", () => {
  it("asks one question beside the scene, with no dots and no 뒤로", () => {
    mount();
    expect(q("onboarding-welcome")).not.toBeNull();
    expect(q("onboarding-frame")).not.toBeNull();
    expect(q("onboarding-dots")).toBeNull();
    expect(q("onboarding-back")).toBeNull();
    // 얼굴은 장면에 하나뿐이고 표정은 문장과 같은 상태다(#8155).
    expect(document.querySelectorAll('[data-testid="cometto-face"]')).toHaveLength(1);
    expect(q("cometto-face")?.getAttribute("data-expression")).toBe("idle");
    const line = q("cometto-guide-line");
    expect(line?.tagName).toBe("H1");
    expect(line?.textContent).toBe("어디로 들어갈까요?");
    expect(guideExpression()).toBe("idle");
    expect((q("connect-entry") as HTMLInputElement).placeholder).toBe("팀 주소나 초대 링크");
    // 보이는 글은 제목 · 칸 · 단추뿐이다: 이름표와 힌트는 읽는 도구에만 남고, 설치 안내와 판 번호는 ⋯ 안에 있다.
    expect(document.querySelector('label[for="connect-entry"]')?.className).toBe("sr-only");
    expect(document.getElementById("connect-entry-hint")?.className).toBe("sr-only");
    expect(q("connect-self-host")).toBeNull();
    expect(q("runtime-badge")).toBeNull();
    expect(focused()).toBe("connect-entry");
    // 옛 S0 두 갈래는 사라졌다.
    expect(q("onboarding-choose-server")).toBeNull();
    expect(q("onboarding-choose-invite")).toBeNull();
    expect(document.body.textContent).not.toMatch(/\d\/\d/);
  });

  it("sends a team address to D1 with the server chip and one dot", () => {
    mount();
    submitEntry("  Team.Example.com:28000/ ");
    expect(q("onboarding-sign-in")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe("team.example.com:28000");
    expect(q("onboarding-dots")?.getAttribute("data-total")).toBe("1");
    expect(q("onboarding-dots-label")?.textContent).toBe("1단계 중 1단계");
    expect(focused()).toBe("login-email");
    expect(localStorage.getItem("momo.web.server.v1")).toBe("https://team.example.com:28000");
  });

  it("sends an invite link to D1′ with server and code filled and no field for either", () => {
    mount();
    submitEntry(`초대 링크예요\n${INVITE_LINK}\n`);
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe("team.example.com");
    expect(q("onboarding-dots")?.getAttribute("data-total")).toBe("2");
    expect(q("onboarding-dots")?.getAttribute("data-current")).toBe("1");
    const values = [...document.querySelectorAll("input")].map((i) => i.value);
    expect(values).not.toContain(CODE);
    expect(values).not.toContain("https://team.example.com");
    expect(focused()).toBe("login-email");
  });

  it("hands a claim link to the claim screen (#2811 path) without keeping the token", () => {
    mount();
    submitEntry(`${window.location.origin}/claim/${CLAIM_TOKEN}`);
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith(`/claim/${CLAIM_TOKEN}`);
    expect(JSON.stringify(localStorage)).not.toContain(CLAIM_TOKEN);
    expect(JSON.stringify(sessionStorage)).not.toContain(CLAIM_TOKEN);
  });

  it("opens another server's claim page on that server", () => {
    mount();
    submitEntry(`https://other.example.com/claim/${CLAIM_TOKEN}`);
    expect(navigateTo).toHaveBeenCalledWith(`https://other.example.com/claim/${CLAIM_TOKEN}`);
  });

  it("answers anything else with 당황 코메토 and a 합니다체 error that says what to do", () => {
    mount();
    submitEntry("hello");
    expect(q("onboarding-welcome")).not.toBeNull();
    expect(guideExpression()).toBe("flustered");
    expect(q("cometto-face")?.getAttribute("data-expression")).toBe("flustered");
    expect(guideLine()).toBe("그 주소로는 길을 못 찾았어요.");
    const error = q("connect-entry-error");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toMatch(/붙여 넣으세요/);
    expect(q("connect-entry")?.getAttribute("aria-invalid")).toBe("true");
    expect(q("connect-entry")?.getAttribute("aria-describedby")).toBe("connect-entry-error");
    fill("connect-entry", "team.example.com");
    expect(q("connect-entry-error")).toBeNull();
    expect(guideExpression()).toBe("idle");
    expect(guideLine()).toBe("어디로 들어갈까요?");
  });

  it("reads an empty box as this page's server on the web (old S1 same-origin rule)", () => {
    mount();
    click("connect-entry-submit");
    expect(q("onboarding-sign-in")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe(window.location.host);
    expect(localStorage.getItem("momo.web.server.v1")).toBeNull();
  });

  it("skips D0 when a server is stored", () => {
    setServerBase("https://team.example.com");
    mount();
    expect(q("onboarding-welcome")).toBeNull();
    expect(q("onboarding-sign-in")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe("team.example.com");
  });

  it("skips D0 when an invite link opened the page", () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    expect(q("onboarding-welcome")).toBeNull();
    expect(q("onboarding-join")).not.toBeNull();
    expect(
      document.querySelector("[data-onboarding-effect]")?.getAttribute("data-onboarding-effect")
    ).toBe("none");
    // 초대 코드는 주소창에서 걷힌다(bearer secret).
    expect(window.location.href).not.toContain(CODE);
  });

  // #5785 넘김: 로그인 화면은 앞 세션의 로그아웃이 아직 끝나지 않았어도 첫 그림부터 링크의 서버·걸음·초점을 가진다.
  // 그 뒤로는 사람 말고 아무것도 그것을 바꾸지 않는다. 고장 내기: 링크 적용을 진행 중인 로그아웃 뒤로 미루면 첫
  // 단정에서 저장값이 아직 앞 서버라 RED.
  // 페이지 주소로 온 초대의 서버는 이 페이지다(ADR-0243 D1). 고장 내기: 붙어 온 `server=`를 읽으면 team이, 앞서 고른 서버를 쓰면
  // start가 서서 RED.
  it("takes a page link's step and focus at mount, on this page's server, even while a logout is still in flight", async () => {
    setServerBase("https://start.example.com");
    applyLogin(session);
    let answer = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = () => resolve(new Response("{}", { status: 200 }));
          })
      )
    );
    const leaving = logout();
    window.history.replaceState(
      null,
      "",
      `/join?code=${CODE}&server=${encodeURIComponent("https://team.example.com")}`
    );
    mount();
    expect(getServerBase()).toBeNull();
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe(window.location.host);
    expect(focused()).toBe("login-email");
    expect(window.location.href).not.toContain(CODE);
    await act(async () => {
      answer();
      await leaving;
    });
    // 로그아웃이 끝나도 화면은 그대로다.
    expect(getServerBase()).toBeNull();
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe(window.location.host);
    expect(focused()).toBe("login-email");
  });

  it("offers servers found on this network and goes to D1 on 여기로", () => {
    discoveryMock.mockReturnValue({
      servers: [{ base: "http://192.168.0.7:28000", displayHost: "momo-mini.local:28000" }],
      available: true,
      searching: false,
    });
    mount();
    expect(q("connect-discovery")?.textContent).toContain("이 네트워크에서 찾은 서버");
    expect(q("connect-discovery-item")?.textContent).toContain("momo-mini.local:28000");
    click("connect-discovery-item-go");
    expect(q("onboarding-sign-in")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe("192.168.0.7:28000");
  });

  it("draws nothing about the network while it looks and when it found nothing (#8155)", () => {
    for (const searching of [true, false]) {
      discoveryMock.mockReturnValue({ servers: [], available: true, searching });
      mount();
      expect(q("connect-discovery")).toBeNull();
      expect(q("onboarding-welcome")?.textContent).not.toContain("네트워크");
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      mountedHost?.remove();
    }
  });

  it("does not claim to have searched in a browser tab", () => {
    mount();
    expect(q("connect-discovery")).toBeNull();
  });

  it("lists recent servers and goes to D1 on 여기로", () => {
    localStorage.setItem(
      "momo.web.server.history.v1",
      JSON.stringify(["https://team.example.com"])
    );
    mount();
    expect(q("connect-recent-servers")?.textContent).toContain("최근에 들어간 서버");
    click("connect-recent-server-go");
    expect(q("connect-server-chip-host")?.textContent).toBe("team.example.com");
  });

  it("shows the self-host note from ⋯, takes focus to it, and keeps installer words out of it", async () => {
    mount();
    expect(q("connect-self-host")).toBeNull();
    openMore();
    await act(async () => q("connect-self-host-toggle")!.click());
    expect(q("connect-more-menu")).toBeNull();
    await vi.waitFor(() => expect(focused()).toBe("connect-self-host"));
    expect(q("connect-self-host")?.textContent).toContain("설치가 끝날 때 나온 링크");
    expect(q("connect-self-host")?.textContent).not.toMatch(/claim|클레임/i);
    expect(q("connect-self-host-doc")?.getAttribute("href")).toContain(
      "docs/SELF_HOST_FIRST_DAY.ko.md#"
    );
  });

  it("opens the self-host note on the first screen when ⋯ is used at sign-in", async () => {
    setServerBase("https://team.example.com");
    mount();
    openMore();
    await act(async () => q("connect-self-host-toggle")!.click());
    expect(q("onboarding-welcome")).not.toBeNull();
    await vi.waitFor(() => expect(focused()).toBe("connect-self-host"));
  });

  it("goes back from D1 to D0 with the server in the box", () => {
    mount();
    submitEntry("team.example.com");
    click("onboarding-back");
    expect(q("onboarding-welcome")).not.toBeNull();
    expect((q("connect-entry") as HTMLInputElement).value).toBe("https://team.example.com");
    expect(focused()).toBe("connect-entry");
    submitEntry("team.example.com");
    click("connect-server-change");
    expect(q("onboarding-welcome")).not.toBeNull();
  });

  it("골라 둔 채로 칸에 선다: 그대로 붙여 넣은 링크가 앞 서버 주소를 대신한다 (#5785 H1)", () => {
    mount();
    submitEntry("team.example.com");
    click("connect-server-change");
    const box = q("connect-entry") as HTMLInputElement;
    expect(box.value).toBe("https://team.example.com");
    expect(focused()).toBe("connect-entry");
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, box.value.length]);
  });

  it("이어 붙은 링크는 망가진 서버 이름을 칩에 세우지 않고 마지막 링크로 간다 (#5785 H1)", () => {
    mount();
    submitEntry("team.example.com");
    click("connect-server-change");
    submitEntry(`https://team.example.comhttps://next.example.com/?code=${CODE}`);
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("connect-server-chip-host")?.textContent).toBe("next.example.com");
    expect(getServerBase()).toBe("https://next.example.com");
  });

  it("망가진 호스트 이름은 칩에도 저장에도 서지 않고 칸에서 거절한다 (#5785 H1)", () => {
    mount();
    submitEntry("team.example.com");
    click("connect-server-change");
    submitEntry("https://team.example.comhttps");
    expect(q("onboarding-welcome")).not.toBeNull();
    expect(q("connect-entry-error")).not.toBeNull();
    expect(getServerBase()).toBe("https://team.example.com");
  });

  it("서버가 바뀌면 앞 서버에서 친 비밀번호는 비워지고 이메일은 남는다 (#5785 M1)", () => {
    setServerBase("https://team.example.com");
    mount();
    fill("login-email", "dohyeon@example.test");
    fill("login-password", "abcdefgh");
    click("connect-server-change");
    submitEntry("https://next.example.com");
    expect(q("onboarding-sign-in")).not.toBeNull();
    expect((q("login-password") as HTMLInputElement).value).toBe("");
    expect((q("login-email") as HTMLInputElement).value).toBe("dohyeon@example.test");
  });

  it("같은 서버로 돌아오면 비밀번호를 건드리지 않는다 (#5785 M1)", () => {
    setServerBase("https://team.example.com");
    mount();
    fill("login-password", "abcdefgh");
    click("connect-server-change");
    submitEntry("https://team.example.com");
    expect((q("login-password") as HTMLInputElement).value).toBe("abcdefgh");
  });
});

describe("D1 로그인 한 화면 (#2809 OB2-3)", () => {
  it("needs exactly one input screen when the server is stored", async () => {
    setServerBase("https://team.example.com");
    const watch = watchInputScreens();
    const onLoggedIn = vi.fn();
    mount(onLoggedIn);
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    await submitForm();
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledWith(session));
    watch.stop();
    expect(watch.seen).toEqual(["sign-in"]);
    expect(watch.seen).toHaveLength(1);
  });

  it("asks with one line and the server chip, then signs in", async () => {
    setServerBase("https://team.example.com");
    const onLoggedIn = vi.fn();
    mount(onLoggedIn);
    expect(guideLine()).toBe("이메일로 들어가요.");
    expect(guideExpression()).toBe("idle");
    expect(q("login-submit")?.textContent).toBe("들어가기");
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    await submitForm();
    await vi.waitFor(() => {
      expect(login).toHaveBeenCalledWith("jihu@dawn.example", "correct-horse", "");
    });
    expect(onLoggedIn).toHaveBeenCalledWith(session);
    expect(joinWithInvite).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(FRESH_SIGNUP_SLOT)).toBeNull();
  });

  it("thinks while it checks", async () => {
    setServerBase("https://team.example.com");
    let resolve: (value: LoginResponse) => void = () => undefined;
    login.mockImplementation(() => new Promise<LoginResponse>((r) => (resolve = r)));
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    await submitForm();
    expect(guideExpression()).toBe("thinking");
    expect(guideLine()).toBe("들어갈 수 있는지 확인하고 있어요.");
    expect(q("login-submit")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => resolve(session));
  });

  describe("한 번만 보낸다 (#3267)", () => {
    function pendingLogin(): { resolve: (v: LoginResponse) => void; reject: (e: unknown) => void } {
      let resolve: (v: LoginResponse) => void = () => undefined;
      let reject: (e: unknown) => void = () => undefined;
      login.mockImplementation(
        () =>
          new Promise<LoginResponse>((res, rej) => {
            resolve = res;
            reject = rej;
          })
      );
      return { resolve: (v) => resolve(v), reject: (e) => reject(e) };
    }

    function submitEvent() {
      const form = q("login-submit")!.closest("form")!;
      act(() => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    }

    function readyForm() {
      setServerBase("https://team.example.com");
      mount();
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "correct-horse");
    }

    it("sends one request for a double click in the same tick and shows the pending label", async () => {
      const pending = pendingLogin();
      readyForm();
      act(() => {
        (q("login-submit") as HTMLElement).click();
        (q("login-submit") as HTMLElement).click();
      });
      expect(login).toHaveBeenCalledTimes(1);
      const button = q("login-submit") as HTMLButtonElement;
      expect(button.textContent).toBe("들어가는 중…");
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(button.getAttribute("aria-disabled")).toBe("true");
      click("login-submit");
      expect(login).toHaveBeenCalledTimes(1);
      await act(async () => pending.resolve(session));
    });

    it("ignores Enter (a second form submit) while the request is in flight", async () => {
      const pending = pendingLogin();
      readyForm();
      submitEvent();
      expect(login).toHaveBeenCalledTimes(1);
      submitEvent();
      submitEvent();
      expect(login).toHaveBeenCalledTimes(1);
      await act(async () => pending.resolve(session));
    });

    it("keeps the inputs readable and the way back closed while it waits", async () => {
      const pending = pendingLogin();
      readyForm();
      submitEvent();
      expect((q("login-email") as HTMLInputElement).value).toBe("jihu@dawn.example");
      expect((q("login-email") as HTMLInputElement).disabled).toBe(false);
      expect((q("login-password") as HTMLInputElement).disabled).toBe(false);
      expect((q("onboarding-back") as HTMLButtonElement).disabled).toBe(true);
      expect((q("connect-server-change") as HTMLButtonElement).disabled).toBe(true);
      await act(async () => pending.resolve(session));
    });

    it("works again after a failure", async () => {
      const pending = pendingLogin();
      readyForm();
      submitEvent();
      await act(async () => pending.reject(new ApiError(500, "boom")));
      const button = q("login-submit") as HTMLButtonElement;
      expect(button.textContent).toBe("들어가기");
      expect(button.getAttribute("aria-busy")).toBeNull();
      expect(button.getAttribute("aria-disabled")).toBeNull();
      fill("login-password", "again");
      submitEvent();
      expect(login).toHaveBeenCalledTimes(2);
      await act(async () => undefined);
    });

    it("on a timeout: 해요체 message, no credential error, and it can be pressed again", async () => {
      const pending = pendingLogin();
      readyForm();
      submitEvent();
      await act(async () => pending.reject(new NetworkError("timeout", 15_000)));
      expect(q("login-error")?.textContent).toContain(
        "서버가 15초 안에 응답하지 않았어요. 주소와 네트워크를 확인하고 다시 시도해 주세요."
      );
      expect(q("login-password-error")).toBeNull();
      expect(q("login-email-error")).toBeNull();
      expect(q("login-password")?.getAttribute("aria-invalid")).toBeNull();
      expect(q("login-email")?.getAttribute("aria-invalid")).toBeNull();
      expect(focused()).toBe("login-submit");
      expect((q("login-password") as HTMLInputElement).value).toBe("correct-horse");
      submitEvent();
      expect(login).toHaveBeenCalledTimes(2);
      await act(async () => undefined);
    });

    it("does not touch state or sign in when the response lands after unmount", async () => {
      const pending = pendingLogin();
      const onLoggedIn = vi.fn();
      setServerBase("https://team.example.com");
      mount(onLoggedIn);
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "correct-horse");
      submitEvent();
      const errors: unknown[][] = [];
      const spy = vi.spyOn(console, "error").mockImplementation((...a) => {
        errors.push(a);
      });
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      await act(async () => pending.resolve(session));
      spy.mockRestore();
      expect(onLoggedIn).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    });
  });

  it("on a rejected sign-in: 당황, one uniform banner with no per-field red line, and the password gone (#6493)", async () => {
    setServerBase("https://team.example.com");
    login.mockRejectedValue(new ApiError(401, "invalid credentials"));
    const onLoggedIn = vi.fn();
    mount(onLoggedIn);
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "wrong-horse");
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(guideExpression()).toBe("flustered");
    expect(guideLine()).toBe("들어가지 못했어요.");
    expect((q("login-password") as HTMLInputElement).value).toBe("");
    expect(focused()).toBe("login-password");
    const error = q("login-error");
    expect(error?.textContent).toBe("이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.");
    expect(q("login-email-error")).toBeNull();
    expect(q("login-password-error")).toBeNull();
    expect(q("login-email")?.getAttribute("aria-invalid")).toBeNull();
    expect(q("login-password")?.getAttribute("aria-invalid")).toBeNull();
    expect(onLoggedIn).not.toHaveBeenCalled();
    fill("login-password", "x");
    expect(q("login-error")).toBeNull();
    expect(guideExpression()).toBe("idle");
  });

  it("says an empty field at that field instead of asking the server", async () => {
    setServerBase("https://team.example.com");
    mount();
    fill("login-password", "");
    fill("login-email", "");
    await submitForm();
    expect(q("login-email-error")?.textContent).toBe("이메일을 넣으세요.");
    expect(login).not.toHaveBeenCalled();
    fill("login-email", "jihu@dawn.example");
    await submitForm();
    expect(q("login-password-error")?.textContent).toBe("비밀번호를 넣으세요.");
    expect(login).not.toHaveBeenCalled();
  });

  it("on a server that does not answer: 당황, the password kept, and the cursor on 들어가기 (#3267)", async () => {
    setServerBase("https://team.example.com");
    login.mockRejectedValue(new NetworkError("unreachable", 15_000));
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(guideExpression()).toBe("flustered");
    expect((q("login-password") as HTMLInputElement).value).toBe("correct-horse");
    expect(q("login-password-error")).toBeNull();
    expect(focused()).toBe("login-submit");
  });

  it("offline: 당황 with its own sentence, the banner, and a held submit", () => {
    setServerBase("https://team.example.com");
    mount();
    expect(guideExpression()).toBe("idle");
    act(() => {
      online = false;
      window.dispatchEvent(new Event("offline"));
    });
    expect(guideExpression()).toBe("flustered");
    expect(guideLine()).toBe("지금은 인터넷에 닿지 않아요.");
    expect(q("connect-offline")).not.toBeNull();
    expect((q("login-submit") as HTMLButtonElement).disabled).toBe(true);
    act(() => {
      online = true;
      window.dispatchEvent(new Event("online"));
    });
    expect(guideExpression()).toBe("idle");
    expect(guideLine()).toBe("이메일로 들어가요.");
  });

  it("keeps the workspace-ID escape hatch", () => {
    setServerBase("https://team.example.com");
    mount();
    click("login-workspace-toggle");
    expect(q("login-workspace")).not.toBeNull();
  });

  it("names the escape hatch in the words a new workspace's success panel tells people to look for (#4198)", () => {
    setServerBase("https://team.example.com");
    mount();
    // 새 워크스페이스를 만든 직후의 안내는 이 두 이름을 부른다. 옛 안내는
    // 로그인 폼이 받지 않는 값(슬러그)을 약속했다(서버는 슬러그를 400으로 거절한다). 여기서는
    // **화면에 그려진 글자**를 읽어 안내가 부르는 이름과 맞는지 잰다.
    const toggle = q("login-workspace-toggle")?.textContent ?? "";
    const guide = formatNewWorkspaceEntryGuide(koLocale.service.formatMessage);
    expect(toggle).toBe("다른 워크스페이스로 로그인");
    expect(guide).toContain(`「${toggle}」`);

    click("login-workspace-toggle");
    const label = document.querySelector('label[for="connect-workspace"]')?.textContent ?? "";
    expect(label).toBe("워크스페이스");
    expect(label).not.toContain("(선택)");
    expect(guide).toContain(`${label} 칸`);
    // 그 칸은 기술 용어 대신 쉬운 낱말을 쓰고, ID 안내를 자리 표시에 남긴다.
    expect(label).not.toContain("슬러그");
    const hint = document.querySelector("#connect-workspace-hint")?.textContent ?? "";
    expect(hint).toBe(
      "만들 때 정한 영문 이름이에요. 비워 두면 이 서버의 기본 워크스페이스로 들어가요."
    );
    expect(q("login-workspace")?.getAttribute("placeholder")).toBe(
      "예: my-team 또는 워크스페이스 ID"
    );
  });

  it("shows the exact same 401 sentence for nonexistent name, non-member workspace, and wrong password (#6493)", async () => {
    setServerBase("https://team.example.com");
    const seen: string[] = [];
    const cases: Array<[string, string, string]> = [
      ["member@example.test", "secret-1", "no-such-team"],
      ["member@example.test", "secret-1", "other-team"],
      ["member@example.test", "wrong-pw", "existing-team"],
    ];
    mount();
    click("login-workspace-toggle");
    for (const [e, p, ws] of cases) {
      login.mockRejectedValueOnce(new ApiError(401, "invalid credentials"));
      fill("login-email", e);
      fill("login-password", p);
      fill("login-workspace", ws);
      await submitForm();
      await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
      seen.push(q("login-error")?.textContent ?? "");
      expect(q("login-email")?.getAttribute("aria-invalid")).toBeNull();
      expect(q("login-password")?.getAttribute("aria-invalid")).toBeNull();
      expect(q("login-workspace")?.getAttribute("aria-invalid")).toBeNull();
      expect(q("login-email")?.getAttribute("aria-describedby") ?? "").not.toContain(
        "connect-login-error-message"
      );
      expect(q("login-password")?.getAttribute("aria-describedby") ?? "").not.toContain(
        "connect-login-error-message"
      );
      expect(q("login-workspace")?.getAttribute("aria-describedby") ?? "").not.toContain(
        "connect-login-error-message"
      );
    }
    expect(seen).toEqual([
      "이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.",
      "이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.",
      "이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요.",
    ]);
  });

  it("sends typed workspace names verbatim without trimming/lowercasing, and keeps blank identical (#6493)", async () => {
    setServerBase("https://team.example.com");
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    await submitForm();
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));
    expect(login).toHaveBeenLastCalledWith("jihu@dawn.example", "correct-horse", "");

    login.mockClear();
    click("login-workspace-toggle");
    fill("login-workspace", "  My-Team  ");
    await submitForm();
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));
    expect(login).toHaveBeenLastCalledWith("jihu@dawn.example", "correct-horse", "  My-Team  ");
  });

  it("does not block name-shaped workspace input, shows name-or-ID 400 copy, and shows 429 rate-limit copy (#6493)", async () => {
    setServerBase("https://team.example.com");
    mount();
    click("login-workspace-toggle");
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    fill("login-workspace", "my-team-01");

    login.mockRejectedValueOnce(
      new ApiError(400, "workspace must be a workspace id (uuid) or a workspace name (lowercase)")
    );
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(login).toHaveBeenCalledWith("jihu@dawn.example", "correct-horse", "my-team-01");
    const err400 = q("login-error")?.textContent ?? "";
    expect(err400).toContain("이름 또는 ID 형식");
    expect(err400).not.toContain("워크스페이스 ID 형식");

    login.mockRejectedValueOnce(new ApiError(429, "too many attempts"));
    await submitForm();
    await vi.waitFor(() =>
      expect(q("login-error")?.textContent).toBe("시도가 너무 많아요. 잠시 뒤에 다시 해 보세요.")
    );
  });

  it("sends zero requests and renders no workspace preview while typing in the workspace box (#6493)", () => {
    setServerBase("https://team.example.com");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    mount();
    click("login-workspace-toggle");
    for (const partial of ["m", "my", "my-", "my-team"]) {
      fill("login-workspace", partial);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    const fieldWrap = document.querySelector("#connect-workspace-field");
    expect(fieldWrap?.querySelectorAll("img").length ?? 0).toBe(0);
    fetchSpy.mockRestore();
  });

  it("focuses the workspace input on workspace-400 (expanding if collapsed) while keeping 401/429/network focus (#6515)", async () => {
    setServerBase("https://team.example.com");
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");

    // 1) 펼친 상태에서 워크스페이스 모양 400 -> 초점은 워크스페이스 칸, 비밀번호 유지.
    click("login-workspace-toggle");
    fill("login-workspace", "bad name");
    login.mockRejectedValueOnce(
      new ApiError(400, "workspace must be a workspace id (uuid) or a workspace name (lowercase)")
    );
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(document.activeElement).toBe(q("login-workspace"));
    expect((q("login-password") as HTMLInputElement).value).toBe("correct-horse");

    // 2) 접힌 상태에서 워크스페이스 모양 400 -> 자동으로 펼치고 초점은 워크스페이스 칸.
    click("login-workspace-toggle");
    expect(q("login-workspace")).toBeNull();
    login.mockRejectedValueOnce(
      new ApiError(400, "workspace must be a workspace id (uuid) or a workspace name (lowercase)")
    );
    await submitForm();
    await vi.waitFor(() => expect(q("login-workspace")).not.toBeNull());
    expect(q("login-workspace-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(q("login-workspace"));

    // 3) 워크스페이스 문장이 아닌 일반 400 -> 접힌 상태 유지, 초점은 들어가기 단추.
    click("login-workspace-toggle");
    expect(q("login-workspace")).toBeNull();
    login.mockRejectedValueOnce(new ApiError(400, "body shape rejected"));
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(q("login-workspace")).toBeNull();
    expect(document.activeElement).toBe(q("login-submit"));

    // 4) 회귀: 429 · 네트워크는 들어가기 단추, 401은 비밀번호 칸(비밀번호 비움).
    login.mockRejectedValueOnce(new ApiError(429, "too many attempts"));
    await submitForm();
    await vi.waitFor(() =>
      expect(q("login-error")?.textContent).toBe("시도가 너무 많아요. 잠시 뒤에 다시 해 보세요.")
    );
    expect(document.activeElement).toBe(q("login-submit"));

    login.mockRejectedValueOnce(new NetworkError("unreachable", 15_000));
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(document.activeElement).toBe(q("login-submit"));

    login.mockRejectedValueOnce(new ApiError(401, "invalid credentials"));
    await submitForm();
    await vi.waitFor(() =>
      expect(q("login-error")?.textContent).toBe(
        "이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요."
      )
    );
    expect(document.activeElement).toBe(q("login-password"));
    expect((q("login-password") as HTMLInputElement).value).toBe("");
  });

  it("clears the workspace value when collapsed so a collapsed login omits the workspace key and re-expanding is blank (#6515)", async () => {
    setServerBase("https://team.example.com");
    const fetchMock = vi.fn(
      async (_input: unknown, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
            realtimeWebSocketUrl: session.realtimeWebSocketUrl,
            member: session.member,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    const stubSession: SessionPort = {
      getAccessToken: () => null,
      getRefreshToken: () => null,
      getPersistedSession: () => null,
      applyLogin: () => {},
      applyRotation: () => {},
      markAuthExpired: () => {},
      clearSession: () => {},
    };
    installCoreHost({
      apiBase: () => "https://team.example.com",
      absoluteApiBase: () => "https://team.example.com",
      buildMode: () => "test",
      session: stubSession,
    });
    vi.stubGlobal("fetch", fetchMock);
    login.mockImplementation((...args: unknown[]) =>
      actualLogin.fn!(
        args[0] as string,
        args[1] as string,
        args[2] as string | undefined
      )
    );

    try {
      mount();
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "correct-horse");
      click("login-workspace-toggle");
      fill("login-workspace", "my-team");
      // 접으면 값이 비워져야 한다.
      click("login-workspace-toggle");
      expect(q("login-workspace")).toBeNull();

      await submitForm();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const init = fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined;
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      expect(body).toEqual({ email: "jihu@dawn.example", password: "correct-horse" });
      expect("workspace" in body).toBe(false);

      // 다시 펼치면 빈 칸이다.
      click("login-workspace-toggle");
      expect((q("login-workspace") as HTMLInputElement).value).toBe("");
    } finally {
      resetCoreHost();
    }
  });

  it("renders RuntimeBadge title from the dictionary with zero Hangul on English sign-in (#6515)", async () => {
    setServerBase("https://team.example.com");
    const enLocale = await createAppLocale(
      {
        readPreference: () => "en-US",
        writePreference: () => undefined,
        readDevice: () => ({ languages: ["ko-KR"] }),
      },
      { applyLang: () => undefined }
    );
    mount(vi.fn(), enLocale);
    openMore();
    const badgeTitle = q("runtime-badge")?.getAttribute("title") ?? "";
    expect(badgeTitle).toBe("Running in a browser tab");
    expect(badgeTitle).not.toMatch(/\p{Script=Hangul}/u);
  });

  it("links the focused workspace input to the 400 error message without duplicating default-workspace guidance (#6555)", async () => {
    setServerBase("https://team.example.com");
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "correct-horse");
    click("login-workspace-toggle");
    fill("login-workspace", "bad name");

    login.mockRejectedValueOnce(
      new ApiError(400, "workspace must be a workspace id (uuid) or a workspace name (lowercase)")
    );
    await submitForm();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());

    const wsInput = q("login-workspace")!;
    expect(document.activeElement).toBe(wsInput);
    expect(wsInput.getAttribute("aria-invalid")).toBe("true");
    const describedBy = (wsInput.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    expect(describedBy).toContain("connect-login-error-message");
    expect(describedBy).toContain("connect-workspace-hint");
    const errNode = document.getElementById("connect-login-error-message");
    expect(errNode?.textContent).toBe("워크스페이스 이름 또는 ID 형식이 아니에요.");

    // 비워 둘 때의 안내는 칸 아래 도움말 한 곳에만 보인다.
    const formText = document.querySelector('[data-testid="onboarding-sign-in"]')?.textContent ?? "";
    expect(formText.match(/비워 두면/g)?.length ?? 0).toBe(1);

    // 값을 다시 치면 워크스페이스 400 틀림 표시와 오류 낭독 연결이 풀린다.
    fill("login-workspace", "my-team");
    expect(q("login-workspace")?.getAttribute("aria-invalid")).toBeNull();
    expect(q("login-workspace")?.getAttribute("aria-describedby")).toBe("connect-workspace-hint");
  });

  it("applies keep-all and anywhere overflow-wrap on shared OnboardingFieldBlock help text (#6555)", async () => {
    setServerBase("https://team.example.com");
    mount();
    click("login-workspace-toggle");
    const hint = document.getElementById("connect-workspace-hint");
    expect(hint).not.toBeNull();
    const tokens = (hint?.className ?? "").split(/\s+/).filter(Boolean);
    expect(tokens).toContain("break-keep");
    expect(tokens).toContain("[overflow-wrap:anywhere]");

    const css = await compileTokensCss(tokens);
    expect(css).toContain("word-break: keep-all");
    expect(css).toContain("overflow-wrap: anywhere");
  });
});

async function joinFromLink(options: { name?: string; locale?: AppLocale } = {}) {
  window.history.replaceState(null, "", `/?code=${CODE}`);
  const onLoggedIn = vi.fn();
  mount(onLoggedIn, options.locale);
  fill("login-email", "jihu@dawn.example");
  fill("login-password", "new-pass");
  if (options.name !== undefined) fill("onboarding-profile-name", options.name);
  await submitForm();
  return onLoggedIn;
}

// ADR-0243 D9 · I-10 · 받아들임 10. 새로 고침은 화면을 내렸다가 다시 세우는 것으로 본다(진짜 새로 고침은
// `heldInvite.browser.test.ts`). 「0」은 이 탭의 두 저장소와 주소 어디에도 코드가 없다는 뜻이다.
describe("초대를 이 탭이 들고 있다가, 화면이 놓으면 지운다", () => {
  const left = () => JSON.stringify([{ ...sessionStorage }, { ...localStorage }, window.location.href, window.history.state]);
  const reload = () => {
    act(() => mountedRoot?.unmount());
    mountedHost?.remove();
    mount();
  };
  const hash = async (code: string) => {
    window.location.hash = `join?code=${code}`;
    await act(async () => {
      await vi.waitFor(() => expect(window.location.href).not.toContain(code));
    });
  };
  const companies = ["OpenAI", "Anthropic", "xAI"].map((label, i) => ({
    label, key: "company:" + label.toLowerCase(), noticeVersion: i + 1,
  }));
  const preview = () => act(async () => { await vi.advanceTimersByTimeAsync(301); });
  it.each([[0, 0], [1, 1], [3, 0], [3, 2]])("회사 %i개, 스위치 %i번 누른 뒤 참여해요", async (count, clicks) => {
    const shown = companies.slice(0, count);
    previewJoin.mockResolvedValue(shown);
    vi.useFakeTimers();
    try {
      window.history.replaceState(null, "", `/?code=${CODE}`);
      mount();
      await preview();
      const panel = q("consent-join");
      expect(!!panel).toBe(count > 0);
      if (panel) {
        expect(panel.textContent).toBe("팀의 AI가 내 글도 읽기답에 필요한 글을 AI 회사로 보내요");
        const toggle = panel.querySelector<HTMLElement>('[role="switch"]')!;
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        act(() => panel.querySelector<HTMLElement>("[aria-expanded]")!.click());
        expect(panel.textContent).toContain(shown.map(item => item.label).join(", "));
        for (let i = 0; i < clicks; i++) act(() => toggle.click());
      }
      // 미리 읽기는 코드를 어디에도 더 남기지 않는다: 들고 있는 한 자리뿐이다.
      expect(left().split(CODE)).toHaveLength(2);
      expect(sessionStorage.getItem("momo.join.invite.v1")).toContain(CODE);
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "new-pass");
      await submitForm();
      expect(joinWithInvite.mock.calls[0][4]).toEqual(count ? {
        locale: "ko-KR", choices: shown.map(({ key, noticeVersion }) => ({ key, noticeVersion, allowed: clicks === 1 })),
      } : undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("오프라인에는 미리 보지 않고 다시 연결되면 꺼진 채로 보여요", async () => {
    online = false;
    previewJoin.mockResolvedValue(companies);
    vi.useFakeTimers();
    try {
      window.history.replaceState(null, "", `/?code=${CODE}`);
      mount();
      await preview();
      expect(previewJoin).not.toHaveBeenCalled();
      expect(q("consent-join")).toBeNull();
      online = true;
      act(() => { window.dispatchEvent(new Event("online")); });
      await preview();
      expect(q("consent-join")?.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("다른 코드로 바꾸면 앞 선택을 버리고 늦은 응답도 무시해요", async () => {
    let finish!: (value: typeof companies) => void;
    previewJoin.mockResolvedValueOnce(companies).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(companies);
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    const toggle = () => q("consent-join")?.querySelector<HTMLElement>('[role="switch"]');
    await act(async () => { await vi.waitFor(() => expect(previewJoin).toHaveBeenCalledTimes(1)); });
    act(() => toggle()!.click());
    await hash("Zq7-_kW2mN8vB4xC1yT6uR3e");
    expect(toggle()).toBeFalsy();
    await vi.waitFor(() => expect(previewJoin).toHaveBeenCalledTimes(2));
    await hash(CODE);
    await act(async () => { await vi.waitFor(() => expect(previewJoin).toHaveBeenCalledTimes(3)); });
    await act(async () => finish(companies.slice(0, 1)));
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    act(() => q("consent-join")!.querySelector<HTMLElement>("[aria-expanded]")!.click());
    expect(q("consent-join")?.textContent).toContain("OpenAI, Anthropic, xAI");
  });

  /** 참여 걸음까지 오는 길. */
  const ARRIVALS: [string, () => Promise<void> | void][] = [
    ["새로 연 주소", () => {
      window.history.replaceState(null, "", `/#join?code=${CODE}`);
      mount();
    }],
    ["열려 있던 탭에서 # 뒤만", async () => {
      mount();
      await hash(CODE);
    }],
    ["첫 화면에 붙여 넣은 이 서버의 초대", () => {
      mount();
      submitEntry(`아침상자에 초대해요\n${window.location.origin}/join?code=${CODE}`);
    }],
  ];
  /** 참여 걸음을 떠나는 길. */
  const DEPARTURES: [string, () => Promise<void> | void][] = [
    ["참여", async () => {
      await submitForm();
      await vi.waitFor(() => expect(joinWithInvite).toHaveBeenCalledWith(CODE, "jihu@dawn.example", "new-pass", undefined, undefined));
    }],
    ["이름만 저장하지 못한 참여", async () => {
      changeMyDisplayName.mockRejectedValue(new ApiError(500, "engine boom"));
      fill("onboarding-profile-name", "지후");
      await submitForm();
      await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    }],
    ["로그인 걸음", () => click("join-sign-in-link")],
    ["로그인", async () => {
      click("join-sign-in-link");
      fill("login-password", "pass");
      await submitForm();
      expect(login).toHaveBeenCalledTimes(1);
    }],
    ["이미 쓴 초대라서 넘어간 로그인 걸음", async () => {
      joinWithInvite.mockRejectedValue(new ApiError(409, "invite code was already redeemed by this member"));
      await submitForm();
      await vi.waitFor(() => expect(q("onboarding-sign-in")).not.toBeNull());
    }],
    ["그 사이 끝난 초대", async () => {
      joinWithInvite.mockRejectedValue(new ApiError(410, "invite code is expired"));
      await submitForm();
      await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    }],
    ["링크 다시 넣기", async () => {
      joinWithInvite.mockRejectedValue(new ApiError(403, "human is not eligible to join"));
      await submitForm();
      await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
      expect(left()).toContain(CODE);
      act(() => (q("login-error")?.querySelector("button") as HTMLButtonElement).click());
    }],
    ["다른 서버의 초대", () => {
      click("onboarding-back");
      submitEntry(INVITE_LINK);
      expect(q("connect-server-chip-host")?.textContent).toBe("team.example.com");
    }],
    ["첫 소유자 링크", () => {
      click("onboarding-back");
      submitEntry(`https://team.example.com/claim/${CLAIM_TOKEN}`);
      expect(navigateTo).toHaveBeenCalledTimes(1);
    }],
  ];

  describe.each(ARRIVALS)("%s", (_, arrive) => {
    it("새로 고쳐도 참여 걸음이 서고, 그 초대로 참여한다", async () => {
      await arrive();
      expect(q("onboarding-join")).not.toBeNull();
      expect(window.location.href).not.toContain(CODE);
      reload();
      reload();
      expect(q("onboarding-join")).not.toBeNull();
      expect(guideLine()).toBe("초대를 받았어요.");
      expect(q("connect-server-chip-host")?.textContent).toBe(window.location.host);
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "new-pass");
      await submitForm();
      expect(joinWithInvite).toHaveBeenCalledWith(CODE, "jihu@dawn.example", "new-pass", undefined, undefined);
      expect(left()).not.toContain(CODE);
    });

    it.each(DEPARTURES)("%s 뒤에는 이 탭에 코드가 0이다", async (__, leave) => {
      await arrive();
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "new-pass");
      expect(left()).toContain(CODE);
      await leave();
      expect(left()).not.toContain(CODE);
      reload();
      expect(q("onboarding-join")).toBeNull();
    });
  });

  it("「뒤로」는 놓는 것이 아니다: 첫 화면에서 새로 고쳐도 참여 걸음으로 돌아온다", () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    click("onboarding-back");
    expect(q("onboarding-welcome")).not.toBeNull();
    reload();
    expect(q("onboarding-join")).not.toBeNull();
  });

  it("30분이 지나면 탭에서는 지우고, 채우던 화면은 그대로 두어 참여할 수 있다", async () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    vi.useFakeTimers();
    try {
      mount();
      fill("login-email", "jihu@dawn.example");
      fill("login-password", "new-pass");
      act(() => void vi.advanceTimersByTime(INVITE_HOLD_MS));
      expect(left()).not.toContain(CODE);
      expect((q("login-email") as HTMLInputElement).value).toBe("jihu@dawn.example");
    } finally {
      vi.useRealTimers();
    }
    await submitForm();
    expect(joinWithInvite).toHaveBeenCalledWith(CODE, "jihu@dawn.example", "new-pass", undefined, undefined);
  });

  it("참여하는 사이 온 다른 초대는 남는다", async () => {
    const second = "Zq7-_kW2mN8vB4xC1yT6uR3e";
    let answer = (_: unknown) => {};
    joinWithInvite.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "new-pass");
    await submitForm();
    await hash(second);
    await act(async () => answer({ ...session, createdMember: true }));
    expect(left()).not.toContain(CODE);
    expect(pageInvite()?.inviteCode).toBe(second);
  });

  // 앞 초대의 거절이 늦게 오면, 그 사이 선 멀쩡한 초대의 화면에 붙거나(410) 그 초대를 지운 채 로그인으로 넘어갔다(409).
  it.each([
    [410, "invite code is revoked"],
    [409, "invite code was already redeemed by this member"],
    [500, "engine boom"],
  ])("먼저 보낸 초대의 늦은 거절(%i)은 그 사이 온 초대의 화면에 붙지 않는다", async (status, message) => {
    const second = "Zq7-_kW2mN8vB4xC1yT6uR3e";
    let refuse = (_: unknown) => {};
    joinWithInvite.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "new-pass");
    await submitForm();
    await hash(second);
    await act(async () => refuse(new ApiError(status, message)));

    expect(q("onboarding-join")).not.toBeNull();
    expect(q("login-error")).toBeNull();
    expect(guideLine()).toBe("초대를 받았어요.");
    expect(pageInvite()?.inviteCode).toBe(second);
    // 기다리던 단추가 풀려서 그대로 다시 누르면 새 초대로 간다.
    await submitForm();
    expect(joinWithInvite).toHaveBeenLastCalledWith(second, "jihu@dawn.example", "new-pass", undefined, undefined);
  });

  it("같은 초대를 한 번 더 연 것은 다른 초대가 아니다: 거절을 그대로 말한다", async () => {
    let refuse = (_: unknown) => {};
    joinWithInvite.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "new-pass");
    await submitForm();
    await hash(CODE);
    await act(async () => refuse(new ApiError(410, "invite code is revoked")));
    expect(q("login-error")?.textContent).toContain("회수된 초대예요.");
    expect(left()).not.toContain(CODE);
  });

  // 되살리기가 늦으면 로그인 화면이 먼저 초대를 받는다. 그 뒤에 선 셸이 확인 창으로 이어 받아야 한다.
  it("늦게 되살아난 로그인은 초대를 지우지 않는다", async () => {
    let restored = (_: unknown) => {};
    restoreSession.mockReturnValue(new Promise((resolve) => (restored = resolve)));
    applyLogin(session);
    window.history.replaceState(null, "", `/?code=${CODE}`);
    vi.useFakeTimers();
    try {
      mountGate();
      expect(q("session-restoring")).not.toBeNull();
      act(() => void vi.advanceTimersByTime(10_000));
      expect(q("onboarding-join")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
    await act(async () => restored(session));
    expect(q("signed-in-shell")).not.toBeNull();
    expect(pageInvite()?.inviteCode).toBe(CODE);
    expect(window.location.href).not.toContain(CODE);
  });
});

// ADR-0243 D9: 참여를 눌렀는데 그 사이 초대가 끝났으면 채운 칸은 두고 그렇게 말한다. 서버의 `InviteEnd` 하나마다 한 줄.
describe("참여를 누른 사이 끝난 초대", () => {
  it.each([
    [404, "invite code is invalid", undefined, "쓸 수 없는 초대 코드예요."],
    [410, "invite code is expired", undefined, "만료된 초대예요."],
    [410, "invite code is revoked", undefined, "회수된 초대예요."],
    [409, "invite code is exhausted", undefined, "사용 횟수가 모두 찬 초대예요."],
    [400, "guest invites are paused", "guest_invites_paused", "게스트 초대는"],
  ])("%i %s: 「이 초대는 지금 쓸 수 없어요」와 까닭을 말하고 칸은 그대로다", async (status, message, code, reason) => {
    joinWithInvite.mockRejectedValue(new ApiError(status, message, code));
    await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(q("onboarding-join")).not.toBeNull();
    expect(guideLine()).toBe("이 초대는 지금 쓸 수 없어요.");
    expect(q("login-error")?.textContent).toContain(reason);
    expect(q("login-error")?.textContent).toContain("링크 다시 넣기");
    for (const [field, value] of [["login-email", "jihu@dawn.example"], ["login-password", "new-pass"], ["onboarding-profile-name", "지후"]] as const) {
      expect((q(field) as HTMLInputElement).value, field).toBe(value);
    }
  });

  it.each([
    [403, "member is banned from this workspace"],
    [409, "email is unavailable for this invite"],
    [409, "handle is already in use"],
    [429, "rate limit exceeded"],
    [500, "boom"],
  ])("%i %s: 초대가 끝난 것이 아니면 그렇게 말하지 않고 초대도 놓지 않는다", async (status, message) => {
    joinWithInvite.mockRejectedValue(new ApiError(status, message));
    await joinFromLink();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(guideLine()).toBe("초대로 들어가지 못했어요.");
    expect(pageInvite()?.inviteCode).toBe(CODE);
  });
});

describe("D1′ 초대 수락 한 화면 (#2810 OB2-4)", () => {
  it("needs exactly one input screen when a link opened it", async () => {
    const watch = watchInputScreens();
    const onLoggedIn = await joinFromLink({ name: "지후" });
    changeMyDisplayName.mockResolvedValue({ ...session.member, displayName: "지후" });
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    watch.stop();
    expect(watch.seen).toEqual(["join"]);
  });

  it("greets with 기쁨 코메토 and asks email, new password and name on one screen", () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    expect(guideExpression()).toBe("happy");
    expect(guideLine()).toBe("초대를 받았어요.");
    expect(q("cometto-guide-detail")?.textContent).toBe("세 칸만 채우면 바로 들어가요.");
    expect(q("login-email")).not.toBeNull();
    expect(q("login-password")?.getAttribute("autocomplete")).toBe("new-password");
    expect(q("onboarding-profile-name")).not.toBeNull();
    expect(document.querySelector('label[for="onboarding-profile-name"]')?.textContent).toContain(
      "선택"
    );
    expect(q("login-submit")?.textContent).toBe("팀에 참여");
    expect(q("join-sign-in-link")).not.toBeNull();
  });

  it("joins, saves the name, and lands with the renamed member", async () => {
    changeMyDisplayName.mockResolvedValue({ ...session.member, displayName: "지후" });
    const onLoggedIn = await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(joinWithInvite).toHaveBeenCalledWith(CODE, "jihu@dawn.example", "new-pass", undefined, undefined);
    expect(changeMyDisplayName).toHaveBeenCalledWith(session.member.workspaceId, "지후");
    expect(onLoggedIn.mock.calls[0]?.[0].member.displayName).toBe("지후");
  });

  it("joins without a PATCH when the name is left empty", async () => {
    const onLoggedIn = await joinFromLink();
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(changeMyDisplayName).not.toHaveBeenCalled();
    expect(onLoggedIn).toHaveBeenCalledWith({ ...session, createdMember: true });
  });

  it("writes the fresh-signup marker at join success, once, before the name is saved", async () => {
    const writes: string[] = [];
    const orig = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === FRESH_SIGNUP_SLOT) writes.push(value);
      return orig.call(this, key, value);
    });
    let patchedAfter = -1;
    changeMyDisplayName.mockImplementation(async () => {
      patchedAfter = writes.length;
      return { ...session.member, displayName: "지후" };
    });
    try {
      const onLoggedIn = await joinFromLink({ name: "지후" });
      await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
      expect(writes).toHaveLength(1);
      expect(patchedAfter).toBe(1);
      expect(JSON.parse(writes[0] ?? "null")).toEqual({
        workspaceId: session.member.workspaceId,
        memberId: session.member.id,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps personal local-agent first-run stage pending even when the team already has an active agent (#6616)", async () => {
    fetchRoster.mockResolvedValue([
      { id: "a1", workspaceId: session.member.workspaceId, kind: "agent", status: "active", displayName: "김인턴", handle: "intern", channelCount: 1, channelIds: [], capabilities: [] },
    ]);
    const onLoggedIn = await joinFromLink();
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
    expect(readPhoneLinkCard(session.member.workspaceId)).toBe("pending");
  });

  it("keeps AI 연결 when the team has no active agent, or when the directory did not answer", async () => {
    fetchRoster.mockResolvedValue([
      { id: "a1", workspaceId: session.member.workspaceId, kind: "agent", status: "suspended", displayName: "김인턴", handle: "intern", channelCount: 1, channelIds: [], capabilities: [] },
    ]);
    const onLoggedIn = await joinFromLink();
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    sessionStorage.clear();
    fetchRoster.mockRejectedValue(new NetworkError("unreachable", 15_000));
    const again = await joinFromLink();
    await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(1));
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
  });

  it("lands an existing member (createdMember false) without renaming", async () => {
    joinWithInvite.mockResolvedValue({ ...session, createdMember: false });
    const onLoggedIn = await joinFromLink({ name: "다른 이름" });
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(changeMyDisplayName).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(FRESH_SIGNUP_SLOT)).toBeNull();
  });

  it("does not block the join on a name-save failure, and says where to change it", async () => {
    changeMyDisplayName.mockRejectedValue(new ApiError(500, "engine boom"));
    const onLoggedIn = await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    expect(q("onboarding-profile-banner")?.textContent).toContain(
      "설정 › 프로필에서 언제든 바꿀 수 있어요"
    );
    expect(guideExpression()).toBe("flustered");
    expect(guideLine()).toBe("팀에는 들어왔는데 이름을 저장하지 못했어요.");
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(q("onboarding-back")).toBeNull();
    expect(q("join-sign-in-link")).toBeNull();
    expect((q("login-email") as HTMLInputElement).readOnly).toBe(true);
    expect(q("login-submit")?.textContent).toBe("계속");
    expect(focused()).toBe("onboarding-profile-name");
    await submitForm();
    expect(onLoggedIn).toHaveBeenCalledWith({ ...session, createdMember: true });
  });

  it("re-arms the save when the name is edited after a failure", async () => {
    changeMyDisplayName.mockRejectedValueOnce(new ApiError(500, "engine boom"));
    const onLoggedIn = await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    changeMyDisplayName.mockResolvedValue({ ...session.member, displayName: "한지후2" });
    fill("onboarding-profile-name", "한지후2");
    expect(q("onboarding-profile-banner")).toBeNull();
    expect(q("login-submit")?.textContent).toBe("팀에 참여");
    await submitForm();
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(changeMyDisplayName).toHaveBeenLastCalledWith(session.member.workspaceId, "한지후2");
    expect(joinWithInvite).toHaveBeenCalledTimes(1);
  });

  it("다시 시도 re-sends the current name", async () => {
    changeMyDisplayName.mockRejectedValueOnce(new ApiError(500, "engine boom"));
    const onLoggedIn = await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    changeMyDisplayName.mockResolvedValue({ ...session.member, displayName: "지후" });
    const retry = q("onboarding-profile-banner")?.querySelector("button") as HTMLButtonElement;
    await act(async () => retry.click());
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(changeMyDisplayName).toHaveBeenCalledTimes(2);
  });

  it("rejects a 101-character name before joining", async () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    fill("onboarding-profile-name", "가".repeat(101));
    expect(q("onboarding-profile-name-error")?.textContent).toBe(
      "표시 이름은 100자까지 쓸 수 있어요."
    );
    expect((q("login-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(joinWithInvite).not.toHaveBeenCalled();
  });

  it("shows the paused guest invite notice in English without Hangul", async () => {
    const locale = await createAppLocale({
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["ko-KR"] }),
    }, { applyLang: () => undefined });
    joinWithInvite.mockRejectedValue(
      new ApiError(400, "Guest invites paused", "guest_invites_paused")
    );

    await joinFromLink({ locale });

    const banner = q("login-error");
    expect(banner?.textContent).toContain(
      "Guest invites are paused until per-channel invites are ready. Contact a workspace admin."
    );
    expect(banner?.textContent).not.toMatch(/\p{Script=Hangul}/u);
  });

  it("puts a code verdict in place, with 당황 and a way back to paste a new link", async () => {
    joinWithInvite.mockRejectedValue(new ApiError(404, "invite not found"));
    await joinFromLink();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(q("onboarding-join")).not.toBeNull();
    expect(guideExpression()).toBe("flustered");
    expect(guideLine()).toBe("이 초대는 지금 쓸 수 없어요.");
    expect(q("login-error")?.textContent).toContain("쓸 수 없는 초대 코드");
    const relink = q("login-error")?.querySelector("button") as HTMLButtonElement;
    expect(relink.textContent).toBe("링크 다시 넣기");
    act(() => relink.click());
    expect(q("onboarding-welcome")).not.toBeNull();
    expect(focused()).toBe("connect-entry");
  });

  it("sends an already-redeemed invite to D1 on the same server, as guidance not a failure", async () => {
    joinWithInvite.mockRejectedValue(new ApiError(409, "invite already redeemed by this email"));
    await joinFromLink();
    await vi.waitFor(() => expect(q("onboarding-sign-in")).not.toBeNull());
    expect(q("login-error")?.textContent).toContain("로그인하세요");
    expect(guideExpression()).toBe("idle");
  });

  it("keeps a transport failure on D1′ with a retry", async () => {
    joinWithInvite.mockRejectedValue(new NetworkError("unreachable", 15_000));
    await joinFromLink();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("login-error")?.textContent).toContain("다시 시도");
    expect((q("login-password") as HTMLInputElement).value).toBe("new-pass");
  });

  // ADR-0215 D2 (#4593): the join password is held to the new-password rule and
  // the server names the rule. The invite is still good, so the screen says what
  // to fix in the field instead of sending the person to ask an admin for a new
  // invite, and it keeps what they typed so they can edit it.
  it("tells a refused join password the rule it broke, in place, with the fields kept", async () => {
    joinWithInvite.mockRejectedValue(
      new ApiError(
        400,
        "password must be at least 10 characters",
        "password_too_short"
      )
    );
    await joinFromLink();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("login-error")?.textContent).toContain("10자 이상");
    expect(q("login-error")?.textContent).not.toContain("초대 링크");
    expect(q("login-error")?.querySelector("button")).toBeNull();
    expect((q("login-password") as HTMLInputElement).value).toBe("new-pass");
  });

  it("keeps the invite when 뒤로 leaves a link-opened D1′, and 계속 returns to it", () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    click("onboarding-back");
    expect(q("onboarding-welcome")).not.toBeNull();
    expect(guideLine()).toBe("초대 코드를 받았어요. 어느 팀 서버인가요?");
    click("connect-entry-submit");
    expect(q("onboarding-join")).not.toBeNull();
  });

  it("drops the invite on 링크 다시 넣기 after a code verdict", async () => {
    joinWithInvite.mockRejectedValue(new ApiError(404, "invite not found"));
    await joinFromLink();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    act(() => (q("login-error")?.querySelector("button") as HTMLButtonElement).click());
    expect(guideLine()).toBe("어디로 들어갈까요?");
    click("connect-entry-submit");
    expect(q("onboarding-sign-in")).not.toBeNull();
  });

  it("says it is saving the name, not joining, while a name retry runs", async () => {
    changeMyDisplayName.mockRejectedValueOnce(new ApiError(500, "engine boom"));
    await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    changeMyDisplayName.mockImplementation(() => new Promise(() => undefined));
    const retry = q("onboarding-profile-banner")?.querySelector("button") as HTMLButtonElement;
    await act(async () => retry.click());
    expect(guideExpression()).toBe("thinking");
    expect(guideLine()).toBe("이름을 저장하고 있어요.");
  });

  it("offers 로그인 for someone who already has an account here", () => {
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mount();
    click("join-sign-in-link");
    expect(q("onboarding-sign-in")).not.toBeNull();
    expect(q("onboarding-dots-label")?.textContent).toBe("1단계 중 1단계");
  });
});

describe("join session hold (BZ-6b, kept through the merge)", () => {
  it("releases the hold once when the join lands without a name", async () => {
    releaseSessionRestoreMock.mockClear();
    const onLoggedIn = await joinFromLink();
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(releaseSessionRestoreMock).toHaveBeenCalledTimes(1);
    expect(sessionRestoreHeld()).toBe(false);
  });

  it("releases the hold once when the name is saved", async () => {
    changeMyDisplayName.mockResolvedValue({ ...session.member, displayName: "지후" });
    releaseSessionRestoreMock.mockClear();
    const onLoggedIn = await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(releaseSessionRestoreMock).toHaveBeenCalledTimes(1);
    expect(sessionRestoreHeld()).toBe(false);
  });

  it("holds through a name-save failure and releases once on 계속", async () => {
    changeMyDisplayName.mockRejectedValue(new ApiError(500, "engine boom"));
    await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    expect(sessionRestoreHeld()).toBe(true);
    releaseSessionRestoreMock.mockClear();
    await submitForm();
    expect(releaseSessionRestoreMock).toHaveBeenCalledTimes(1);
    expect(sessionRestoreHeld()).toBe(false);
  });

  it("releases the hold once on unmount mid-flow", async () => {
    changeMyDisplayName.mockRejectedValue(new ApiError(500, "engine boom"));
    await joinFromLink({ name: "지후" });
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    releaseSessionRestoreMock.mockClear();
    act(() => {
      mountedRoot?.unmount();
      mountedRoot = null;
    });
    expect(releaseSessionRestoreMock).toHaveBeenCalledTimes(1);
    expect(sessionRestoreHeld()).toBe(false);
  });

  it("releases the hold on a failed join", async () => {
    joinWithInvite.mockRejectedValue(new ApiError(404, "invite not found"));
    await joinFromLink();
    await vi.waitFor(() => expect(q("login-error")).not.toBeNull());
    expect(sessionRestoreHeld()).toBe(false);
  });

  it("keeps D1′ on screen after join applyLogin instead of restoring the shell", async () => {
    joinWithInvite.mockImplementation(async () => {
      applyLogin(session);
      return { ...session, createdMember: true };
    });
    changeMyDisplayName.mockRejectedValue(new ApiError(500, "engine boom"));
    window.history.replaceState(null, "", `/?code=${CODE}`);
    mountGate();
    fill("login-email", "jihu@dawn.example");
    fill("login-password", "new-pass");
    fill("onboarding-profile-name", "지후");
    await submitForm();
    await vi.waitFor(() => expect(q("onboarding-profile-banner")).not.toBeNull());
    expect(q("onboarding-join")).not.toBeNull();
    expect(q("session-restoring")).toBeNull();
    expect(q("signed-in-shell")).toBeNull();
    expect(restoreSession).not.toHaveBeenCalled();
  });

  it("starts a restore after applyLogin when nothing holds it", async () => {
    mountGate();
    await act(async () => {
      applyLogin(session);
    });
    await vi.waitFor(() => {
      expect(restoreSession).toHaveBeenCalled();
    });
  });

  it("does not start restore while the join hold is on", async () => {
    mountGate();
    await act(async () => {
      holdSessionRestore();
      applyLogin(session);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(restoreSession).not.toHaveBeenCalled();
    expect(q("session-restoring")).toBeNull();
  });
});

// 지키는 것(#6919, 위쪽 띠 시안 12-11 B-2 · C-3): 로그인 열의 업데이트 · 오프라인 · 세션 안내는 한 벌의 둥근 안내 줄이고(같은 부품 · 같은 값),
// 업데이트 → 오프라인 → 세션 안내 차례로 열 간격 그대로 쌓인다. 기기가 오프라인이면 「서버에 닿지 못했어요」는 서지 않고(오프라인 안내 하나만),
// 사실은 남아 온라인으로 돌아오면 다시 선다. 만료 · 서버를 바꿔 끝남은 오프라인이어도 선다.
describe("로그인 열의 안내 줄 한 벌 (#6919)", () => {
  const NOTICE_IDS = ["connect-update-notice", "connect-offline", "boot-unreachable-notice", "session-expired-notice", "server-switch-signed-out-notice"];

  afterEach(() => {
    act(() => {
      clearSessionNotices();
      resetUpdateStoreForTest();
    });
  });

  function mountWithNotices(): HTMLElement {
    setServerBase("https://team.example.com");
    const host = document.createElement("div");
    document.body.append(host);
    mountedHost = host;
    mountedRoot = createRoot(host);
    act(() => {
      mountedRoot?.render(
        inKorean(
          createElement(ConnectPage, {
            onLoggedIn: () => undefined,
            sessionNotice: createElement(SessionNotice, { onRetryRestore: vi.fn() }),
          })
        )
      );
    });
    return host;
  }

  function goOffline(): void {
    act(() => {
      online = false;
      window.dispatchEvent(new Event("offline"));
    });
  }

  function goOnline(): void {
    act(() => {
      online = true;
      window.dispatchEvent(new Event("online"));
    });
  }

  const standing = () => NOTICE_IDS.filter((id) => q(id) !== null);

  it("업데이트 · 오프라인 · 세션 안내가 같은 둥근 줄로, 업데이트 → 오프라인 → 세션 차례로 서버 칩 아래 · 이메일 칸 위에 선다", () => {
    seedUpdateStateForTest({
      kind: "available",
      update: { version: "0.1.48", currentVersion: "0.1.47", notes: "", publishedAt: "2026-12-12T00:00:00Z" },
    });
    markSessionExpiredNotice();
    mountWithNotices();
    goOffline();
    expect(standing()).toEqual(["connect-update-notice", "connect-offline", "session-expired-notice"]);
    const rows = standing().map((id) => q(id) as HTMLElement);
    // 열 간격(--spacing-4) 그대로: 세 줄이 같은 부모(열의 화면 칸) 아래 형제로 서고 감싸는 상자가 없다.
    const parent = q("login-email")?.closest("form")?.parentElement ?? null;
    expect(parent).not.toBeNull();
    expect(q("onboarding-sign-in")?.contains(parent)).toBe(true);
    for (const row of rows) expect(row.parentElement, row.dataset.testid).toBe(parent);
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i - 1].compareDocumentPosition(rows[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(q("connect-server-chip")!.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rows[rows.length - 1].compareDocumentPosition(q("login-email")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 같은 부품 · 같은 값: 둥근 안내 띠 · 서버 줄의 면(--surface + --elevation-rest). 각진 회색 띠(bar · --surface-hover)는 남지 않는다.
    for (const row of rows) {
      const classes = row.className.split(/\s+/);
      expect(row.getAttribute("data-inline-banner-variant"), row.dataset.testid).toBe("band");
      expect(classes, row.dataset.testid).toEqual(expect.arrayContaining(["rounded-lg", "bg-surface", "shadow-sm"]));
      expect(classes, row.dataset.testid).not.toContain("bg-surface-muted");
      expect(classes, row.dataset.testid).not.toContain("bg-surface-hover");
    }
    // 업데이트 단추는 세션 안내 「다시 시도」와 같은 단추(서버 줄 「선택」의 onboarding-action-sm).
    const updateButton = q("connect-update-notice")?.querySelector("button");
    expect(updateButton?.textContent).toBe("지금 업데이트");
    expect(updateButton?.className.split(/\s+/)).toContain("onboarding-action-sm");
    // 문장은 사전 문장 그대로이고 화면에서만 첫 문장(굵게)과 나머지(보조 줄)로 나뉜다.
    const offline = q("connect-offline");
    expect(offline?.querySelector("[data-inline-banner-message]")?.textContent).toBe("오프라인이에요. ");
    expect(offline?.querySelector("[data-inline-banner-detail]")?.textContent).toBe("네트워크가 연결되면 다시 시도하세요.");
    expect(offline?.textContent).toBe("오프라인이에요. 네트워크가 연결되면 다시 시도하세요.");
  });

  it("기기가 오프라인이면 서버 안내는 서지 않고 오프라인 안내 하나만 선다. 온라인으로 돌아오면 서버 안내가 다시 선다", () => {
    markBootUnreachableNotice();
    mountWithNotices();
    expect(standing()).toEqual(["boot-unreachable-notice"]);
    goOffline();
    expect(standing()).toEqual(["connect-offline"]);
    // 사실은 남는다: 그리기만 쉰다.
    expect(getBootUnreachableNotice()).toBe(true);
    goOnline();
    expect(standing()).toEqual(["boot-unreachable-notice"]);
    expect(q("boot-unreachable-notice")?.querySelector("button")?.textContent).toBe("다시 시도");
  });

  it("처음부터 오프라인으로 열려도 서버 안내는 서지 않는다", () => {
    online = false;
    markBootUnreachableNotice();
    mountWithNotices();
    expect(standing()).toEqual(["connect-offline"]);
    goOnline();
    expect(standing()).toEqual(["boot-unreachable-notice"]);
  });

  it.each([
    { name: "만료", mark: () => markSessionExpiredNotice(), testId: "session-expired-notice" },
    {
      name: "서버를 바꿔 끝남",
      mark: () => markServerSwitchSignedOutNotice("https://old.oort.test"),
      testId: "server-switch-signed-out-notice",
    },
  ])("$name 안내는 오프라인이어도 오프라인 안내 아래에 그대로 선다", ({ mark, testId }) => {
    mark();
    markBootUnreachableNotice();
    mountWithNotices();
    goOffline();
    expect(standing()).toEqual(["connect-offline", testId]);
  });
});
