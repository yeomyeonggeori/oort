// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { findLegacyTerms, AI_EXTERNAL_ROWS, AI_EXTERNAL_KEYS } from "@momo/core/features/ai/aiHubModel";
import enAiHub from "@momo/core/i18n/catalogs/en-US/aiHub.json";
import esAiHub from "@momo/core/i18n/catalogs/es-419/aiHub.json";
import frAiHub from "@momo/core/i18n/catalogs/fr-FR/aiHub.json";
import jaAiHub from "@momo/core/i18n/catalogs/ja-JP/aiHub.json";
import koAiHub from "@momo/core/i18n/catalogs/ko-KR/aiHub.json";
import zhHansAiHub from "@momo/core/i18n/catalogs/zh-Hans/aiHub.json";
import zhHantAiHub from "@momo/core/i18n/catalogs/zh-Hant/aiHub.json";
import enOutbound from "@momo/core/i18n/catalogs/en-US/outboundNotifications.json";
import esOutbound from "@momo/core/i18n/catalogs/es-419/outboundNotifications.json";
import frOutbound from "@momo/core/i18n/catalogs/fr-FR/outboundNotifications.json";
import jaOutbound from "@momo/core/i18n/catalogs/ja-JP/outboundNotifications.json";
import koOutbound from "@momo/core/i18n/catalogs/ko-KR/outboundNotifications.json";
import zhHansOutbound from "@momo/core/i18n/catalogs/zh-Hans/outboundNotifications.json";
import zhHantOutbound from "@momo/core/i18n/catalogs/zh-Hant/outboundNotifications.json";
import enSettings from "@momo/core/i18n/catalogs/en-US/settings.json";
import esSettings from "@momo/core/i18n/catalogs/es-419/settings.json";
import frSettings from "@momo/core/i18n/catalogs/fr-FR/settings.json";
import jaSettings from "@momo/core/i18n/catalogs/ja-JP/settings.json";
import koSettings from "@momo/core/i18n/catalogs/ko-KR/settings.json";
import zhHansSettings from "@momo/core/i18n/catalogs/zh-Hans/settings.json";
import zhHantSettings from "@momo/core/i18n/catalogs/zh-Hant/settings.json";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";
import type { ExternalInput } from "./aiHubOverviewModel";

// AIH-8 (#3438): 「외부 연결」 목차와 상세 라우트. 본문 구획은 자리표시자로 바꿔 라우팅만 본다.

const reads = vi.hoisted(() => ({
  input: {} as ExternalInput,
  bots: { state: "ok", value: 1 } as { state: "ok"; value: number } | { state: "denied" },
}));
vi.mock("./useAiHubOverview", () => ({
  useExternalReads: () => ({ input: reads.input, hosted: {}, hostedBots: reads.bots }),
  useAppsRead: () => reads.input.apps,
}));
const body = (id: string) => () => createElement("div", { "data-testid": `body-${id}` });
vi.mock("@/features/plugins/PluginSection", () => ({ PluginSection: body("apps") }));
vi.mock("@/features/github/GithubPane", () => ({ GithubPane: body("github") }));
vi.mock("@/features/settings/WebhookSection", () => ({ WebhookSection: body("incoming") }));
vi.mock("@/features/settings/EventSubscriptionSection", () => ({ EventSubscriptionSection: body("outgoing") }));
vi.mock("@/features/hostedAgents/PersonalAssistantsList", () => ({
  PersonalAssistantsList: body("assistants"),
}));
vi.mock("@/features/settings/AgentCredentialsSection", () => ({ AgentCredentialsSection: body("agents") }));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
// 화면 글은 사전 키다(#6831): 한국어 단정은 한국어 언어 객체로 감싸 그린다.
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
  const { AiExternalPane } = await import("./AiExternalPane");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(
          MemoryRouter,
          { initialEntries: [`/ai/external${path === "/" ? "" : path}`] },
          createElement(
            Routes,
            null,
            createElement(Route, {
              path: "/ai/external/*",
              element: createElement(AiExternalPane, { offline: false, workspaceId: "w1", memberId: "m1" }),
            })
          )
        ),
      })
    )
  );
  return host;
}

const OK = (value: number) => ({ state: "ok" as const, value });

