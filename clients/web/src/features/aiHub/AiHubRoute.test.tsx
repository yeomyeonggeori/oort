// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import { accountsCard, agentsCard, externalCard, teamKeysCard, READ_LOADING } from "./aiHubOverviewModel";

vi.mock("@/app/session", () => ({
  useSession: () => ({
    workspaceId: "w1",
    session: { member: { id: "m1", kind: "human" } },
  }),
}));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({ isPending: false, directory: { members: [], byId: new Map() } }),
}));
vi.mock("@momo/core/features/workspace/directory", () => ({
  memberFor: () => ({ role: "owner" }),
}));
vi.mock("./useAiHubOverview", () => ({
  useAiHubOverview: () => ({
    cards: [
      accountsCard({ kind: "web" }, koreanFormatMessage),
      teamKeysCard({ state: "denied" }),
      agentsCard({ roster: { state: "ok", value: [] }, connections: READ_LOADING }),
      externalCard({
        apps: READ_LOADING,
        incoming: READ_LOADING,
        outgoing: READ_LOADING,
        externalAgents: READ_LOADING,
      }),
    ],
    nudge: false,
  }),
}));
const stub = (id: string) => () => createElement("div", { "data-testid": `ai-hub-pane-${id}` }, id);
vi.mock("./AiAccountsPane", () => ({ AiAccountsPane: stub("accounts") }));
vi.mock("./AiAgentsPane", () => ({ AiAgentsPane: stub("agents") }));
vi.mock("./AiExternalPane", () => ({ AiExternalPane: stub("external") }));

vi.mock("@/features/settings/CohostedAgentCard", () => ({
  CohostedAgentCard: () => createElement("div", { "data-testid": "ai-cohosted" }, "cohosted"),
}));

vi.mock("./AiTeamKeysPane", () => ({
  AiTeamKeysPane: () => createElement("div", { "data-testid": "ai-hub-pane-teamKeys" }, "teamKeys"),
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let enLocale: AppLocale;
beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mountAt(path: string, locale: AppLocale = koLocale): Promise<HTMLElement> {
  const { AiHubRoute } = await import("./AiHubRoute");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(Routes, null, createElement(Route, { path: "ai/*", element: createElement(AiHubRoute) }))
        ),
      })
    );
  });
  return host;
}

describe("AI 허브 라우트 (AIH-3)", () => {
  // #4141: 같은 서버 Hermes 카드는 허브의 어느 구획에서든 본문(팀 AI 키 목록 등)보다 위에 선다.
  it.each(["/ai", "/ai/accounts", "/ai/team-keys", "/ai/agents", "/ai/external"])(
    "%s 에서 같은 서버 Hermes 카드는 구획 본문보다 위다",
    async (path) => {
      const el = await mountAt(path);
      const card = el.querySelector('[data-testid="ai-cohosted"]');
      expect(card).not.toBeNull();
      const body = card?.nextElementSibling;
      expect(body).not.toBeNull();
      expect((card as Element).compareDocumentPosition(body as Element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(card?.parentElement?.firstElementChild).toBe(card);
    }
  );


  it.each([
    ["/ai/accounts", "accounts"],
    ["/ai/team-keys", "teamKeys"],
    ["/ai/agents", "agents"],
    ["/ai/external", "external"],
  ])("%s 는 %s 구획 본문을 세운다", async (path, pane) => {
    const el = await mountAt(path);
    expect(el.querySelector(`[data-testid="ai-hub-pane-${pane}"]`)).not.toBeNull();
    expect(el.querySelector('[data-testid="ai-hub-overview"]')).toBeNull();
  });

  it("/ai 는 개요: 용어집 이름의 카드 넷과 구획으로 가는 링크", async () => {
    const el = await mountAt("/ai");
    const cards = [...el.querySelectorAll('[data-testid^="ai-hub-card-"]')].map((n) => n.querySelector("h2")?.textContent);
    expect(cards).toEqual(["내 도구", "팀 AI 키", "에이전트", "외부 연결"]);
    const hrefs = [...el.querySelectorAll('a[data-testid^="ai-hub-open-"]')].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/ai/accounts", "/ai/team-keys", "/ai/agents", "/ai/external"]);
    expect(el.querySelector('[data-testid="ai-hub-create-agent"]')?.getAttribute("href")).toBe("/ai/agents?create=1");
  });

  it("위 탭은 에이전트·내 도구 둘이고, 에이전트 탭 안에서만 작은 탭(개요·팀 AI 키·에이전트·외부 연결)이 선다", async () => {
    const el = await mountAt("/ai/external");
    const top = [...el.querySelectorAll('[data-testid="ai-hub-top-tabs"] a')].map((a) => a.textContent);
    expect(top).toEqual(["에이전트", "내 도구"]);
    const currentTop = [...el.querySelectorAll('[data-testid="ai-hub-top-tabs"] [aria-current="page"]')].map((a) => a.textContent);
    expect(currentTop).toEqual(["에이전트"]);
    const current = [...el.querySelectorAll('[data-testid="ai-hub-tabs"] [aria-current="page"]')].map((a) => a.textContent);
    expect(current).toEqual(["외부 연결"]);
    expect([...el.querySelectorAll('[data-testid="ai-hub-tabs"] a')].map((a) => a.textContent)).toEqual([
      "개요",
      "팀 AI 키",
      "에이전트",
      "외부 연결",
    ]);
  });

  it("내 도구 탭이 현재 자리면 작은 탭은 없다", async () => {
    const el = await mountAt("/ai/accounts");
    const currentTop = [...el.querySelectorAll('[data-testid="ai-hub-top-tabs"] [aria-current="page"]')].map((a) => a.textContent);
    expect(currentTop).toEqual(["내 도구"]);
    expect(el.querySelector('[data-testid="ai-hub-tabs"]')).toBeNull();
  });

  it("제목은 AI, 부제는 모델 문구", async () => {
    const el = await mountAt("/ai");
    expect(el.querySelector("h1")?.textContent).toBe("AI");
    expect(el.textContent).toContain("누가 어떤 AI를 쓰는지, 누가 부를 수 있는지, 비용이 누구 몫인지 한 곳에서 봐요.");
  });

  it("영어 화면의 「내 도구」 탭과 낭독 이름에 한글이 없다 (#6519)", async () => {
    const el = await mountAt("/ai/accounts", enLocale);
    const nav = el.querySelector('[data-testid="ai-hub-top-tabs"]');
    expect(nav?.getAttribute("aria-label")).toBe("AI hub");
    const top = [...el.querySelectorAll('[data-testid="ai-hub-top-tabs"] a')].map((a) => a.textContent);
    expect(top).toEqual(["Agents", "My tools"]);
    expect(el.textContent).not.toMatch(/[가-힣]/);
    for (const node of el.querySelectorAll("[aria-label]")) {
      expect(node.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    }
  });
});
