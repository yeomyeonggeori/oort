import { describe, expect, it } from "vitest";
import enUS from "../../i18n/catalogs/en-US/hostedAgents.json";
import es419 from "../../i18n/catalogs/es-419/hostedAgents.json";
import frFR from "../../i18n/catalogs/fr-FR/hostedAgents.json";
import jaJP from "../../i18n/catalogs/ja-JP/hostedAgents.json";
import koKR from "../../i18n/catalogs/ko-KR/hostedAgents.json";
import zhHans from "../../i18n/catalogs/zh-Hans/hostedAgents.json";
import zhHant from "../../i18n/catalogs/zh-Hant/hostedAgents.json";

// 바로 넣기 카드의 말 (#8126 16번). 말은 쉽게 바꾸되 ADR-0162 QA2 「승인 전에 반드시 보여 줄 항목」은 하나도 빠지지 않는다. 웹과 폰이 이 사전을
// 함께 쓴다. 값이 카드에 실제로 서는지는 두 클라이언트의 보안 회귀 시험이 잰다.

const CATALOGS = { "ko-KR": koKR, "en-US": enUS, "ja-JP": jaJP, "zh-Hans": zhHans, "zh-Hant": zhHant, "es-419": es419, "fr-FR": frFR } as const;
const say = (catalog: Record<string, string>, key: string) => catalog[`hostedAgents.quickAdd.${key}`] ?? "";

describe.each(Object.entries(CATALOGS))("바로 넣기 카드의 사실: %s", (_locale, catalog) => {
  it("새로 주는 것이 0인 다섯 가지를 저마다 말한다: 권한 · 팀 기억 · 지난 글 읽기 · 팀원 호출 · 저절로 시작하는 일", () => {
    expect(say(catalog, "permZeroExtraGrants").match(/(?<!\d)0(?!\d)/g)).toHaveLength(5);
  });

  it("받는 것 둘과 쓰는 것 둘은 조합마다 두 토막으로 갈려 서로 다르게 읽힌다", () => {
    for (const keys of [["permReceiveInboxAndJobs", "permReceiveInboxOnly", "permReceiveJobsOnly"], ["permWriteAndReportRuns", "permWriteMessagesOnly", "permReportRunsOnly"]]) {
      const lines = keys.map((key) => say(catalog, key).split(" · "));
      for (const line of lines) expect(line).toHaveLength(2);
      const [both, first, second] = lines as [string[], string[], string[]];
      expect(first[0]).toBe(both[0]);
      expect(second[1]).toBe(both[1]);
      expect(first[1]).not.toBe(both[1]);
      expect(second[0]).not.toBe(both[0]);
    }
  });

  it("채널은 공개 · 둘러보기 · 멤버 수 · 게스트 · 기밀 · 보관을 여섯 토막으로, 채널 수는 전 · 후 · 상한으로 말한다", () => {
    for (const key of ["channelPublicListed", "channelPublicUnlisted", "channelPrivate"]) {
      expect(say(catalog, key).split(" · ")).toHaveLength(6);
      expect(say(catalog, key)).toContain("{memberCount, number}");
    }
    expect(new Set(["channelPublicListed", "channelPublicUnlisted", "channelPrivate"].map((key) => say(catalog, key))).size).toBe(3);
    for (const part of ["{before, number}", "{after, number}", "{max, number}"]) expect(say(catalog, "approvedChannelCount")).toContain(part);
  });

  it("긴 ID는 넷 모두 「자세히」 안의 줄에 있고, 읽는 범위 문장에는 때만 남는다", () => {
    expect(say(catalog, "visibleIds")).toContain("{agentId}");
    expect(say(catalog, "visibleIds")).toContain("{connectionId}");
    expect(say(catalog, "channelIdLabel")).toContain("{channelId}");
    expect(say(catalog, "permReadGrantId")).toContain("{grantId}");
    for (const key of ["permReadSinceApproved", "permReadHistory"]) {
      expect(say(catalog, key)).toContain("{approvedAt, date, medium}");
      expect(say(catalog, key)).toContain("{approvedAt, time, short}");
      expect(say(catalog, key)).not.toContain("{grantId}");
    }
  });
});

it("한국어 카드에는 안에서 쓰는 말이 없다", () => {
  const keys = Object.keys(koKR).filter((key) => /\.quickAdd\.(?:perm|channel(?:Public|Private|Id)|authMode|approvedChannel|visibleIds|details|memberNeeds)/.test(key));
  expect(keys.length).toBeGreaterThan(20);
  for (const key of keys) expect([key, /수신|비기밀|부여|일감|게시|스코프| ID/.exec((koKR as Record<string, string>)[key]!)?.[0]]).toEqual([key, undefined]);
});
