// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { SettingsRoute } from "./SettingsRoute";
import { SETTINGS_SECTIONS, settingsSectionLabel } from "./settingsNav";

vi.mock("@momo/core/features/auth/linkedDevices", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/auth/linkedDevices")>();
  return {
    ...actual,
    listLinkedDevices: vi.fn(async () => ({ devices: [] })),
    revokeLinkedDevice: vi.fn(),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER_ID = "00000000-0000-7000-8000-000000000101";

const navigate = vi.fn();

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return {
    ...actual,
    useNavigate: () => navigate,
  };
});

vi.mock("./WorkHostSection", () => ({
  WorkHostSection: () => createElement("div", { "data-testid": "section-code" }),
}));
vi.mock("./WorkspaceSection", () => ({
  WorkspaceSection: () =>
    createElement("div", { "data-testid": "section-workspace" }),
}));
vi.mock("./UsageSection", () => ({
  UsageSection: () => createElement("div", { "data-testid": "section-usage" }),
}));
vi.mock("./InviteSection", () => ({
  InviteSection: () =>
    createElement("div", { "data-testid": "section-members" }),
}));
vi.mock("./NotificationRulesSection", () => ({
  NotificationRulesSection: () =>
    createElement("div", { "data-testid": "section-notifications" }),
}));
// 단축키 페이지는 로컬 터미널 카드를 스스로 든다(#3615 S5a: 검색 중에는 터미널 목록을 숨기려고
// 한 컴포넌트가 둘 다 그린다). 그래서 이 한 목은 두 표지를 함께 낸다.
vi.mock("./ShortcutsSection", () => ({
  ShortcutsSection: () =>
    createElement(
      "div",
      { "data-testid": "section-shortcuts" },
      createElement("div", { "data-testid": "section-terminal" })
    ),
}));
vi.mock("./AppearanceSection", () => ({
  AppearanceSection: () =>
    createElement("div", { "data-testid": "section-appearance" }),
}));
vi.mock("@/features/updates/UpdateSection", () => ({
  UpdateSection: () =>
    createElement("div", { "data-testid": "section-updates" }),
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let ko: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  ko = await koreanLocale();
});

beforeEach(() => {
  navigate.mockReset();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  vi.unstubAllGlobals();
});

function rosterMember(): RosterMember {
  return {
    id: MEMBER_ID,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "한지후",
    handle: "jihu",
    role: "owner",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: MEMBER_ID,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

/**
 * 명령줄·AI 도구 페이지는 열자마자 서버에 묻는다(`GET …/dev-access`와 목록). 서버 쪽만 가짜로
 * 두고(HTTP `fetch`) 페이지와 코어는 진짜로 돌린다.
 */
function stubDevAccessFetch(): void {
  const answer = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/dev-access")) {
      return answer({ policy: "admins", canCreate: false, canManageAll: false });
    }
    if (url.includes("/dev-access/credentials")) return answer({ credentials: [] });
    return answer({ members: [], channels: [] });
  });
}

function mountRoute(path = "/settings"): HTMLElement {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  client.setQueryData(["roster", WS], [rosterMember()]);
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  const tree: ReactElement = createElement(LocaleProvider, {
    locale: ko,
    children: createElement(
      QueryClientProvider,
      { client },
      createElement(
        SessionProvider,
        { value: sessionValue() },
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(SettingsRoute)
        )
      )
    ),
  });
  act(() => mountedRoot?.render(tree));
  return host;
}

