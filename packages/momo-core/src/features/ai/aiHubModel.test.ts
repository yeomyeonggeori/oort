import { describe, expect, it } from "vitest";
import enAiHubCatalog from "../../i18n/catalogs/en-US/aiHub.json";
import esAiHubCatalog from "../../i18n/catalogs/es-419/aiHub.json";
import frAiHubCatalog from "../../i18n/catalogs/fr-FR/aiHub.json";
import jaAiHubCatalog from "../../i18n/catalogs/ja-JP/aiHub.json";
import koAiHubCatalog from "../../i18n/catalogs/ko-KR/aiHub.json";
import zhHansAiHubCatalog from "../../i18n/catalogs/zh-Hans/aiHub.json";
import zhHantAiHubCatalog from "../../i18n/catalogs/zh-Hant/aiHub.json";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import type { MessageKey } from "../../i18n/generated/messages";
import { createMessageCopy } from "../../testkit";
import {
  AI_HUB_ACCOUNTS_KEYS,
  mySubscriptionAgents,
  subscriptionAgentLine,
  subscriptionAgentStatus,
  subscriptionAgentText,
  AI_AGENT_PAUSED_STATUS_KEYS,
  CLAUDE_SUBSCRIPTION_AGENT_PAUSED,
  AI_GLOSSARY,
  AI_AGENTS_PANE_KEYS,
  AI_HUB_KEYS,
  AI_HUB_FROM_SETTINGS,
  AI_EXTERNAL_ROWS,
  aiExternalRowFromSettings,
  AI_HUB_MEMORY_PATH,
  AI_HUB_NAV_KEYS,
  AI_HUB_OVERVIEW_KEYS,
  AI_HUB_SECTIONS,
  AI_HUB_TABS,
  AI_HUB_TABS_NAV_LABEL_KEY,
  LEGACY_TERM_MAP,
  aiAgentLabels,
  aiHubTabs,
  classifyAiAgent,
  defaultAgentName,
  findLegacyTerms,
  glossaryEntry,
  hostOfflineNotice,
  nonOwnerComposerNotice,
  nonOwnerNotice,
  resolveAiHubTab,
  showsCohostedHermesInAiHubTab,
  teamKeyOperatorOnlyNotice,
  type AiAgentFacts,
  type AiGlossaryId,
  type AiViewer,
  AI_TEAM_KEYS_KEYS,
  AI_EXTERNAL_KEYS,
  AI_TEAM_FEATURE_KEYS,
  AI_HUB_DEFAULT_ROWS,
  defaultAiUnsetSentence,
  teamKeyCompany,
  teamKeyUsedByAgents,
} from "./aiHubModel";

// 화면 문장은 사전에 있다(#6831). 시험은 제품과 같은 한국어 생성물로 키를 풀어 예전과 같은 문장을 단정한다.
const koCopy = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
/** 제품의 `formatMessage` 자리에 넣는 한국어 formatter(모르는 키 · 틀린 인자는 던진다). */
const koFm = koCopy as unknown as Parameters<typeof aiAgentLabels>[0];
/** 키 하나 또는 `{ key, values }` 하나를 한국어 문장으로. */
function ko(ref: string | { key: string; values?: Record<string, unknown> }): string {
  const { key, values } = typeof ref === "string" ? { key: ref, values: undefined } : ref;
  return (koCopy as (k: MessageKey, v?: unknown) => string)(key as MessageKey, values);
}
/** 키만 든 표(가지 포함)를 한국어 문장 목록으로. */
function koLeaves(tree: unknown): string[] {
  if (typeof tree === "string") return [ko(tree)];
  if (tree && typeof tree === "object") return Object.values(tree).flatMap(koLeaves);
  return [];
}

const ME: AiViewer = { humanId: "h-me" };
const OTHER: AiViewer = { humanId: "h-other" };

function labelsFor(facts: AiAgentFacts, viewer: AiViewer = ME) {
  return aiAgentLabels(koFm, classifyAiAgent(facts, viewer));
}

describe("용어집", () => {
  it("용어 9개, 시안 순서, id 중복 없음", () => {
    expect(AI_GLOSSARY.map((e) => ko(e.termKey))).toEqual([
      "내 AI 계정",
      "팀 API 키",
      "개인 API 키",
      "기본 AI",
      "에이전트",
      "부를 수 있는 사람",
      "비용",
      "외부 연결",
      "내 작업",
    ]);
    expect(new Set(AI_GLOSSARY.map((e) => e.id)).size).toBe(9);
  });

  it("모든 id 를 조회할 수 있고 한 줄 뜻은 해요체 문장이다", () => {
    const ids: AiGlossaryId[] = [
      "myAiAccount", "teamAiKey", "personalKey", "defaultAi", "agent",
      "callableBy", "cost", "externalConnection", "myWork",
    ];
    for (const id of ids) {
      const entry = glossaryEntry(id);
      expect(entry.id).toBe(id);
      expect(ko(entry.meaningKey)).toMatch(/[요.]$/);
    }
  });

  it("뜻 문장은 옛 말(grep 게이트 대상)을 되살리지 않는다", () => {
    for (const entry of AI_GLOSSARY) {
      expect(findLegacyTerms(ko(entry.termKey))).toEqual([]);
      expect(findLegacyTerms(ko(entry.meaningKey))).toEqual([]);
    }
  });

  it("허브 상수 문구도 옛 말이 없다", () => {
    const strings: string[] = [];
    strings.push(...koLeaves(AI_HUB_KEYS), ...koLeaves(AI_AGENTS_PANE_KEYS));
    expect(strings).toContain("에이전트마다 쓰는 AI와 부를 수 있는 사람, 비용을 내는 쪽을 확인해요.");
    expect(strings.length).toBeGreaterThan(10);
    for (const s of strings) expect(findLegacyTerms(s), s).toEqual([]);
  });
});

describe("분류: 서버 값이 있을 때", () => {
  it("brain 세 값과 callable_by 를 그대로 읽는다", () => {
    expect(classifyAiAgent({ brain: "team_key", callableBy: "everyone" })).toMatchObject({
      brain: "team_key", brainSource: "server", callableBy: "everyone", cost: "team",
    });
    expect(classifyAiAgent({ brain: "external", callableBy: "everyone" })).toMatchObject({
      brain: "external", cost: "external",
    });
    expect(classifyAiAgent({ brain: "subscription", callableBy: "owner" })).toMatchObject({
      brain: "subscription", callableBy: "owner", cost: "owner",
    });
  });

  it("서버가 구독 에이전트를 everyone 으로 내려도 owner 로 읽는다(약관 선)", () => {
    expect(classifyAiAgent({ brain: "subscription", callableBy: "everyone" }).callableBy).toBe("owner");
    expect(classifyAiAgent({ brain: "subscription", invocationScope: "workspace" }).callableBy).toBe("owner");
  });

  it("서버 brain 이 오늘 값보다 먼저다", () => {
    const c = classifyAiAgent({ brain: "team_key", invocationScope: "owner_only", subscriptionHarness: "codex" });
    expect(c.brain).toBe("team_key");
    expect(c.brainSource).toBe("server");
  });

  it("모르는 brain 문자열은 부재와 같다", () => {
    expect(classifyAiAgent({ brain: "grok" }).brain).toBe("unknown");
    expect(classifyAiAgent({ brain: "" }).brain).toBe("unknown");
    expect(classifyAiAgent({ brain: "grok", invocationScope: "owner_only" }).brainSource).toBe("inferred");
  });
});

