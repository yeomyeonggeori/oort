import { describe, expect, it } from "vitest";
import { loadMessageCatalog } from "../../i18n";
import { supportedLocales, type SupportedLocale } from "../../i18n/locale";
import { createMessageCopy } from "../../testkit";
import { inviteCardPreview, shownInviteName } from "./inviteCard";
import type { IssuedInvite } from "./inviteShare";

// 서버의 카드(`momo-server/src/routes/join_page/words.rs` · `view.rs`)가 하는 말. 글자 그대로 적어 둔다: 서버의 말을 고치면 여기와 일곱
// 사전도 함께 고친다. 서버 쪽 시험(`a_day_and_a_number_of_people_are_said_as_each_language_says_them`)이 같은 값을 붙든다.
const SERVER_SAYS: Record<SupportedLocale, { title: string; one: string; many: string; short: string }> = {
  "ko-KR": { title: "아침상자에 초대해요", one: "서아님이 보냈어요. 8월 1일까지, 한 명", many: "서아님이 보냈어요. 8월 1일까지, 1200명", short: "초대를 받았어요." },
  "en-US": { title: "You’re invited to 아침상자", one: "From 서아. For 1 person, until August 1", many: "From 서아. For 1200 people, until August 1", short: "You’re invited." },
  "ja-JP": { title: "아침상자に招待します", one: "서아さんから。8月1日まで、1人", many: "서아さんから。8月1日まで、1200人", short: "招待が届きました。" },
  "zh-Hans": { title: "邀请你加入 아침상자", one: "来自 서아。限 1 人，有效期至8月1日", many: "来自 서아。限 1200 人，有效期至8月1日", short: "你收到了一个邀请。" },
  "zh-Hant": { title: "邀請你加入 아침상자", one: "來自 서아。限 1 人，有效至8月1日", many: "來自 서아。限 1200 人，有效至8月1日", short: "你收到了一個邀請。" },
  "es-419": { title: "Te invitamos a 아침상자", one: "De 서아. Para 1 persona, hasta el 1 de agosto", many: "De 서아. Para 1200 personas, hasta el 1 de agosto", short: "Recibiste una invitación." },
  "fr-FR": { title: "Rejoignez 아침상자", one: "De la part de 서아. Pour 1 personne, jusqu’au 1 août", many: "De la part de 서아. Pour 1200 personnes, jusqu’au 1 août", short: "Vous avez reçu une invitation." },
};
const MONTHS: Partial<Record<SupportedLocale, string[]>> = {
  "en-US": ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  "es-419": ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
  "fr-FR": ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"],
};