describe("SettingsRoute 전면 레이아웃", () => {
  it("앱 사이드바 토글과 닫기 대신 돌아가기를 그린다", () => {
    const host = mountRoute();
    expect(host.querySelector('[data-testid="settings-route"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="settings-back-to-app"]')?.textContent
    ).toContain("앱으로 돌아가기");
    expect(host.querySelector('[data-testid="open-sidebar-drawer"]')).toBeNull();
    expect(
      [...host.querySelectorAll("button")].some((el) => el.textContent === "닫기")
    ).toBe(false);
  });

  it("개인 그룹 최상단이 프로필이고 브라우저에는 12행이 세 그룹에 선다", () => {
    const host = mountRoute();
    const nav = host.querySelector('[data-testid="settings-nav"]');
    expect(nav?.textContent).toContain("개인");
    expect(nav?.textContent).toContain("워크스페이스");
    expect(nav?.textContent).toContain("앱·연결");
    const buttons = [
      ...host.querySelectorAll('[data-testid^="settings-nav-"]'),
    ].map((el) => el.getAttribute("data-testid"));
    // 브라우저에는 업데이트(데스크톱 전용)와 실행 호스트(서버 표면)가 없다. 기억은 서버 표면이 있다.
    expect(buttons).toEqual([
      "settings-nav-profile",
      "settings-nav-appearance",
      "settings-nav-notifications",
      "settings-nav-shortcuts",
      "settings-nav-devices",
      "settings-nav-security",
      "settings-nav-workspace",
      "settings-nav-members",
      "settings-nav-memory",
      "settings-nav-usage",
      "settings-nav-releaseNotes",
      "settings-nav-devTools",
      "settings-nav-aiHub",
    ]);
    // 닫힌 네 행(앱·외부 에이전트 연결·채널로 들어오는 주소·밖으로 보내는 알림)은 목차에 없다.
    for (const gone of ["agents", "plugins", "webhooks", "events", "account", "terminal", "link-previews"]) {
      expect(host.querySelector(`[data-testid="settings-nav-${gone}"]`), gone).toBeNull();
    }
  });

  it("목록 행은 앱 사이드바와 같은 sidebar-row이고 아이콘이 있으며 선택 행만 selected다", () => {
    const host = mountRoute();
    const profile = host.querySelector('[data-testid="settings-nav-profile"]') as HTMLElement;
    const appearance = host.querySelector('[data-testid="settings-nav-appearance"]') as HTMLElement;
    for (const row of [profile, appearance]) {
      expect(row.classList.contains("sidebar-row")).toBe(true);
      expect(row.querySelector("[data-row-icon] svg")).not.toBeNull();
    }
    expect(profile.classList.contains("sidebar-row-selected")).toBe(true);
    expect(appearance.classList.contains("sidebar-row-selected")).toBe(false);
    // 선·구분 상자 대신 그룹 라벨뿐이다: 목록 안에 <hr>·separator가 없다.
    const nav = host.querySelector('[data-testid="settings-nav"]')!;
    expect(nav.querySelector('hr, [role="separator"]')).toBeNull();
  });

  it("페이지 머리는 보이는 h1 하나이고, 프로필 외에는 범위 칩을 단다", () => {
    const host = mountRoute();
    expect(host.querySelectorAll("h1")).toHaveLength(1);
    expect(host.querySelector("h1")?.textContent).toBe("프로필");
    // 프로필의 「이 워크스페이스에서 보여요」 칩은 눈에서 뺐다(#4109). 낭독(sr-only)으로만 남는다.
    expect(host.querySelector('[data-testid="settings-scope-chip"]')).toBeNull();
    const sr = host.querySelector('[data-testid="settings-scope-sr"]') as HTMLElement;
    expect(sr.textContent).toBe("이 워크스페이스에서 보여요");
    expect(sr.className).toContain("sr-only");
    act(() => {
      (host.querySelector('[data-testid="settings-nav-appearance"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector("h1")?.textContent).toBe("모양");
    expect(host.querySelector('[data-testid="settings-scope-chip"]')?.textContent).toContain(
      "이 기기에만 저장돼요"
    );
  });

  it("진입 시 현재 섹션 버튼으로 포커스가 간다", () => {
    const root = mountRoute("/settings");
    expect(document.activeElement).toBe(
      root.querySelector('[data-testid="settings-nav-profile"]')
    );
    // 합친 옛 구획(account)은 그 구획이 들어간 프로필 행에 닿는다.
    const account = mountRoute("/settings?section=account");
    expect(document.activeElement).toBe(
      account.querySelector('[data-testid="settings-nav-profile"]')
    );
    const devices = mountRoute("/settings?section=devices");
    expect(document.activeElement).toBe(
      devices.querySelector('[data-testid="settings-nav-devices"]')
    );
  });

  it("기본 진입은 프로필이고 딥링크와 돌아가기가 유지된다", () => {
    const root = mountRoute("/settings");
    expect(
      root.querySelector('[data-testid="settings-nav-profile"]')?.getAttribute(
        "aria-current"
      )
    ).toBe("page");
    expect(root.querySelector("h1")?.textContent).toBe("프로필");
    const back = root.querySelector(
      '[data-testid="settings-back-to-app"]'
    ) as HTMLButtonElement;
    // 앱 안에서 쌓인 항목 위(라우터 idx ≥ 1)면 한 칸 뒤로.
    window.history.pushState({ idx: 1 }, "", window.location.href);
    act(() => back.click());
    expect(navigate).toHaveBeenCalledWith(-1);
    // 설정이 앱의 첫 항목(idx 0: 딥링크·온보딩 뒤)이면 앱 밖이 아니라 홈으로 (#2938 ③).
    navigate.mockClear();
    window.history.replaceState({ idx: 0 }, "", window.location.href);
    act(() => back.click());
    expect(navigate).toHaveBeenCalledWith("/", { replace: true });
    expect(navigate).not.toHaveBeenCalledWith(-1);

    const account = mountRoute("/settings?section=account");
    expect(
      account
        .querySelector('[data-testid="settings-nav-profile"]')
        ?.getAttribute("aria-current")
    ).toBe("page");
    expect(account.querySelector('[data-testid="logout"]')).not.toBeNull();
    // 별칭은 프로필 한 페이지를 연다: 옛 「계정」 페이지는 따로 없다.
    expect(account.querySelector("h1")?.textContent).toBe("프로필");
    expect(account.querySelector('[data-testid="profile-account-card"]')).not.toBeNull();
    expect(account.querySelector('[data-testid="workspace-leave"]')).not.toBeNull();
    expect(account.querySelectorAll('[data-testid="logout"]').length).toBe(1);

    const members = mountRoute("/settings?section=members");
    expect(members.querySelector('[data-testid="section-members"]')).not.toBeNull();
  });

  it("AI 허브 행은 설정 페이지를 바꾸지 않고 허브로 간다", () => {
    const host = mountRoute("/settings?section=profile");
    const row = host.querySelector('[data-testid="settings-nav-aiHub"]') as HTMLButtonElement;
    expect(row.textContent).toBe("AI");
    expect(row.querySelector("svg")).not.toBeNull();
    act(() => row.click());
    expect(navigate).toHaveBeenCalledWith("/ai/accounts");
    expect(host.querySelector("h1")?.textContent).toBe("프로필");
    expect(row.getAttribute("aria-current")).toBeNull();
    expect(host.querySelector('[data-testid="ai-hub-moved-link"]')).toBeNull();
    // 목차에 AI 관련 행은 이 하나뿐이다(#4141): 「AI 연결」 행은 걷었다.
    expect(host.querySelector('[data-testid="settings-nav-ai"]')).toBeNull();
    const aiRows = [...host.querySelectorAll('[data-testid^="settings-nav-"]')].filter((el) => /^AI/.test(el.textContent ?? ""));
    expect(aiRows).toHaveLength(1);
  });

  it("기억 줄은 「기억 열기」 링크 한 줄만 남고, 누르면 설정에서 들어왔다는 표지와 함께 기억 설정으로 간다 (#6679)", () => {
    const host = mountRoute("/settings?section=profile");
    const row = host.querySelector('[data-testid="settings-nav-memory"]') as HTMLButtonElement;
    expect(row.getAttribute("data-link")).toBe("memory-settings");
    expect(row.querySelector("svg")).not.toBeNull();
    act(() => row.click());
    expect(navigate).toHaveBeenCalledWith("/memory/settings", {
      state: { memorySettingsOrigin: "settings", memorySettingsCanGoBack: true },
    });
    expect(host.querySelector("h1")?.textContent).toBe("프로필");
    expect(row.getAttribute("aria-current")).toBeNull();
  });

  it("사이드바에서 기존 섹션에 모두 도달한다 (합친 페이지는 옛 본문을 이어 붙인다)", () => {
    const host = mountRoute("/settings?section=profile");
    expect(host.querySelector('[data-testid="logout"]')).not.toBeNull();
    const clicks: Array<[string, string[]]> = [
      ["settings-nav-devices", ["device-link-card"]],
      ["settings-nav-appearance", ["section-appearance"]],
      ["settings-nav-shortcuts", ["section-shortcuts", "section-terminal"]],
      ["settings-nav-notifications", ["section-notifications"]],
      ["settings-nav-workspace", ["section-workspace"]],
      ["settings-nav-members", ["section-members"]],
      ["settings-nav-usage", ["section-usage"]],
    ];
    for (const [navId, panelIds] of clicks) {
      act(() => {
        (host.querySelector(`[data-testid="${navId}"]`) as HTMLButtonElement).click();
      });
      for (const panelId of panelIds) {
        expect(host.querySelector(`[data-testid="${panelId}"]`), `${navId} → ${panelId}`).not.toBeNull();
      }
      // S5c: 옛 카드 껍질은 걷혔다. 어떤 페이지도 본문 전체를 카드 한 장에 얹지 않는다(각 페이지가 제 카드를 든다).
      expect(host.querySelector('[data-testid="settings-legacy-card"]'), navId).toBeNull();
    }
  });

  it.each([
    ["ai", "/ai/accounts"],
    ["agents", "/ai/external/agents"],
    ["plugins", "/ai/external/apps"],
    ["webhooks", "/ai/external/incoming"],
    ["events", "/ai/external/outgoing"],
    ["memory", "/memory/settings"],
    ["memory-settings", "/memory/settings"],
  ])("옛 딥링크 ?section=%s 는 %s 로 바꿔 보낸다 (AIH-8 · #6679)", (section, target) => {
    const client = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    mountedHost = host;
    mountedRoot = createRoot(host);
    act(() =>
      mountedRoot?.render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(
            QueryClientProvider,
            { client },
            createElement(
              SessionProvider,
              { value: sessionValue() },
              createElement(
                MemoryRouter,
                { initialEntries: [`/settings?section=${section}`] },
                createElement(
                  Routes,
                  null,
                  createElement(Route, { path: "/settings", element: createElement(SettingsRoute) }),
                  createElement(Route, { path: "*", element: createElement(LocationProbe) })
                )
              )
            )
          ),
        })
      )
    );
    expect(host.querySelector('[data-testid="settings-route"]')).toBeNull();
    expect(host.querySelector('[data-testid="location-probe"]')?.textContent).toBe(target);
  });

  it("합친 옛 구획 딥링크는 설정에 머물며 합쳐진 페이지를 연다", () => {
    for (const [legacy, nav] of [
      ["account", "settings-nav-profile"],
      ["link-previews", "settings-nav-appearance"],
      ["terminal", "settings-nav-shortcuts"],
    ]) {
      const host = mountRoute(`/settings?section=${legacy}`);
      expect(host.querySelector('[data-testid="settings-route"]'), legacy).not.toBeNull();
      expect(host.querySelector(`[data-testid="${nav}"]`)?.getAttribute("aria-current"), legacy).toBe("page");
    }
  });

  it("명령줄·AI 도구: 딥링크와 목차 클릭이 같은 페이지에 도착한다 (#4663)", async () => {
    stubDevAccessFetch();
    const devToolsItem = SETTINGS_SECTIONS.find((item) => item.id === "devTools")!;
    const label = settingsSectionLabel(devToolsItem, ko.service);
    // `?section=devTools`로 열면 그 행이 현재 행이고 머리가 그 이름이다.
    const linked = mountRoute("/settings?section=devTools");
    expect(linked.querySelector('[data-testid="dev-access-page"]')).not.toBeNull();
    expect(
      linked.querySelector('[data-testid="settings-nav-devTools"]')?.getAttribute("aria-current")
    ).toBe("page");
    expect(linked.querySelector("h1")?.textContent).toBe(label);
    // 서버가 답하면 이 계정이 만들 수 있는지 한 문장으로 말한다(폼이 아니라 이유).
    await waitFor(() =>
      expect(linked.querySelector('[data-testid="dev-access-gate"]')).not.toBeNull()
    );

    // 다른 페이지에서 목차의 이 행을 눌러도 같은 페이지다. 링크 행이 아니므로 설정 안에 머문다.
    const host = mountRoute("/settings?section=profile");
    expect(host.querySelector('[data-testid="dev-access-page"]')).toBeNull();
    act(() => {
      (host.querySelector('[data-testid="settings-nav-devTools"]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-testid="dev-access-page"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="settings-route"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="settings-nav-devTools"]')?.getAttribute("aria-current")
    ).toBe("page");
  });

  it("프로젝트 화면이 건넨 주소(`?section=devTools&project=`)는 그 프로젝트를 고른 채로 만들기를 연다 (#8202)", async () => {
    const pay = "00000000-0000-7000-8000-000000000301";
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/dev-access")) return answer({ policy: "admins", canCreate: true, canManageAll: false, allowedScopes: ["dev:identity", "dev:work:read"] });
      if (url.includes("/projects")) return answer({ projects: url.includes("archived") ? [] : [{ id: pay, name: "결제 새로 짓기", goal: null, state: "active", maxActiveSteps: 3, paused: false, myRole: "member", createdByMemberId: pay, createdAtMs: 1, archivedAtMs: null }], nextCursor: null });
      return url.includes("/dev-access/credentials") ? answer({ credentials: [] }) : answer({ members: [], channels: [] });
    });
    const host = mountRoute(`/settings?section=devTools&project=${pay}`);
    await waitFor(() => expect(host.querySelector('[data-testid="dev-access-project"]')?.textContent).toContain("결제 새로 짓기"));
  });

  it("키보드: 목록에서 ↑↓가 행을 옮기고 끝에서 돌아온다", () => {
    const host = mountRoute("/settings?section=profile");
    const nav = host.querySelector('[data-testid="settings-nav"]') as HTMLElement;
    const profile = host.querySelector('[data-testid="settings-nav-profile"]') as HTMLButtonElement;
    profile.focus();
    act(() => {
      profile.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(host.querySelector('[data-testid="settings-nav-appearance"]'));
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })
      );
    });
    expect(document.activeElement).toBe(profile);
    act(() => {
      profile.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(host.querySelector('[data-testid="settings-nav-aiHub"]'));
    // 가로 한 줄(폰)에서는 ←→, 양 끝은 Home/End.
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true })
      );
    });
    expect(document.activeElement).toBe(profile);
    act(() => {
      profile.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(host.querySelector('[data-testid="settings-nav-appearance"]'));
    act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true })
      );
    });
    expect(document.activeElement).toBe(host.querySelector('[data-testid="settings-nav-aiHub"]'));
    expect(nav).not.toBeNull();
  });
});

function LocationProbe() {
  return createElement("span", { "data-testid": "location-probe" }, useLocation().pathname);
}
