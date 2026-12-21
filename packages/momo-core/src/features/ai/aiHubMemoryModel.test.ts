import { describe, expect, it } from "vitest";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import enAiHubCatalog from "../../i18n/catalogs/en-US/aiHub.json";
import esAiHubCatalog from "../../i18n/catalogs/es-419/aiHub.json";
import frAiHubCatalog from "../../i18n/catalogs/fr-FR/aiHub.json";
import jaAiHubCatalog from "../../i18n/catalogs/ja-JP/aiHub.json";
import koAiHubCatalog from "../../i18n/catalogs/ko-KR/aiHub.json";
import zhHansAiHubCatalog from "../../i18n/catalogs/zh-Hans/aiHub.json";
import zhHantAiHubCatalog from "../../i18n/catalogs/zh-Hant/aiHub.json";
import type { MemoryNotice } from "../memory/model";
import { findLegacyTerms } from "./aiHubModel";
import {
  AI_MEMORY_BROWSER_PATH,
  AI_MEMORY_SETTINGS_PATH,
  AI_MEMORY_WHAT_IS_REMEMBERED_KEYS,
  formatAiMemorySummaryAi,
  judgeAiMemoryStatus,
  resolveAiMemorySummaryAi,
  type AiMemoryChipSpec,
  type AiMemoryTeamState,
} from "./aiHubMemoryModel";

const koService = createLocaleService(
  resolveLocaleContext("ko-KR", { languages: ["ko-KR"], timeZone: "Asia/Seoul" })
);
koService.updateContext({ ...koService.context, messageLocale: "ko-KR", catalog: koCatalog });
const koFormat = koService.formatMessage;

const enService = createLocaleService(
  resolveLocaleContext("en-US", { languages: ["en-US"], timeZone: "UTC" })
);
enService.updateContext({ ...enService.context, messageLocale: "en-US", catalog: enCatalog });
const enFormat = enService.formatMessage;

function makeNotice(over: {
  enabled: boolean;
  paused: boolean;
  configured: boolean;
  provider?: { name: string; host?: string };
  modelId?: string;
}): MemoryNotice {
  return {
    enabled: over.enabled,
    paused: over.paused,
    sending: over.enabled && !over.paused && over.configured,
    resetEpoch: 0,
    summary: {
      configured: over.configured,
      ...(over.provider ? { provider: over.provider } : {}),
      ...(over.modelId ? { modelId: over.modelId } : {}),
    },
    embeddings: { model: "multilingual-e5-small", location: "local", sentToProvider: false },
    sends: ["channel_message_text"],
    neverSends: ["human_direct_messages"],
  };
}