describe("분류: 오늘 서버 값만 있을 때(미래 필드 부재)", () => {
  const cases: Array<[string, AiAgentFacts, string, string, string]> = [
    ["owner_only 범위", { invocationScope: "owner_only" }, "subscription", "owner", "owner"],
    ["구독 하니스만", { subscriptionHarness: "claude_code" }, "subscription", "owner", "owner"],
    ["하니스 codex", { subscriptionHarness: "codex" }, "subscription", "owner", "owner"],
    ["호스티드 연결 있음(workspace)", { hostedConnection: true, invocationScope: "workspace" }, "external", "everyone", "external"],
    ["호스티드 연결 있음(범위 부재)", { hostedConnection: true }, "external", "everyone", "external"],
    ["연결 없음이 확인됨", { hostedConnection: false }, "team_key", "everyone", "team"],
    ["아무 것도 모름", {}, "unknown", "unknown", "unknown"],
    ["연결 목록을 못 읽음", { hostedConnection: null }, "unknown", "unknown", "unknown"],
    ["workspace 범위만", { invocationScope: "workspace" }, "unknown", "everyone", "unknown"],
  ];
  it.each(cases)("%s", (_name, facts, brain, callableBy, cost) => {
    const c = classifyAiAgent(facts);
    expect([c.brain, c.callableBy, c.cost]).toEqual([brain, callableBy, cost]);
  });

  it("추론한 brain 은 brainSource=inferred, 모르면 unknown", () => {
    expect(classifyAiAgent({ invocationScope: "owner_only" }).brainSource).toBe("inferred");
    expect(classifyAiAgent({}).brainSource).toBe("unknown");
  });

  it("모르는 하니스 값은 하니스 없음으로 읽는다", () => {
    expect(classifyAiAgent({ subscriptionHarness: "gemini" }).harness).toBeNull();
    expect(classifyAiAgent({ subscriptionHarness: "gemini" }).brain).toBe("unknown");
  });
});

describe("소유 여부", () => {
  it("대소문자를 가리지 않고 같은 id 면 mine", () => {
    expect(classifyAiAgent({ ownerHumanId: "H-ME" }, ME).ownership).toBe("mine");
    expect(classifyAiAgent({ ownerHumanId: "h-me" }, OTHER).ownership).toBe("other");
  });
  it("소유자나 보는 사람 중 하나라도 모르면 unknown", () => {
    expect(classifyAiAgent({}, ME).ownership).toBe("unknown");
    expect(classifyAiAgent({ ownerHumanId: "h-me" }, {}).ownership).toBe("unknown");
    expect(classifyAiAgent({ ownerHumanId: "  " }, ME).ownership).toBe("unknown");
    expect(classifyAiAgent({ ownerHumanId: "h-me" }, { humanId: null }).ownership).toBe("unknown");
  });
});

// 라벨 정답표. 구현과 독립으로 문장을 손으로 적었다.
describe("라벨 표(손으로 적은 정답)", () => {
  const sub = { brain: "subscription", callableBy: "owner", subscriptionHarness: "claude_code" } as const;
  const rows: Array<{
    name: string;
    facts: AiAgentFacts;
    viewer: AiViewer;
    brain: string | null;
    callable: string | null;
    cost: string | null;
    line: string | null;
    badge: string | null;
    locked: boolean;
    host: string | null;
  }> = [
    {
      name: "내 구독, 맥 켜짐",
      facts: { ...sub, ownerHumanId: "h-me", ownerDisplayName: "민수", hostOnline: true },
      viewer: ME,
      brain: "내 구독 (Claude Code)", callable: "나만", cost: "내 구독",
      line: "내 구독 · 나만 부를 수 있어요", badge: "내 구독", locked: false, host: "내 맥 켜짐",
    },
    {
      name: "내 구독, 맥 꺼짐",
      facts: { ...sub, subscriptionHarness: "codex", ownerHumanId: "h-me", hostOnline: false },
      viewer: ME,
      brain: "내 구독 (Codex CLI)", callable: "나만", cost: "내 구독",
      line: "내 구독 · 나만 부를 수 있어요 · 맥 꺼짐", badge: "내 구독", locked: false, host: "맥 꺼짐",
    },
    {
      name: "남의 구독, 맥 켜짐",
      facts: { ...sub, ownerHumanId: "h-me", ownerDisplayName: "민수", hostOnline: true },
      viewer: OTHER,
      brain: "개인 구독 (Claude Code)", callable: "민수 님만", cost: "민수 님의 구독",
      line: "민수 님의 개인 구독 · 민수 님만 부를 수 있어요", badge: "민수 님만", locked: true, host: "맥 켜짐",
    },
    {
      name: "남의 구독, 맥 꺼짐",
      facts: { ...sub, ownerHumanId: "h-me", ownerDisplayName: "민수", hostOnline: false },
      viewer: OTHER,
      brain: "개인 구독 (Claude Code)", callable: "민수 님만", cost: "민수 님의 구독",
      line: "민수 님의 개인 구독 · 민수 님만 부를 수 있어요 · 맥 꺼짐", badge: "민수 님만", locked: true, host: "맥 꺼짐",
    },
    {
      name: "남의 구독, 맥 상태 모름",
      facts: { ...sub, ownerHumanId: "h-me", ownerDisplayName: "민수" },
      viewer: OTHER,
      brain: "개인 구독 (Claude Code)", callable: "민수 님만", cost: "민수 님의 구독",
      line: "민수 님의 개인 구독 · 민수 님만 부를 수 있어요", badge: "민수 님만", locked: true, host: null,
    },
    {
      name: "남의 구독, 소유자 이름 모름",
      facts: { ...sub, ownerHumanId: "h-me" },
      viewer: OTHER,
      brain: "개인 구독 (Claude Code)", callable: "만든 사람만", cost: "만든 사람의 구독",
      line: "만든 사람의 개인 구독 · 만든 사람만 부를 수 있어요", badge: "만든 사람만", locked: true, host: null,
    },
    {
      name: "구독인데 소유자 관계 모름, 이름 앎: 누구에게나 참인 문장",
      facts: { ...sub, ownerDisplayName: "민수" },
      viewer: ME,
      brain: "개인 구독 (Claude Code)", callable: "민수 님만", cost: "민수 님의 구독",
      line: "민수 님의 개인 구독 · 민수 님만 부를 수 있어요", badge: "민수 님만", locked: false, host: null,
    },
    {
      name: "구독인데 소유자 관계도 이름도 모름: 중립",
      facts: { ...sub },
      viewer: ME,
      brain: "개인 구독 (Claude Code)", callable: "만든 사람만", cost: "만든 사람의 구독",
      line: "개인 구독 · 만든 사람만 부를 수 있어요", badge: "개인 구독", locked: false, host: null,
    },
    {
      name: "팀 키(제공자 있음)",
      facts: { brain: "team_key", callableBy: "everyone", providerLabel: "Anthropic" },
      viewer: ME,
      brain: "팀 API 키 (Anthropic)", callable: "팀원 누구나", cost: "팀",
      line: "팀 API 키 · 팀원 누구나", badge: "팀 API 키", locked: false, host: null,
    },
    {
      name: "팀 키(제공자 없음)",
      facts: { brain: "team_key" },
      viewer: OTHER,
      brain: "팀 API 키", callable: "팀원 누구나", cost: "팀",
      line: "팀 API 키 · 팀원 누구나", badge: "팀 API 키", locked: false, host: null,
    },
    {
      name: "외부",
      facts: { brain: "external", callableBy: "everyone" },
      viewer: OTHER,
      brain: "외부 서비스(직접 운영)", callable: "팀원 누구나", cost: "외부 서비스 운영자",
      line: "외부 서비스 · 팀원 누구나", badge: "외부 서비스", locked: false, host: null,
    },
    {
      name: "아무 것도 모름: 아무 문장도 만들지 않는다",
      facts: {},
      viewer: ME,
      brain: null, callable: null, cost: null,
      line: null, badge: null, locked: false, host: null,
    },
    {
      name: "callable 만 아는 경우: 표 칩만",
      facts: { callableBy: "everyone" },
      viewer: ME,
      brain: null, callable: "팀원 누구나", cost: null,
      line: null, badge: null, locked: false, host: null,
    },
  ];

  it.each(rows)("$name", (row) => {
    const l = labelsFor(row.facts, row.viewer);
    expect(l.brain).toBe(row.brain);
    expect(l.callable).toBe(row.callable);
    expect(l.cost).toBe(row.cost);
    expect(l.mentionLine).toBe(row.line);
    expect(l.mentionBadge).toBe(row.badge);
    expect(l.lockedForViewer).toBe(row.locked);
    expect(l.host?.label ?? null).toBe(row.host);
  });

  it("맥 꺼짐 상세는 팀 API 키로 대신 답하지 않는다고 말한다", () => {
    const l = labelsFor({ ...sub, ownerHumanId: "h-me", hostOnline: false });
    expect(l.host?.detail).toBe("맥이 켜지면 답해요. 팀 API 키로 대신 답하지 않아요.");
  });

  it("팀 키·외부 에이전트에는 맥 상태를 붙이지 않는다", () => {
    expect(labelsFor({ brain: "team_key", hostOnline: false }).host).toBeNull();
    expect(labelsFor({ brain: "external", hostOnline: false }).mentionLine).toBe("외부 서비스 · 팀원 누구나");
  });
});