describe("외부 연결 목차 (AIH-8)", () => {
  it("네 갈래 카드 + 줄 셋(시안 10 H7): 용어집 이름, 옛 이름은 외부 에이전트 연결의 설명 끝에만 작게, 「열기」가 닿는 주소 일곱은 그대로", async () => {
    reads.input = { apps: OK(2), incoming: OK(1), outgoing: OK(2), externalAgents: OK(1) };
    const el = await mountAt("/");
    const cards = [...el.querySelectorAll('[data-external-kind="card"]')];
    expect(cards.map((c) => c.querySelector("h3")?.textContent)).toEqual([
      "앱",
      "들어오는 웹훅",
      "나가는 웹훅",
      "외부 에이전트 연결",
    ]);
    // 구획 카드는 공용 카드 면이고 두 칸 격자 안에 선다.
    for (const card of cards) expect(card.hasAttribute("data-ui-card")).toBe(true);
    const rows = [...el.querySelectorAll('[data-external-kind="row"]')].map((r) => r.getAttribute("data-testid"));
    expect(rows).toEqual(["ai-external-row-github", "ai-external-row-assistants", "ai-external-code-host"]);
    // 옛 이름은 설명 끝의 작은 꼬리다. 웹훅 둘은 이름이 이미 「웹훅」이라 꼬리가 없다(#8030).
    expect(el.querySelector('[data-testid="ai-external-legacy-externalAgents"]')?.textContent).toBe("에이전트 자격");
    expect(el.querySelector('[data-testid="ai-external-legacy-incoming"]')).toBeNull();
    expect(el.querySelector('[data-testid="ai-external-legacy-outgoing"]')).toBeNull();
    // 수 칩의 수가 가짜 답의 수와 같다.
    const chip = (id: string) => el.querySelector(`[data-testid="ai-external-chip-${id}"]`)?.textContent ?? null;
    expect([chip("apps"), chip("incoming"), chip("outgoing"), chip("externalAgents"), chip("hostedBotInvite")]).toEqual([
      "설치 2",
      "1개",
      "2개",
      "연결 1",
      "봇 1",
    ]);
    // 개인 비서는 한 줄로 접혀 있고, 열면 지금 목록과 호스티드 봇 초대가 선다(#3773).
    expect(el.querySelector('[data-testid="body-assistants"]')).toBeNull();
    const toggle = el.querySelector('[data-testid="ai-external-assistants-toggle"]') as HTMLElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(el.querySelector('[data-testid="body-assistants"]')).not.toBeNull();
    const hrefs = AI_EXTERNAL_ROWS.map((row) => el.querySelector(`[data-testid="ai-external-open-${row.id}"]`)?.getAttribute("href"));
    expect(hrefs).toEqual([
      "/ai/external/apps",
      "/ai/external/github",
      "/ai/external/incoming",
      "/ai/external/outgoing",
      "/ai/external/agents",
      "/ai/agents?create=1",
    ]);
    expect(el.querySelector('[data-testid="ai-external-code-host-link"]')?.getAttribute("href")).toBe("/settings?section=code");
    expect(el.textContent).not.toMatch(/MCP|Agent Port/);
    expect(el.textContent).not.toContain("합류");
    expect(el.querySelector('[data-testid="ai-external-permission"]')?.getAttribute("data-permission-scope")).toBe("workspaceAdmin");
    expect(el.querySelector('[data-testid="ai-external-description"]')?.textContent).toBe("oort와 연결한 앱과 외부 서비스를 확인해요.");
    // 밑줄 글 링크 0: 「열기」 · 「설정에서 열기」는 조용한 단추다.
    expect([...el.querySelectorAll("a")].filter((a) => /(^|\s)(hover:)?underline(\s|$)/.test(a.className))).toEqual([]);
    for (const a of el.querySelectorAll("a")) expect(a.className).toContain("rounded-button");
  });

  it("개수 칩: 읽은 값만 센다. 권한이 없으면 숫자 대신 안내, 읽는 중에는 칩이 없다", async () => {
    reads.input = {
      apps: OK(0),
      incoming: { state: "denied" },
      outgoing: { state: "error" },
      externalAgents: { state: "loading" },
    };
    const el = await mountAt("/");
    const chip = (id: string) => el.querySelector(`[data-testid="ai-external-chip-${id}"]`)?.textContent ?? null;
    expect(chip("apps")).toBe("설치 0");
    expect(chip("incoming")).toBe("소유자·관리자만 볼 수 있어요");
    expect(chip("outgoing")).toBe("읽지 못했어요");
    expect(chip("externalAgents")).toBeNull();
    expect(chip("hostedBotInvite")).toBe("봇 1");
    reads.bots = { state: "denied" };
    act(() => root?.unmount());
    host?.remove();
    const again = await mountAt("/");
    expect(again.querySelector('[data-testid="ai-external-chip-hostedBotInvite"]')?.textContent).toBe("소유자·관리자만 볼 수 있어요");
    reads.bots = { state: "ok", value: 1 };
  });

  it("서버가 앱 목록을 싣지 않으면 「앱」 카드가 접힌다: 카드 셋만 서고 칩도 없다 (#3860)", async () => {
    reads.input = { apps: { state: "absent" }, incoming: OK(1), outgoing: OK(2), externalAgents: OK(1) };
    const el = await mountAt("/");
    const cards = [...el.querySelectorAll('[data-external-kind="card"]')];
    expect(cards.map((r) => r.querySelector("h3")?.textContent)).toEqual([
      "들어오는 웹훅",
      "나가는 웹훅",
      "외부 에이전트 연결",
    ]);
    expect(el.querySelectorAll('[data-external-kind="row"]')).toHaveLength(3);
    // 접힌 줄은 칩도 열기 링크도 남기지 않는다. 「읽지 못했어요」는 다시 시도하라는 말이다.
    expect(el.querySelector('[data-testid="ai-external-row-apps"]')).toBeNull();
    expect(el.querySelector('[data-testid="ai-external-chip-apps"]')).toBeNull();
    expect(el.querySelector('[data-testid="ai-external-open-apps"]')).toBeNull();
    expect(el.textContent).not.toContain("읽지 못했어요");
  });

  it("앱 목록이 없는 서버에서 직접 연 상세는 제목과 돌아가기만 남기고 머리말 설명을 접는다 (#3860 M2)", async () => {
    reads.input = { apps: { state: "absent" }, incoming: OK(0), outgoing: OK(0), externalAgents: OK(0) };
    const el = await mountAt("/apps");
    expect(el.querySelector('[data-testid="ai-external-detail-apps"] h2')?.firstChild?.textContent).toBe("앱");
    expect(el.querySelector('[data-testid="ai-external-back"]')).not.toBeNull();
    // 본문이 「보여주지 못해요」라고 말할 자리 위에서 머리말이 「확인해요」라고 약속하지 않는다.
    expect(el.querySelector('[data-testid="ai-external-detail-apps"]')?.textContent).not.toContain("확인해요");
    // 서 있는 서버에서는 그대로 선다.
    act(() => root?.unmount());
    host?.remove();
    reads.input = { apps: OK(2), incoming: OK(0), outgoing: OK(0), externalAgents: OK(0) };
    const normal = await mountAt("/apps");
    expect(normal.querySelector('[data-testid="ai-external-detail-apps"]')?.textContent).toContain("확인해요");
  });

  it("앱 줄의 문구는 읽기만 되는 서버에서도 참이다: 관리한다고 말하지 않는다 (#3860)", () => {
    const apps = AI_EXTERNAL_ROWS.find((row) => row.id === "apps")!;
    expect(koreanFormatMessage(apps.summaryKey)).not.toMatch(/관리/);
    expect(apps.detailKeys.map((key) => koreanFormatMessage(key)).join(" ")).not.toMatch(/관리/);
  });

  it("새 문구가 옛 말(합류 등)을 되살리지 않는다", () => {
    for (const row of AI_EXTERNAL_ROWS) {
      const texts = [
        koreanFormatMessage(row.titleKey),
        koreanFormatMessage(row.summaryKey),
        ...row.detailKeys.map((key) => koreanFormatMessage(key)),
      ];
      for (const text of texts) expect(findLegacyTerms(text), text).toEqual([]);
    }
    expect(findLegacyTerms(koreanFormatMessage(AI_EXTERNAL_KEYS.permission))).toEqual([]);
  });
});