describe("AI 화면 기억 상태 판정 함수 (6조합 표)", () => {
  const cases: ReadonlyArray<{
    name: string;
    enabled: boolean;
    paused: boolean;
    configured: boolean;
    expected: {
      teamState: AiMemoryTeamState;
      summaryPaused: boolean;
      chips: readonly AiMemoryChipSpec[];
      koChips: readonly string[];
      showTabDot: boolean;
      tabDotLabelKey: string | null;
      showSummaryBanner: boolean;
      summaryBannerKey: string | null;
    };
  }> = [
    {
      name: "켜짐 × 요약 있음",
      enabled: true,
      paused: false,
      configured: true,
      expected: {
        teamState: "on",
        summaryPaused: false,
        chips: [{ kind: "state", labelKey: "aiHub.memory.chipOn", tone: "ok" }],
        koChips: ["켜짐"],
        showTabDot: false,
        tabDotLabelKey: null,
        showSummaryBanner: false,
        summaryBannerKey: null,
      },
    },
    {
      name: "켜짐 × 요약 없음",
      enabled: true,
      paused: false,
      configured: false,
      expected: {
        teamState: "on",
        summaryPaused: true,
        chips: [
          { kind: "state", labelKey: "aiHub.memory.chipOn", tone: "ok" },
          { kind: "summaryPaused", labelKey: "aiHub.memory.chipSummaryPaused", tone: "warn" },
        ],
        koChips: ["켜짐", "새 요약 중지"],
        showTabDot: true,
        tabDotLabelKey: "aiHub.memory.chipSummaryPaused",
        showSummaryBanner: true,
        summaryBannerKey: "aiHub.memory.bannerSummaryUnset",
      },
    },
    {
      name: "멈춤 × 요약 있음",
      enabled: true,
      paused: true,
      configured: true,
      expected: {
        teamState: "paused",
        summaryPaused: false,
        chips: [{ kind: "state", labelKey: "aiHub.memory.chipPaused", tone: "warn" }],
        koChips: ["멈춤"],
        showTabDot: false,
        tabDotLabelKey: null,
        showSummaryBanner: false,
        summaryBannerKey: null,
      },
    },
    {
      name: "멈춤 × 요약 없음",
      enabled: true,
      paused: true,
      configured: false,
      expected: {
        teamState: "paused",
        summaryPaused: false,
        chips: [{ kind: "state", labelKey: "aiHub.memory.chipPaused", tone: "warn" }],
        koChips: ["멈춤"],
        showTabDot: false,
        tabDotLabelKey: null,
        showSummaryBanner: false,
        summaryBannerKey: null,
      },
    },
    {
      name: "꺼짐 × 요약 있음",
      enabled: false,
      paused: false,
      configured: true,
      expected: {
        teamState: "off",
        summaryPaused: false,
        chips: [{ kind: "state", labelKey: "aiHub.memory.chipOff", tone: "neutral" }],
        koChips: ["꺼짐"],
        showTabDot: false,
        tabDotLabelKey: null,
        showSummaryBanner: false,
        summaryBannerKey: null,
      },
    },
    {
      name: "꺼짐 × 요약 없음",
      enabled: false,
      paused: false,
      configured: false,
      expected: {
        teamState: "off",
        summaryPaused: false,
        chips: [{ kind: "state", labelKey: "aiHub.memory.chipOff", tone: "neutral" }],
        koChips: ["꺼짐"],
        showTabDot: false,
        tabDotLabelKey: null,
        showSummaryBanner: false,
        summaryBannerKey: null,
      },
    },
  ];

  it.each(cases)("$name 조합의 칩 · 점 · 띠가 표와 같다", ({ enabled, paused, configured, expected }) => {
    const verdict = judgeAiMemoryStatus(makeNotice({ enabled, paused, configured }));
    expect(verdict.teamState).toBe(expected.teamState);
    expect(verdict.summaryPaused).toBe(expected.summaryPaused);
    expect(verdict.chips).toEqual(expected.chips);
    expect(verdict.chips.map((chip) => koFormat(chip.labelKey))).toEqual(expected.koChips);
    expect(verdict.showTabDot).toBe(expected.showTabDot);
    expect(verdict.tabDotLabelKey).toBe(expected.tabDotLabelKey);
    expect(verdict.showSummaryBanner).toBe(expected.showSummaryBanner);
    expect(verdict.summaryBannerKey).toBe(expected.summaryBannerKey);
  });

  it("꺼짐이 멈춤보다 우선한다(enabled: false, paused: true → 꺼짐 · 점 0 · 띠 0)", () => {
    const verdict = judgeAiMemoryStatus(makeNotice({ enabled: false, paused: true, configured: false }));
    expect(verdict.teamState).toBe("off");
    expect(verdict.summaryPaused).toBe(false);
    expect(verdict.showTabDot).toBe(false);
    expect(verdict.showSummaryBanner).toBe(false);
  });
});