// 조합 전수: brain 소스 × callable_by × 소유 × 맥 상태 × 소유자 이름.
describe("조합 전수 불변식", () => {
  const brainVariants: Array<[string, AiAgentFacts]> = [
    ["server:subscription", { brain: "subscription" }],
    ["server:team_key", { brain: "team_key" }],
    ["server:external", { brain: "external" }],
    ["today:owner_only", { invocationScope: "owner_only" }],
    ["today:harness", { subscriptionHarness: "codex" }],
    ["today:hosted", { hostedConnection: true }],
    ["today:not hosted", { hostedConnection: false }],
    ["none", {}],
  ];
  const callableVariants: Array<AiAgentFacts["callableBy"]> = ["owner", "everyone", "weird", null, undefined];
  const ownerVariants: Array<[string, Partial<AiAgentFacts>, AiViewer]> = [
    ["mine", { ownerHumanId: "h-me" }, ME],
    ["other", { ownerHumanId: "h-me" }, OTHER],
    ["no owner id", {}, ME],
    ["no viewer", { ownerHumanId: "h-me" }, {}],
  ];
  const hostVariants: Array<boolean | null | undefined> = [true, false, null, undefined];
  const nameVariants: Array<string | null | undefined> = ["민수", "  ", null, undefined];

  const all: Array<{ id: string; facts: AiAgentFacts; viewer: AiViewer }> = [];
  for (const [bn, bf] of brainVariants)
    for (const cb of callableVariants)
      for (const [on, of_, viewer] of ownerVariants)
        for (const host of hostVariants)
          for (const name of nameVariants)
            all.push({
              id: `${bn}|cb=${String(cb)}|${on}|host=${String(host)}|name=${String(name)}`,
              facts: { ...bf, ...of_, callableBy: cb, hostOnline: host, ownerDisplayName: name },
              viewer,
            });

  it("조합 수가 줄지 않았다(전수 범위 고정)", () => {
    expect(all.length).toBe(8 * 5 * 4 * 4 * 4);
  });

  it("구독 에이전트는 어떤 입력에서도 누구나로 읽히지 않는다", () => {
    for (const { id, facts, viewer } of all) {
      const c = classifyAiAgent(facts, viewer);
      if (c.brain !== "subscription") continue;
      const l = aiAgentLabels(koFm, c);
      expect(c.callableBy, id).toBe("owner");
      expect(l.callable, id).not.toBe("누구나");
      expect(l.mentionLine ?? "", id).not.toContain("누구나");
      expect(l.cost, id).toMatch(/구독$/);
    }
  });

  it("brain 이 unknown 이면 보조 줄·칩·비용·맥 상태가 없다", () => {
    for (const { id, facts, viewer } of all) {
      const c = classifyAiAgent(facts, viewer);
      if (c.brain !== "unknown") continue;
      const l = aiAgentLabels(koFm, c);
      expect([l.brain, l.cost, l.mentionLine, l.mentionBadge, l.host], id).toEqual([null, null, null, null, null]);
      expect(l.lockedForViewer, id).toBe(false);
    }
  });

  it("자물쇠와 비소유자 안내는 구독 + 남의 것일 때만, 같은 조건에서 함께", () => {
    for (const { id, facts, viewer } of all) {
      const c = classifyAiAgent(facts, viewer);
      const l = aiAgentLabels(koFm, c);
      const expected = c.brain === "subscription" && c.ownership === "other";
      expect(l.lockedForViewer, id).toBe(expected);
      expect(nonOwnerNotice(koFm, c, "에이전트") !== null, id).toBe(expected);
      expect(nonOwnerComposerNotice(koFm, c, "에이전트") !== null, id).toBe(expected);
    }
  });

  it("맥 꺼짐 안내와 접미사는 구독 + hostOnline=false 일 때만", () => {
    for (const { id, facts, viewer } of all) {
      const c = classifyAiAgent(facts, viewer);
      const l = aiAgentLabels(koFm, c);
      const expected = c.brain === "subscription" && c.hostOnline === false;
      expect(hostOfflineNotice(koFm, c) !== null, id).toBe(expected);
      expect(l.host?.label === "맥 꺼짐", id).toBe(expected);
      expect((l.mentionLine ?? "").endsWith(" · 맥 꺼짐"), id).toBe(expected);
    }
  });

  it("어떤 문장도 팀 키가 대신 답한다고 약속하지 않는다", () => {
    const promise = /팀 키로 (대신 )?(답해요|답합니다)(?!.*않)/;
    for (const { id, facts, viewer } of all) {
      const c = classifyAiAgent(facts, viewer);
      const l = aiAgentLabels(koFm, c);
      const texts = [
        l.brain, l.callable, l.cost, l.mentionLine, l.mentionBadge, l.host?.label, l.host?.detail,
        nonOwnerNotice(koFm, c, "에이전트"), nonOwnerComposerNotice(koFm, c, "에이전트"), hostOfflineNotice(koFm, c),
      ].filter((t): t is string => t !== null && t !== undefined);
      for (const t of texts) {
        if (c.brain === "subscription") expect(t, id).not.toMatch(promise);
      }
    }
  });

  it("생성된 모든 문장에 옛 말(grep 게이트 대상)이 없고, 줄표·빈 값도 없다", () => {
    for (const { id, facts, viewer } of all) {
      const c = classifyAiAgent(facts, viewer);
      const l = aiAgentLabels(koFm, c);
      const texts = [
        l.brain, l.callable, l.cost, l.mentionLine, l.mentionBadge, l.host?.label, l.host?.detail,
        nonOwnerNotice(koFm, c, "민수의 Claude Code", "김인턴"), nonOwnerNotice(koFm, c, "민수의 Claude Code"),
        nonOwnerComposerNotice(koFm, c, "민수의 Claude Code"), hostOfflineNotice(koFm, c),
      ].filter((t): t is string => t !== null && t !== undefined);
      for (const t of texts) {
        expect(t.trim(), id).not.toBe("");
        expect(findLegacyTerms(t), `${id}: ${t}`).toEqual([]);
        expect(t, id).not.toMatch(/[—–]/);
        expect(t, id).not.toMatch(/undefined|null|\[object/);
      }
    }
  });
});

describe("안내 문구", () => {
  const c = classifyAiAgent(
    { brain: "subscription", ownerHumanId: "h-me", ownerDisplayName: "민수", hostOnline: false },
    OTHER
  );

  it("비소유자 정적 안내(팀 에이전트 있음)", () => {
    expect(nonOwnerNotice(koFm, c, "민수의 Claude Code", "김인턴")).toBe(
      "민수의 Claude Code는 민수 님만 부를 수 있어요. 민수 님의 개인 구독을 써요. 팀 API 키를 쓰는 @김인턴에게 물어보거나 민수 님에게 부탁해 보세요."
    );
  });
  it("팀 에이전트가 없으면 앞 문장만", () => {
    const expected = "민수의 Claude Code는 민수 님만 부를 수 있어요. 민수 님의 개인 구독을 써요.";
    expect(nonOwnerNotice(koFm, c, "민수의 Claude Code")).toBe(expected);
    expect(nonOwnerNotice(koFm, c, "민수의 Claude Code", "  ")).toBe(expected);
    expect(nonOwnerNotice(koFm, c, "민수의 Claude Code", null)).toBe(expected);
  });
  it("주제 조사는 받침을 따른다", () => {
    expect(nonOwnerNotice(koFm, c, "코드봇")).toMatch(/^코드봇은 /);
    expect(nonOwnerNotice(koFm, c, "hermes")).toMatch(/^hermes는 /);
    expect(nonOwnerNotice(koFm, c, "민수의 Claude Code")).toMatch(/^민수의 Claude Code는 /);
  });
  it("composer 한 줄", () => {
    expect(nonOwnerComposerNotice(koFm, c, "민수의 Claude Code")).toBe(
      "민수의 Claude Code는 민수 님만 부를 수 있어요. 보내도 답하지 않아요."
    );
  });
  it("소유자 맥 꺼짐: 남/나/이름 모름", () => {
    expect(hostOfflineNotice(koFm, c)).toBe("민수 님의 맥이 꺼져 있어요. 켜지면 답해요. 팀 API 키로 대신 답하지 않아요.");
    const mine = classifyAiAgent({ brain: "subscription", ownerHumanId: "h-me", hostOnline: false }, ME);
    expect(hostOfflineNotice(koFm, mine)).toBe("내 맥이 꺼져 있어요. 켜지면 답해요. 팀 API 키로 대신 답하지 않아요.");
    const anon = classifyAiAgent({ brain: "subscription", ownerHumanId: "h-me", hostOnline: false }, OTHER);
    expect(hostOfflineNotice(koFm, anon)).toBe("만든 사람의 맥이 꺼져 있어요. 켜지면 답해요. 팀 API 키로 대신 답하지 않아요.");
  });
  it("내 구독에는 비소유자 안내가 없다", () => {
    const mine = classifyAiAgent({ brain: "subscription", ownerHumanId: "h-me" }, ME);
    expect(nonOwnerNotice(koFm, mine, "내 에이전트")).toBeNull();
    expect(nonOwnerComposerNotice(koFm, mine, "내 에이전트")).toBeNull();
  });
  it("팀 키 비운영자 안내", () => {
    expect(ko(teamKeyOperatorOnlyNotice("하늘"))).toBe("서버 운영자만 팀 API 키 설정을 보고 바꿀 수 있어요. 필요하면 하늘 님에게 요청해 주세요.");
    expect(ko(teamKeyOperatorOnlyNotice())).toBe("서버 운영자만 팀 API 키 설정을 보고 바꿀 수 있어요. 필요하면 서버 운영자에게 요청해 주세요.");
    expect(ko(teamKeyOperatorOnlyNotice("  "))).toBe("서버 운영자만 팀 API 키 설정을 보고 바꿀 수 있어요. 필요하면 서버 운영자에게 요청해 주세요.");
  });
});

describe("에이전트 기본 이름", () => {
  const base = { displayName: "민수", harness: "claude_code", takenNames: [] } as const;

  it("종류별 꼬리", () => {
    expect(defaultAgentName(base)).toBe("민수-claude");
    expect(defaultAgentName({ ...base, harness: "codex" })).toBe("민수-codex");
  });
  it("겹치면 -2, -3 (대소문자 무시, 앞뒤 공백 무시)", () => {
    expect(defaultAgentName({ ...base, takenNames: ["민수-claude"] })).toBe("민수-claude-2");
    expect(defaultAgentName({ ...base, takenNames: ["민수-claude", " 민수-claude-2 "] })).toBe("민수-claude-3");
    expect(defaultAgentName({ ...base, displayName: "Dev", takenNames: ["DEV-CLAUDE"] })).toBe("Dev-claude-2");
  });
  it("다른 종류의 같은 사람 이름은 겹침이 아니다", () => {
    expect(defaultAgentName({ ...base, takenNames: ["민수-codex"] })).toBe("민수-claude");
  });
  it("맥이 여러 대면 -기기이름, 그래도 겹치면 -2", () => {
    const multi = { ...base, multipleDevices: true, deviceName: "MacBook Pro" };
    expect(defaultAgentName(multi)).toBe("민수-claude-MacBook-Pro");
    expect(defaultAgentName({ ...multi, takenNames: ["민수-claude-macbook-pro"] })).toBe("민수-claude-MacBook-Pro-2");
  });
  it("맥이 한 대면 기기 이름을 붙이지 않는다", () => {
    expect(defaultAgentName({ ...base, multipleDevices: false, deviceName: "MacBook" })).toBe("민수-claude");
  });
  it("여러 대인데 기기 이름이 비면 붙이지 않는다", () => {
    expect(defaultAgentName({ ...base, multipleDevices: true, deviceName: "  " })).toBe("민수-claude");
    expect(defaultAgentName({ ...base, multipleDevices: true, deviceName: null })).toBe("민수-claude");
  });
  it("공백은 -, 앞의 @ 는 제거, 비면 me", () => {
    expect(defaultAgentName({ ...base, displayName: "  Kim  Ha " })).toBe("Kim-Ha-claude");
    expect(defaultAgentName({ ...base, displayName: "@dev" })).toBe("dev-claude");
    expect(defaultAgentName({ ...base, displayName: "   " })).toBe("me-claude");
  });
  it("100자 한도 안에서 표시이름을 깎고 꼬리는 지킨다", () => {
    const long = "가".repeat(300);
    const name = defaultAgentName({ ...base, displayName: long, takenNames: [] });
    expect([...name].length).toBeLessThanOrEqual(100);
    expect(name.endsWith("-claude")).toBe(true);
    const withCollisions = defaultAgentName({ ...base, displayName: long, takenNames: [name] });
    expect([...withCollisions].length).toBeLessThanOrEqual(100);
    expect(withCollisions).toBe(`${name}-2`);
  });
});

describe("옛 말 → 새 말 표", () => {
  it("옛 말 중복이 없고 새 말은 비어 있지 않다", () => {
    expect(new Set(LEGACY_TERM_MAP.map((e) => e.old)).size).toBe(LEGACY_TERM_MAP.length);
    for (const e of LEGACY_TERM_MAP) expect(e.next.trim(), e.old).not.toBe("");
  });

  it("grep 게이트 항목의 옛 말은 어떤 새 말에도 들어 있지 않다(스스로 걸리지 않는다)", () => {
    const gated = LEGACY_TERM_MAP.filter((e) => e.grepGate);
    const nexts = [...LEGACY_TERM_MAP.map((e) => e.next), ...AI_GLOSSARY.map((e) => ko(e.termKey))];
    for (const g of gated) for (const n of nexts) expect(n.includes(g.old), `${g.old} in ${n}`).toBe(false);
  });

  it("글자 검사로 못 가르는 말은 게이트에서 빠져 있다(새 문구가 쓰는 말)", () => {
    const ungated = new Set(LEGACY_TERM_MAP.filter((e) => !e.grepGate).map((e) => e.old));
    for (const reused of ["팀 키", "개인 구독", "구독", "이 맥", "로그인"]) expect(ungated.has(reused), reused).toBe(true);
  });

  it("옛 문구는 걸리고 새 문구는 안 걸린다", () => {
    expect(findLegacyTerms("설정 › AI 연결에서 확인하세요").map((e) => e.old)).toEqual(["AI 연결"]);
    expect(findLegacyTerms("에이전트를 합류시켜요").map((e) => e.old)).toEqual(["합류"]);
    expect(findLegacyTerms("owner_only 에이전트의 과금").map((e) => e.old).sort()).toEqual(["owner_only", "과금"].sort());
    expect(findLegacyTerms("팀 AI 키를 넣어 볼까요?").map((e) => e.old)).toEqual(["팀 AI 키"]);
    expect(findLegacyTerms("팀 API 키를 넣어 볼까요?")).toEqual([]);
    expect(findLegacyTerms("팀 키 · 누구나")).toEqual([]);
    expect(findLegacyTerms("민수 님 개인 구독 · 민수 님만 부를 수 있어요")).toEqual([]);
  });

  it("여러 키의 만료 안내에서만 짧은 이름을 쓴다 (#8591)", () => {
    const text = "팀 AI 키 2개가 곧 끝나요";
    for (const key of ["many", "manyExpired", "mixed"]) {
      expect(findLegacyTerms(text, `inbox.keyExpiry.${key}`)).toEqual([]);
    }
    expect(findLegacyTerms(text, "inbox.keyExpiry.soon").map(e => e.old)).toEqual(["팀 AI 키"]);
    expect(findLegacyTerms(text, "aiHub.teamKeys.keyExpired").map(e => e.old)).toEqual(["팀 AI 키"]);
  });

  it("「도우미」는 막고, 까닭을 단 사전 키 둘만 비켜 준다 (#8097)", () => {
    const text = "도우미가 답해요";
    const old = (key?: string) => findLegacyTerms(text, key).map((e) => e.old);
    expect(old()).toEqual(["도우미"]);
    expect(old("teamAi.stage.keyDetail")).toEqual(["도우미"]);
    expect(old("auth.devAccessCommand.manual")).toEqual(["도우미"]);
    expect(old("releaseNotes.v0142.agentsLine8")).toEqual([]);
    expect(old("auth.devAccessCommand.helperClaude")).toEqual([]);
    // 비켜 주는 것은 그 말뿐이다: 같은 키라도 다른 옛 말은 막는다.
    expect(findLegacyTerms("오너에게 요청", "releaseNotes.v0142.agentsLine8").map((e) => e.old)).toEqual(["오너"]);
    for (const e of LEGACY_TERM_MAP) for (const k of e.keep ?? []) expect(k.why.trim(), k.keys).not.toBe("");
  });
});

describe("허브 구획과 옛 입구 (AIH-3)", () => {
  it("네 구획의 주소는 /ai 아래이고 제목은 용어집 이름이다", () => {
    expect(AI_HUB_SECTIONS.map((s) => [s.path, ko(glossaryEntry(s.glossaryId).termKey)])).toEqual([
      ["/ai/accounts", "내 AI 계정"],
      ["/ai/team-keys", "팀 API 키"],
      ["/ai/agents", "에이전트"],
      ["/ai/external", "외부 연결"],
    ]);
  });

  it("옛 설정 섹션은 모두 존재하는 허브 구획을 가리킨다", () => {
    const ids = new Set(AI_HUB_SECTIONS.map((s) => s.id));
    for (const target of Object.values(AI_HUB_FROM_SETTINGS)) expect(ids.has(target)).toBe(true);
    expect(Object.keys(AI_HUB_FROM_SETTINGS).sort()).toEqual(["agents", "ai", "events", "plugins", "webhooks"]);
  });

  it("새 안내 문구가 옛 말을 되살리지 않는다", () => {
    const texts = [
      ...koLeaves(AI_HUB_NAV_KEYS),
      ...koLeaves(AI_HUB_OVERVIEW_KEYS.chip),
      ...koLeaves(AI_HUB_OVERVIEW_KEYS.nextAction),
      ...koLeaves(AI_HUB_OVERVIEW_KEYS.openLink),
      ko(AI_HUB_OVERVIEW_KEYS.webNote),
    ];
    expect(texts).toContain("AI 화면으로 옮겼어요");
    expect(texts).toContain("Claude Code나 Codex CLI 구독을 쓰려면 먼저 「내 도구」에서 로그인하세요.");
    for (const text of texts) expect(findLegacyTerms(text), text).toEqual([]);
  });
});

describe("내 AI 계정 구독 에이전트 줄 (AIH-4)", () => {
  it("에이전트 줄: 이름이 있으면 @이름, 없으면 아직 없음", () => {
    expect(ko(subscriptionAgentText("민수-claude"))).toBe("에이전트 @민수-claude");
    expect(ko(subscriptionAgentText("@민수-claude"))).toBe("에이전트 @민수-claude");
    expect(ko(subscriptionAgentText(null))).toBe("아직 에이전트 없음");
    expect(ko(subscriptionAgentText("  "))).toBe("아직 에이전트 없음");
  });

  it("Claude: 기본은 보수 모드라 회색 문의 중이고 부를 수 있다고 말하지 않는다", () => {
    for (const opts of [{}, { claudeDriveEnabled: null }, { claudeDriveEnabled: false }]) {
      const status = subscriptionAgentStatus("claude_code", true, opts);
      expect(status.chip?.tone).toBe("neutral");
      expect(ko(status.chip!.textKey)).toBe("문의 중");
      expect(status.callable).toBe(false);
      const spoken = `${ko(status.chip!.textKey)} ${ko(status.detailKey!)}`;
      expect(spoken).not.toMatch(/연결됨|부를 수 있|나만 부름|준비/);
      expect(ko(status.detailKey!)).toContain("에이전트를 실행하지 않아요");
    }
  });

  it("Claude: 에이전트가 없어도 이유 한 줄은 있다(칩은 없다)", () => {
    const status = subscriptionAgentStatus("claude_code", false);
    expect(status.chip).toBeNull();
    expect(status.detailKey).not.toBeNull();
  });

  it("Claude: 서버가 대행을 명시적으로 켠 값만 보수 모드를 푼다", () => {
    const status = subscriptionAgentStatus("claude_code", true, { claudeDriveEnabled: true });
    expect(status.chip?.tone).toBe("ok");
    expect(ko(status.chip!.textKey)).toBe("나만 부를 수 있어요");
    expect(status.callable).toBe(true);
  });

  it("Codex는 보수 모드와 무관하다", () => {
    expect(subscriptionAgentStatus("codex", true)).toEqual({
      chip: { textKey: "aiHub.overview.chipOnlyMe", tone: "ok" },
      detailKey: null,
      callable: true,
    });
    expect(ko(subscriptionAgentStatus("codex", true).chip!.textKey)).toBe("나만 부를 수 있어요");
    expect(subscriptionAgentStatus("codex", true, { claudeDriveEnabled: false }).callable).toBe(true);
    expect(subscriptionAgentStatus("codex", false)).toEqual({ chip: null, detailKey: null, callable: false });
  });

  it("구독 줄 한 줄은 사전 문장을 이어서 만든다(#6831)", () => {
    const fm = koCopy as unknown as Parameters<typeof subscriptionAgentLine>[0];
    expect(subscriptionAgentLine(fm, "claude_code", { name: "지후-claude" })).toBe(
      "Claude Code · 에이전트 @지후-claude · 문의 중. Anthropic에 확인하는 동안 oort는 Claude Code 구독으로 에이전트를 실행하지 않아요. 내 맥 터미널에서는 그대로 쓸 수 있어요."
    );
    expect(subscriptionAgentLine(fm, "claude_code", null)).toBe(
      "Claude Code · 아직 에이전트 없음. Anthropic에 확인하는 동안 oort는 Claude Code 구독으로 에이전트를 실행하지 않아요. 내 맥 터미널에서는 그대로 쓸 수 있어요."
    );
    expect(subscriptionAgentLine(fm, "codex", { name: "지후-codex" })).toBe("Codex CLI · 에이전트 @지후-codex · 나만 부를 수 있어요");
    expect(subscriptionAgentLine(fm, "codex", null)).toBe("Codex CLI · 아직 에이전트 없음");
  });

  it("새 문구는 줄표·금지어 없이 해요체", () => {
    const strings: string[] = [];
    strings.push(...koLeaves(AI_HUB_ACCOUNTS_KEYS));
    expect(strings).toContain("API 키는 폰에 저장하지 않아요.");
    for (const s of strings) expect(s).not.toMatch(/[—–]|합류/);
  });
});

describe("내가 만든 구독 에이전트 (AIH-4)", () => {
  const roster = [
    { id: "A1", displayName: "민수-claude", ownerHumanId: "ME" },
    { id: "A2", displayName: "서연-codex", ownerHumanId: "OTHER" },
    { id: "A3", displayName: "김인턴", ownerHumanId: "ME" },
    { id: "A4", displayName: "민수-codex", ownerHumanId: null },
  ];
  const connections = [
    { agentMemberId: "a1", subscriptionHarness: "claude_code" },
    { agentMemberId: "A2", subscriptionHarness: "codex" },
    { agentMemberId: "A3", subscriptionHarness: null },
    { agentMemberId: "A4", subscriptionHarness: "codex" },
  ];
  it("소유자가 나이고 구독 하니스가 있는 것만 올린다", () => {
    expect(mySubscriptionAgents(roster, connections, "me")).toEqual([
      { agentId: "A1", name: "민수-claude", harness: "claude_code" },
    ]);
  });
  it("끊겼거나 정리 중인 연결은 올리지 않는다", () => {
    for (const status of ["disconnected", "cleanup_pending"]) {
      expect(mySubscriptionAgents(roster, [{ agentMemberId: "A1", subscriptionHarness: "claude_code", status }], "ME")).toEqual([]);
    }
    expect(mySubscriptionAgents(roster, [{ agentMemberId: "A1", subscriptionHarness: "claude_code", status: "active" }], "ME")).toHaveLength(1);
  });
  it("나를 모르면 아무것도 올리지 않는다", () => {
    expect(mySubscriptionAgents(roster, connections, null)).toEqual([]);
    expect(mySubscriptionAgents(roster, connections, " ")).toEqual([]);
  });
});

describe("개인 키 brain 과 서버 사유 (#3416)", () => {
  it("brain=personal_key 는 구독이 아니라 개인 API 키로 읽고, 호출자는 소유자뿐이다", () => {
    const c = classifyAiAgent({ brain: "personal_key", callableBy: "everyone", invocationScope: "owner_only" }, ME);
    expect(c).toMatchObject({ brain: "personal_key", brainSource: "server", callableBy: "owner", cost: "owner" });
    const l = aiAgentLabels(koFm, classifyAiAgent({ brain: "personal_key", ownerHumanId: "h-me" }, ME));
    expect(l.brain).toBe("개인 API 키");
    expect(l.brain).not.toContain("구독");
    expect(l.cost).toBe("개인 API 키");
    expect(l.callable).toBe("나만");
    expect(l.mentionLine).toBe("개인 API 키 · 나만");
    expect(l.mentionBadge).toBe("개인 API 키");
    expect(l.host).toBeNull();
  });

  it("개인 키는 owner_only 범위여도 구독 하니스가 붙어도 구독으로 추론되지 않는다", () => {
    const l = labelsFor({ brain: "personal_key", invocationScope: "owner_only", subscriptionHarness: "claude_code", hostOnline: false });
    expect(l.brain).toBe("개인 API 키");
    expect(l.host).toBeNull();
    expect(l.mentionLine).not.toContain("맥");
  });

  it("남의 개인 키 에이전트는 이름으로 말하고 잠근다", () => {
    const l = labelsFor({ brain: "personal_key", ownerHumanId: "h-me", ownerDisplayName: "민수" }, OTHER);
    expect(l.callable).toBe("민수 님만");
    expect(l.mentionLine).toBe("개인 API 키 · 민수 님만");
    expect(l.lockedForViewer).toBe(true);
    const c = classifyAiAgent({ brain: "personal_key", ownerHumanId: "h-me", ownerDisplayName: "민수" }, OTHER);
    expect(nonOwnerNotice(koFm, c, "민수의 봇")).toBe("민수의 봇은 민수 님만 부를 수 있어요. 민수 님의 개인 API 키를 써요.");
    expect(nonOwnerComposerNotice(koFm, c, "민수의 봇")).toContain("민수 님만 부를 수 있어요");
    expect(hostOfflineNotice(koFm, classifyAiAgent({ brain: "personal_key", hostOnline: false }, ME))).toBeNull();
  });

  it("개인 키 문장도 옛 말(grep 게이트 대상)이 없고, 소유자 이름 유무와 관계없이 줄표·빈 값이 없다 (#3426 Low)", () => {
    for (const [id, facts, viewer] of [
      ["내 것", { brain: "personal_key", ownerHumanId: "h-me" }, ME],
      ["남의 것(이름 있음)", { brain: "personal_key", ownerHumanId: "h-me", ownerDisplayName: "민수" }, OTHER],
      ["남의 것(이름 없음)", { brain: "personal_key", ownerHumanId: "h-me" }, OTHER],
      ["소유자 모름", { brain: "personal_key" }, {}],
    ] as const) {
      const c = classifyAiAgent(facts, viewer);
      const l = aiAgentLabels(koFm, c);
      const texts = [
        l.brain, l.callable, l.cost, l.mentionLine, l.mentionBadge, l.host?.label,
        nonOwnerNotice(koFm, c, "민수의 봇", "김인턴"), nonOwnerComposerNotice(koFm, c, "민수의 봇"),
      ].filter((t): t is string => t !== null && t !== undefined);
      expect(texts.length, id).toBeGreaterThan(0);
      for (const t of texts) {
        expect(t.trim(), id).not.toBe("");
        expect(findLegacyTerms(t), `${id}: ${t}`).toEqual([]);
        expect(t, id).not.toMatch(/[—–]|undefined|null/);
      }
    }
  });

  it("소유자를 모르거나 이름이 없을 때 「만든 사람만」 한 가지로 말한다 (구독·개인 키·서버 callable_by)", () => {
    expect(labelsFor({ brain: "subscription", invocationScope: "owner_only" }, OTHER).callable).toBe("만든 사람만");
    expect(labelsFor({ brain: "subscription", invocationScope: "owner_only" }, OTHER).cost).toBe("만든 사람의 구독");
    expect(labelsFor({ brain: "personal_key" }, OTHER).callable).toBe("만든 사람만");
    expect(labelsFor({ callableBy: "owner_only" }).callable).toBe("만든 사람만");
  });

  it("서버 callable_by 의 와이어 값 owner_only 를 소유자 전용으로 읽는다", () => {
        expect(classifyAiAgent({ brain: "external", callableBy: "everyone" }).callableBy).toBe("everyone");
    expect(classifyAiAgent({ callableBy: "owner_only" }).callableBy).toBe("owner");
  });

  it("모르는 brain 문자열은 개인 키로 읽지 않는다", () => {
    expect(classifyAiAgent({ brain: "personal_keys" }).brain).toBe("unknown");
    expect(labelsFor({ brain: "personal_keys" }).brain).toBeNull();
  });

  it("구독이 아닌 brain 에 사유가 잘못 와도 「문의 중」을 만들지 않는다", () => {
    for (const brain of ["personal_key", "team_key"] as const) {
      const l = labelsFor({ brain, brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED });
      expect(l.status).toBeNull();
    }
  });

  it("서버 사유 claude_subscription_agent_paused 는 「문의 중」 회색 상태로, 설명을 붙인다", () => {
    const l = labelsFor({
      brain: "subscription",
      subscriptionHarness: "claude_code",
      hostOnline: true,
      brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED,
      ownerHumanId: "h-me",
    });
    expect(l.status).toEqual({
      label: ko(AI_AGENT_PAUSED_STATUS_KEYS.label),
      tone: AI_AGENT_PAUSED_STATUS_KEYS.tone,
      detail: ko(AI_AGENT_PAUSED_STATUS_KEYS.detail),
    });
    expect(l.status?.label).toBe("문의 중");
    expect(l.status?.tone).toBe("muted");
    expect(l.status?.detail).toContain("Anthropic 약관 확인 전까지 꺼져 있어요");
    expect(l.status?.detail).toContain("Remote Control");
    expect(findLegacyTerms(l.status?.detail ?? "")).toEqual([]);
    // 맥이 켜져 있어도 꺼져 있어도 「맥 켜짐/꺼짐」「켜지면 답해요」를 말하지 않는다.
    expect(l.host).toBeNull();
    expect(l.mentionLine).toBe("내 구독 · 나만 부를 수 있어요 · 문의 중");
    const off = labelsFor({ brain: "subscription", hostOnline: false, brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED });
    expect(off.host).toBeNull();
    expect(off.mentionLine).toContain("문의 중");
    expect(off.mentionLine).not.toContain("맥 꺼짐");
    const c = classifyAiAgent({ brain: "subscription", hostOnline: false, brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED });
    expect(hostOfflineNotice(koFm, c)).toBeNull();
  });

  it("사유가 없거나 모르는 사유면 상태를 만들지 않고 맥 상태를 그대로 쓴다", () => {
    for (const reason of [undefined, null, "", "something_new"]) {
      const l = labelsFor({ brain: "subscription", hostOnline: false, brainUnavailableReason: reason });
      expect(l.status, String(reason)).toBeNull();
      expect(l.host?.label, String(reason)).toBe("맥 꺼짐");
    }
  });

  it("서버 사유 문자열이 서버 상수와 같다", () => {
    expect(CLAUDE_SUBSCRIPTION_AGENT_PAUSED).toBe("claude_subscription_agent_paused");
  });
});

describe("외부 연결 줄 (AIH-8)", () => {
  it("하위 이름을 빠짐없이 한 번씩, 같은 순서로 덮는다", () => {
    expect(AI_EXTERNAL_ROWS.map((row) => [row.id, ko(row.titleKey)])).toEqual([
      ["apps", "앱"],
      ["github", "GitHub 알림"],
      ["incoming", "들어오는 웹훅"],
      ["outgoing", "나가는 웹훅"],
      ["externalAgents", "외부 에이전트 연결"],
      ["hostedBotInvite", "에이전트 연결하기"],
    ]);
  });

  it("옛 설정 구획 넷은 각자 다른 상세 주소로 간다", () => {
    const moved = Object.entries(AI_HUB_FROM_SETTINGS).filter(([, target]) => target === "external").map(([id]) => id);
    expect(moved.sort()).toEqual(["agents", "events", "plugins", "webhooks"]);
    const paths = moved.map((id) => aiExternalRowFromSettings(id)?.path);
    expect(new Set(paths).size).toBe(4);
    for (const path of paths) expect(path?.startsWith("/ai/external/")).toBe(true);
    expect(aiExternalRowFromSettings("ai")).toBeNull();
  });

  it("외부 연결 줄과 상세 머리에 영어 약자가 없다", () => {
    for (const row of AI_EXTERNAL_ROWS) {
      for (const text of [ko(row.titleKey), row.legacyKey ? ko(row.legacyKey) : "", row.detailLegacyKey ? ko(row.detailLegacyKey) : "", ko(row.summaryKey)]) {
        expect(text).not.toMatch(/MCP|Agent Port/);
      }
    }
  });
});

describe("한 줄 탭과 Hermes 카드 자리 (ADR-0198 증보 3 · ADR-0203 증보)", () => {
  const AI_HUB_CATALOGS: Readonly<Record<string, Record<string, string>>> = {
    "ko-KR": koAiHubCatalog,
    "en-US": enAiHubCatalog,
    "ja-JP": jaAiHubCatalog,
    "zh-Hans": zhHansAiHubCatalog,
    "zh-Hant": zhHantAiHubCatalog,
    "es-419": esAiHubCatalog,
    "fr-FR": frAiHubCatalog,
  };

  it("탭은 여섯 칸(개요 · 에이전트 · 모델과 키 · 외부 연결 · 기억 ┊ 내 도구)이고 팀 기억이 없으면 다섯 칸으로 접힌다", () => {
    expect(AI_HUB_TABS.map((tab) => [tab.id, tab.path, tab.slot])).toEqual([
      ["overview", "/ai", "main"],
      ["agents", "/ai/agents", "main"],
      ["teamKeys", "/ai/team-keys", "main"],
      ["external", "/ai/external", "main"],
      ["memory", AI_HUB_MEMORY_PATH, "main"],
      ["accounts", "/ai/accounts", "trailing"],
    ]);
    expect(AI_HUB_TABS.map((tab) => AI_HUB_CATALOGS["ko-KR"]![tab.labelKey])).toEqual([
      "개요",
      "에이전트",
      "모델과 키",
      "외부 연결",
      "기억",
      "내 도구",
    ]);
    expect(AI_HUB_TABS.filter((tab) => AI_HUB_CATALOGS["ko-KR"]![tab.labelKey] === "에이전트")).toHaveLength(1);
    expect(aiHubTabs({ memoryProvided: false }).map((tab) => tab.id)).toEqual([
      "overview",
      "agents",
      "teamKeys",
      "external",
      "accounts",
    ]);
    // 탭 이름 「모델과 키」는 용어집 낱말 「팀 API 키」와 따로 읽는다.
    expect(AI_HUB_CATALOGS["ko-KR"]![AI_HUB_TABS.find((t) => t.id === "teamKeys")!.labelKey]).toBe("모델과 키");
    expect(ko(glossaryEntry("teamAiKey").termKey)).toBe("팀 API 키");
    // 폰이 읽는 용어집·외부 연결 낱말은 그대로다.
    expect(ko(glossaryEntry("agent").termKey)).toBe("에이전트");
    expect(ko(glossaryEntry("externalConnection").termKey)).toBe("외부 연결");
    expect(ko(AI_EXTERNAL_ROWS.find((row) => row.id === "apps")!.titleKey)).toBe("앱");
  });

  it("일곱 언어 장부에 한 줄 탭 키와 랜드마크 이름이 빠짐없이 있고 한국어 문구는 옛 말 게이트에 걸리지 않는다", () => {
    const keys = [AI_HUB_TABS_NAV_LABEL_KEY, ...AI_HUB_TABS.map((tab) => tab.labelKey)];
    for (const [locale, catalog] of Object.entries(AI_HUB_CATALOGS)) {
      for (const key of keys) {
        expect(catalog[key]?.trim(), `${locale}:${key}`).toBeTruthy();
      }
    }
    for (const key of keys) {
      expect(findLegacyTerms(AI_HUB_CATALOGS["ko-KR"]![key]!), key).toEqual([]);
    }
  });

  it("현재 경로를 탭 id로 풀고 알 수 없는 /ai/… 주소나 미제공 환경의 /ai/memory는 개요로 떨어뜨린다", () => {
    expect(resolveAiHubTab("/ai")).toBe("overview");
    expect(resolveAiHubTab("/ai/")).toBe("overview");
    expect(resolveAiHubTab("/ai/agents")).toBe("agents");
    expect(resolveAiHubTab("/ai/agents/")).toBe("agents");
    expect(resolveAiHubTab("/ai/team-keys")).toBe("teamKeys");
    expect(resolveAiHubTab("/ai/team-keys/")).toBe("teamKeys");
    expect(resolveAiHubTab("/ai/external")).toBe("external");
    expect(resolveAiHubTab("/ai/external/apps")).toBe("external");
    expect(resolveAiHubTab("/ai/external/incoming")).toBe("external");
    expect(resolveAiHubTab("/ai/memory")).toBe("memory");
    expect(resolveAiHubTab("/ai/memory/")).toBe("memory");
    expect(resolveAiHubTab("/ai/memory", { memoryProvided: false })).toBe("overview");
    expect(resolveAiHubTab("/ai/memory/", { memoryProvided: false })).toBe("overview");
    expect(resolveAiHubTab("/ai/accounts")).toBe("accounts");
    expect(resolveAiHubTab("/ai/accounts/")).toBe("accounts");
    // 알 수 없는 주소와 잘못된 하위 주소는 React Router `*`와 같게 개요로 떨어진다.
    expect(resolveAiHubTab("/ai/unknown")).toBe("overview");
    expect(resolveAiHubTab("/ai/memory/extra")).toBe("overview");
    expect(resolveAiHubTab("/ai/accounts/extra")).toBe("overview");
    expect(resolveAiHubTab("/ai/external-extra")).toBe("overview");
  });

  it("같은 서버 Hermes 카드는 개요와 모델과 키 두 곳에만 세우고 기억 탭에는 세우지 않는다", () => {
    expect(showsCohostedHermesInAiHubTab("overview")).toBe(true);
    expect(showsCohostedHermesInAiHubTab("teamKeys")).toBe(true);
    expect(showsCohostedHermesInAiHubTab("agents")).toBe(false);
    expect(showsCohostedHermesInAiHubTab("external")).toBe(false);
    expect(showsCohostedHermesInAiHubTab("memory")).toBe(false);
    expect(showsCohostedHermesInAiHubTab("accounts")).toBe(false);
  });
});

describe("외부 연결 줄: 화면 · 추출기가 읽는 사전 키 (#6831 · #6851)", () => {
  it("한국어 사전에서 제목 · 개수 칩 · 옛 이름 · 설정 문구가 빠짐없이 풀린다", () => {
    expect(
      AI_EXTERNAL_ROWS.map((row) => ({
        id: row.id,
        title: ko(row.titleKey),
        legacy: row.legacyKey ? ko(row.legacyKey) : null,
        count: row.countKey ? ko({ key: row.countKey, values: { count: 3 } }) : null,
      }))
    ).toEqual([
      { id: "apps", title: "앱", legacy: null, count: "설치 3" },
      { id: "github", title: "GitHub 알림", legacy: null, count: null },
      { id: "incoming", title: "들어오는 웹훅", legacy: null, count: "3개" },
      { id: "outgoing", title: "나가는 웹훅", legacy: null, count: "3개" },
      { id: "externalAgents", title: "외부 에이전트 연결", legacy: null, count: "연결 3" },
      { id: "hostedBotInvite", title: "에이전트 연결하기", legacy: null, count: "3개" },
    ]);
  });
});

describe("영어로 켠 AI 화면: 이 파일이 주는 글에 한글 0 (#6831)", () => {
  const enCopy = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
  const enFm = enCopy as unknown as Parameters<typeof aiAgentLabels>[0];
  const en = (key: string, values?: unknown) => (enCopy as (k: MessageKey, v?: unknown) => string)(key as MessageKey, values);
  const enLeaves = (tree: unknown): string[] =>
    typeof tree === "string" ? [en(tree)] : tree && typeof tree === "object" ? Object.values(tree).flatMap(enLeaves) : [];
  const HANGUL = /[가-힣ㄱ-ㅎㅏ-ㅣ]/;

  it("키 표 · 용어집 · 기본 AI 표 · 고르지 않으면 문장", () => {
    const texts = [
      ...enLeaves(AI_HUB_KEYS),
      ...enLeaves(AI_AGENTS_PANE_KEYS),
      ...enLeaves(AI_TEAM_KEYS_KEYS),
      ...enLeaves(AI_HUB_OVERVIEW_KEYS),
      ...enLeaves(AI_HUB_ACCOUNTS_KEYS),
      ...enLeaves(AI_HUB_NAV_KEYS),
      ...enLeaves(AI_EXTERNAL_KEYS),
      ...enLeaves(AI_TEAM_FEATURE_KEYS),
      ...AI_GLOSSARY.flatMap((entry) => [en(entry.termKey), en(entry.meaningKey)]),
      ...AI_HUB_DEFAULT_ROWS.flatMap((row) => [en(row.featureKey), en(row.hintKey), en(row.servesTextKey)]),
      ...AI_HUB_DEFAULT_ROWS.flatMap((row) =>
        (["present", "absent", "mock", "hidden", "loading", "error"] as const).map((status) => en(defaultAiUnsetSentence(row.rowId, status)))
      ),
      ...[teamKeyOperatorOnlyNotice("Sky"), teamKeyOperatorOnlyNotice(), subscriptionAgentText("min-claude"), subscriptionAgentText(null)].map(
        (ref) => en(ref.key, ref.values)
      ),
      teamKeyCompany(enFm, "https://gateway.example/v1").name,
      teamKeyCompany(enFm, "").name,
      teamKeyCompany(enFm, "https://api.anthropic.com/v1").models ?? "",
      ...[["a"], ["a", "b"], ["a", "b", "c", "d"]].map((names) => {
        const ref = teamKeyUsedByAgents(names)!;
        return en(ref.key, ref.values);
      }),
      subscriptionAgentLine(enFm, "claude_code", { name: "min-claude" }),
      subscriptionAgentLine(enFm, "codex", null),
      ...AI_EXTERNAL_ROWS.flatMap((row) => [
        en(row.titleKey),
        en(row.summaryKey),
        ...row.detailKeys.map((key) => en(key)),
        ...(row.legacyKey ? [en(row.legacyKey)] : []),
        ...(row.detailLegacyKey ? [en(row.detailLegacyKey)] : []),
        ...(row.countKey ? [en(row.countKey, { count: 2 })] : []),
        ...(row.settingsLineKey ? [en(row.settingsLineKey)] : []),
      ]),
    ];
    expect(texts.length).toBeGreaterThan(150);
    for (const text of texts) expect(text, text).not.toMatch(HANGUL);
  });

  it("명부 칸 · 멘션 줄 · 안내 문장(이름은 라틴 글자)", () => {
    const facts: Array<[AiAgentFacts, AiViewer]> = [
      [{ brain: "team_key", providerLabel: "Anthropic" }, ME],
      [{ brain: "external" }, ME],
      [{ brain: "subscription", subscriptionHarness: "claude_code", ownerHumanId: "h-me", hostOnline: true }, ME],
      [{ brain: "subscription", ownerHumanId: "h-other", ownerDisplayName: "Min", hostOnline: false }, ME],
      [{ brain: "subscription", ownerHumanId: "h-other", hostOnline: false }, ME],
      [{ brain: "personal_key", ownerHumanId: "h-other", ownerDisplayName: "Min" }, ME],
      [{ brain: "subscription", ownerHumanId: "h-me", brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED }, ME],
      [{ callableBy: "owner" }, OTHER],
    ];
    const texts: string[] = [];
    for (const [f, viewer] of facts) {
      const c = classifyAiAgent(f, viewer);
      const l = aiAgentLabels(enFm, c);
      texts.push(
        ...[l.brain, l.callable, l.cost, l.mentionLine, l.mentionBadge, l.mentionLineStatusFirst, l.host?.label, l.host?.detail, l.status?.label, l.status?.detail].filter(
          (text): text is string => typeof text === "string"
        )
      );
      for (const notice of [
        nonOwnerNotice(enFm, c, "helper"),
        nonOwnerNotice(enFm, c, "helper", "team-bot"),
        nonOwnerComposerNotice(enFm, c, "helper"),
        nonOwnerComposerNotice(enFm, c, "helper", true),
        hostOfflineNotice(enFm, c),
      ]) {
        if (notice !== null) texts.push(notice);
      }
    }
    expect(texts.length).toBeGreaterThan(40);
    for (const text of texts) expect(text, text).not.toMatch(HANGUL);
  });
});