describe("외부 연결 상세 (AIH-8)", () => {
  it.each([
    ["/apps", "apps", "앱"],
    ["/incoming", "incoming", "들어오는 웹훅"],
    ["/outgoing", "outgoing", "나가는 웹훅"],
    ["/agents", "agents", "외부 에이전트 연결"],
    ["/github", "github", "GitHub 알림"],
  ])("%s 는 본문을 그대로 세우고 머리는 용어집 이름이다", async (path, id, title) => {
    reads.input = { apps: OK(0), incoming: OK(0), outgoing: OK(0), externalAgents: OK(0) };
    const el = await mountAt(path);
    expect(el.querySelector(`[data-testid="body-${id}"]`)).not.toBeNull();
    expect(el.querySelector("h2")?.firstChild?.textContent).toBe(title);
    expect(el.querySelector('[data-testid="ai-external-back"]')?.getAttribute("href")).toBe("/ai/external");
  });

  it("상세에 들어오면 제목으로 포커스가 가고, 돌아오면 그 줄의 열기로 돌아온다", async () => {
    reads.input = { apps: OK(0), incoming: OK(0), outgoing: OK(0), externalAgents: OK(0) };
    const el = await mountAt("/incoming");
    expect(document.activeElement).toBe(el.querySelector("h2"));
    act(() => (el.querySelector('[data-testid="ai-external-back"]') as HTMLElement).click());
    expect(document.activeElement).toBe(el.querySelector('[data-testid="ai-external-open-incoming"]'));
    expect(el.querySelector('[data-testid="ai-external-open-incoming"]')?.getAttribute("aria-labelledby")).toContain("ai-external-row-title-incoming");
  });

  it("외부 에이전트 연결의 머리 괄호에서만 영어 약자가 선다", async () => {
    const el = await mountAt("/agents");
    expect(el.querySelector("h2")?.textContent).toContain("MCP");
    expect(el.querySelector("h2")?.textContent).toContain("Agent Port");
  });

  it("모르는 하위 주소는 목차로 돌아온다", async () => {
    reads.input = { apps: OK(0), incoming: OK(0), outgoing: OK(0), externalAgents: OK(0) };
    const el = await mountAt("/nope");
    expect(el.querySelector('[data-testid="ai-external-row-apps"]')).not.toBeNull();
  });

  it("H1: 나가는 웹훅 머리글이 나가지 않는 채널을 말하고 7개 언어 모두 옛 단일 채널 금지 문구를 남기지 않는다", async () => {
    reads.input = { apps: OK(0), incoming: OK(0), outgoing: OK(0), externalAgents: OK(0) };
    const koEl = await mountAt("/outgoing", koLocale);
    const koHead = koEl.querySelector('[data-testid="ai-external-detail-outgoing"]')?.textContent ?? "";
    expect(koHead).toContain("DM · 그룹 DM · 기밀 채널은 나가지 않아요.");
    expect(koHead).not.toContain("채널 하나만 골라 보낼 수는 없어요");

    act(() => root?.unmount());
    host?.remove();
    const enEl = await mountAt("/outgoing", enLocale);
    const enHead = enEl.querySelector('[data-testid="ai-external-detail-outgoing"]')?.textContent ?? "";
    expect(enHead).toContain("DMs, group DMs, and confidential channels are never sent.");
    expect(enHead).not.toMatch(/can't pick just one channel|single channel/i);

    const localeCatalogs = [
      ["ko-KR", koAiHub, koSettings, koOutbound],
      ["en-US", enAiHub, enSettings, enOutbound],
      ["es-419", esAiHub, esSettings, esOutbound],
      ["fr-FR", frAiHub, frSettings, frOutbound],
      ["ja-JP", jaAiHub, jaSettings, jaOutbound],
      ["zh-Hans", zhHansAiHub, zhHansSettings, zhHansOutbound],
      ["zh-Hant", zhHantAiHub, zhHantSettings, zhHantOutbound],
    ] as const;
    for (const [locale, aiHub, settings, outbound] of localeCatalogs) {
      const expectedScope = outbound["outboundNotifications.intro.scope"];
      expect(aiHub["aiHub.externalRow.outgoingDetail2"], `${locale} aiHub`).toBe(expectedScope);
      expect(settings["settings.eventSub.introLine2"], `${locale} settings`).toBe(expectedScope);
    }
  });
});