describe("요약에 쓰는 AI 한 줄과 권한 경계 (운영자 vs 멤버)", () => {
  const configuredSummary: MemoryNotice["summary"] = {
    configured: true,
    provider: { name: "OpenAI", host: "api.openai.com" },
    modelId: "gpt-5.4-mini",
  };

  it("운영자는 제공자와 모델 이름을 보고(양성 대조), 호스트나 키는 섞이지 않는다", () => {
    expect(resolveAiMemorySummaryAi(configuredSummary, true)).toEqual({
      kind: "providerAndModel",
      key: "aiHub.memory.summaryAiProviderAndModel",
      provider: "OpenAI",
      model: "gpt-5.4-mini",
    });
    const text = formatAiMemorySummaryAi(configuredSummary, true, koFormat);
    expect(text).toBe("OpenAI · gpt-5.4-mini");
    expect(text).not.toContain("api.openai.com");

    expect(
      formatAiMemorySummaryAi({ configured: true, provider: { name: "Anthropic" } }, true, koFormat)
    ).toBe("Anthropic · 기본 모델");
    expect(formatAiMemorySummaryAi({ configured: false }, true, koFormat)).toBe("정해지지 않았어요");
  });

  it("운영자가 아닌 멤버에게는 모델 · 제공자 · 호스트 값이 일절 나가지 않는다(음성 대조)", () => {
    expect(resolveAiMemorySummaryAi(configuredSummary, false)).toEqual({
      kind: "plain",
      key: "aiHub.memory.summaryAiConfiguredMember",
    });
    const koText = formatAiMemorySummaryAi(configuredSummary, false, koFormat);
    const enText = formatAiMemorySummaryAi(configuredSummary, false, enFormat);
    for (const text of [koText, enText]) {
      expect(text).not.toContain("gpt-5.4-mini");
      expect(text).not.toContain("OpenAI");
      expect(text).not.toContain("api.openai.com");
    }
    expect(koText).toBe("서버 운영자가 정한 AI를 써요");
    expect(enText).toBe("Uses the AI chosen by the server operator");
    expect(formatAiMemorySummaryAi({ configured: false }, false, koFormat)).toBe("정해지지 않았어요");
  });
});

describe("기억 탭 사전 장부 (일곱 언어 완비 · 옛 말 0 · 경로 상수)", () => {
  const CATALOGS: Readonly<Record<string, Record<string, string>>> = {
    "ko-KR": koAiHubCatalog,
    "en-US": enAiHubCatalog,
    "ja-JP": jaAiHubCatalog,
    "zh-Hans": zhHansAiHubCatalog,
    "zh-Hant": zhHantAiHubCatalog,
    "es-419": esAiHubCatalog,
    "fr-FR": frAiHubCatalog,
  };

  it("기억 보기와 설정 › 기억 경로 상수 및 「무엇이 기억되나」 네 줄이 정확하다", () => {
    expect(AI_MEMORY_BROWSER_PATH).toBe("/memory");
    expect(AI_MEMORY_SETTINGS_PATH).toBe("/settings?section=memory");
    expect(AI_MEMORY_WHAT_IS_REMEMBERED_KEYS).toHaveLength(4);
    expect(AI_MEMORY_WHAT_IS_REMEMBERED_KEYS.map((key) => koFormat(key))).toEqual([
      "채널 대화의 요약",
      "팀이 기억하기로 한 내용",
      "사람끼리 나눈 DM은 기본적으로 제외해요.",
      "설정 › 기억에서 켜거나 멈추고 초기화할 수 있어요.",
    ]);
  });

  it("일곱 언어 장부에 모든 aiHub.memory.* 키가 비어 있지 않고, em-dash와 옛 말이 0건이다", () => {
    const keys = Object.keys(koAiHubCatalog).filter(
      (key) => key === "aiHub.tabs.memory" || key.startsWith("aiHub.memory.")
    );
    expect(keys.length).toBeGreaterThanOrEqual(25);
    for (const [locale, catalog] of Object.entries(CATALOGS)) {
      for (const key of keys) {
        const value = catalog[key];
        expect(value?.trim(), `${locale}:${key}`).toBeTruthy();
        expect(value, `${locale}:${key} no em-dash`).not.toMatch(/[—–]/);
      }
    }
    for (const key of keys) {
      expect(findLegacyTerms(koAiHubCatalog[key as keyof typeof koAiHubCatalog]), key).toEqual([]);
    }
  });
});