function issued(over: { maxUses?: number; expiresAtMs?: number; voice?: IssuedInvite["voice"] } = {}): IssuedInvite {
  return {
    code: "Ab3-_xYz0123456789abcd",
    joinPage: true,
    voice: over.voice === undefined ? { locale: "ko-KR", timeZone: "Asia/Seoul" } : over.voice,
    invite: {
      id: "i",
      workspaceId: "w",
      codePreview: "9abcd",
      role: "member",
      maxUses: over.maxUses ?? 1,
      usedCount: 0,
      // 서울은 8월 1일 0시 30분, 뉴욕은 7월 31일 오전.
      expiresAtMs: over.expiresAtMs ?? Date.UTC(2026, 6, 31, 15, 30),
      createdBy: "m",
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  };
}
const NAMES = { workspaceName: "아침상자", makerName: "서아" };

describe("보낼 카드의 미리보기 (ADR-0243 D13)", () => {
  it.each(supportedLocales)("%s: 제목 · 설명이 서버의 카드와 글자까지 같다", async (locale) => {
    const say = createMessageCopy({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
    const voice = { locale, timeZone: "Asia/Seoul" };
    const { title, one, many, short } = SERVER_SAYS[locale];
    const picture = locale === "ko-KR" ? "ko" : locale === "en-US" ? "en" : "any";
    expect(inviteCardPreview({ ...NAMES, issued: issued({ voice }) }, say)).toEqual({ title, description: one, picture });
    expect(inviteCardPreview({ ...NAMES, issued: issued({ voice, maxUses: 1200 }) }, say).description).toBe(many);
    // 이름에 남는 글자가 없으면 서버는 만든 사람 줄을 통째로 짧은 말로 바꾼다.
    expect(inviteCardPreview({ ...NAMES, makerName: "\u202E\u200B", issued: issued({ voice }) }, say)).toEqual({ title, description: short, picture });
  });

  it.each(Object.entries(MONTHS))("%s: 열두 달의 이름이 서버와 같다", async (locale, months) => {
    const say = createMessageCopy({ messageLocale: locale, catalog: await loadMessageCatalog(locale as SupportedLocale) });
    for (const [at, month] of months!.entries()) {
      const { description } = inviteCardPreview({ ...NAMES, issued: issued({ expiresAtMs: Date.UTC(2026, at, 20), voice: { locale, timeZone: "UTC" } }) }, say);
      expect(description).toContain(month);
      expect(description).toContain("20");
    }
  });

  it("날은 함께 보낸 시간대의 날이다: 기기의 시간대도, 지역 표기도 아니다", async () => {
    const say = createMessageCopy({ messageLocale: "en-US", catalog: await loadMessageCatalog("en-US") });
    const day = (timeZone: string) => inviteCardPreview({ ...NAMES, issued: issued({ voice: { locale: "en-US", timeZone } }) }, say).description;
    expect(day("Asia/Seoul")).toContain("until August 1");
    expect(day("America/New_York")).toContain("until July 31");
  });

  it.each(supportedLocales)("%s: 서버가 언어와 시간대를 받지 않았으면 이름 하나와 두 언어다", async (locale) => {
    const say = createMessageCopy({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
    const card = inviteCardPreview({ ...NAMES, issued: issued({ voice: null }) }, say);
    expect(card).toEqual({ title: "아침상자", description: "초대를 받았어요. You’re invited.", picture: "any" });
  });
});

describe("이름 다듬기 (서버의 shown_name과 같은 사례)", () => {
  it("한 줄이고, 보이지 않는 글자가 없다", () => {
    for (const [raw, shown] of [
      ["  아침상자  ", "아침상자"],
      ["아침\n상자", "아침 상자"],
      ["아침\r\n\t 상자", "아침 상자"],
      ["a\u00A0\u3000\u2028b", "a b"],
      ["a\u0000\u0007\u001B[31mb", "a[31mb"],
      ["\u202Emoc.live\u202C", "moc.live"],
      ["\u2066a\u2069\u200F\u061Cb", "ab"],
      ["a\u200B\uFEFF\u2060\u00ADb", "ab"],
      ["\u3164\u115F\uFFA0a", "a"],
      ["a\u{E0061}\u{E007F}b", "ab"],
      ["a\u2800\u2800b", "a b"],
      ["가\u200D나\uFE0F다", "가나다"],
      ["a\u200D", "a"],
      ["\u200D\uFE0F", ""],
      ["🌱\u200D\u2800\u200D🌱\u200D", "🌱 🌱"],
      ["\u202E\u200B \n", ""],
    ] as const) {
      expect(shownInviteName(raw), JSON.stringify(raw)).toBe(shown);
    }
  });

  it("이어 붙인 그림은 하나로 남는다", () => {
    for (const name of ["👨\u200D👩\u200D👧\u200D👦 가족", "🏳\uFE0F\u200D🌈", "👩🏽\u200D🚀", "❤\uFE0F\u200D🔥 팀", "☀\uFE0F", "🇰🇷🇫🇷"]) {
      expect(shownInviteName(name)).toBe(name);
    }
  });

  it("40자에서 자르고 글자 하나를 가르지 않는다", () => {
    for (const one of ["가", "👨\u200D👩\u200D👧\u200D👦", "🇰🇷", "👍🏽", "❤\uFE0F", "e\u0301", "\u1112\u1161\u11AB", "각\u11A8"]) {
      expect(shownInviteName(one.repeat(40)), one).toBe(one.repeat(40));
      expect(shownInviteName(one.repeat(41)), one).toBe(`${one.repeat(40)}…`);
    }
    const a = (count: number) => "a".repeat(count);
    for (const [raw, shown] of [
      [`${a(40)} b`, `${a(40)}…`],
      [`${a(39)} b`, `${a(39)}…`],
      [`${a(38)} b`, `${a(38)} b`],
      [`${a(40)}  \u200B`, a(40)],
    ] as const) {
      expect(shownInviteName(raw), raw).toBe(shown);
    }
  });

  it("부호를 산처럼 얹은 글자는 글자 하나로 남는다", () => {
    const shown = shownInviteName(`a${"\u0301".repeat(5_000)}b`);
    expect(Array.from(shown)).toHaveLength(17);
    expect(shown.endsWith("b")).toBe(true);
  });
});
