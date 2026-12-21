import { describe, expect, it } from "vitest";
import raw from "../emoji/emojiCatalog.json";
import aliasList from "../emoji/presentationAliases.json";
import { parseWebCatalog, type RawCatalog } from "../emoji/catalog";
import { expressionMessageModel } from "../expressions/message";
import type { Expression } from "../expressions/types";
import {
  BIG_EMOJI_MAX,
  BIG_EMOJI_TABLES,
  BIG_EMOJI_WEB_MAX_VERSION,
  emojiOnlyCount,
  isBigEmojiBody,
} from "./bigEmoji";

// =============================================================================
// 큰 이모지 판정(R-9, #6768). 화면 없이 도는 표 시험.
//
// 지키는 줄(깨면 빨강): 글자 꼴 기본 글자의 「변이 선택자 · 피부색이 있어야 이모지」 줄 → 맨 ❤ · ™ 사례 / 이음 뼈대의 목록 대조 →
// 👍‍👍 사례 / 국기 짝의 목록 대조 → 🇦🇦 사례 / 판 대조 → 「더 새 판은 거짓」 / 상한 3 → 넷 사례 / 빈칸 건너뛰기 → 빈칸 사례.
// =============================================================================

const catalog = raw as unknown as RawCatalog;
const aliases = new Set(aliasList as string[]);
const WEB = BIG_EMOJI_WEB_MAX_VERSION;

function deriveBigEmojiTables(catalog: RawCatalog, aliases: ReadonlySet<string>) {
  const FE0F = 0xfe0f, ZWJ = 0x200d, KEYCAP = 0x20e3;
  const isMod = (cp: number) => cp >= 0x1f3fb && cp <= 0x1f3ff;
  const isRegion = (cp: number) => cp >= 0x1f1e6 && cp <= 0x1f1ff;
  const hex = (cp: number) => cp.toString(16);
  const forms: [string, number | undefined][] = [];
  for (const row of catalog.items) {
    const meta = catalog.metadata?.[row[0]];
    forms.push([row[0], meta?.version]);
    (((row as readonly unknown[])[5] as string[] | undefined) ?? []).forEach((skin, i) => forms.push([skin, meta?.skinVersions?.[i] ?? meta?.version]));
  }
  const emoji = new Set<number>(), text = new Set<number>(), modBases = new Set<number>(), components = new Set<number>();
  const flags = new Set<string>(), keycaps = new Set<string>(), tags = new Set<string>(), zwj = new Set<string>();
  const recentMax = new Map<string, number>();
  const singles = new Set<number>();
  for (const [glyph] of forms) {
    const cps = [...glyph.replaceAll("\uFE0F", "")].map((ch) => ch.codePointAt(0) ?? 0);
    if (cps.length === 1) singles.add(cps[0]);
  }
  for (const [glyph, version] of forms) {
    const all = [...glyph].map((ch) => ch.codePointAt(0) ?? 0);
    const cps = all.filter((cp) => cp !== FE0F);
    const key = cps.map(hex).join(".");
    if (typeof version === "number" && version > 13.1) {
      const skeleton = cps.filter((cp) => !isMod(cp)).map(hex).join(".") + (cps.some(isMod) ? "~" : "");
      recentMax.set(skeleton, Math.max(recentMax.get(skeleton) ?? 0, version));
    }
    if (cps.length === 1) {
      (all.includes(FE0F) && !aliases.has(glyph) ? text : emoji).add(cps[0]);
    } else if (cps.includes(ZWJ)) {
      zwj.add(cps.filter((cp) => cp !== ZWJ && !isMod(cp)).map(hex).join("."));
      for (const cp of cps) if (cp !== ZWJ && !isMod(cp) && !singles.has(cp)) components.add(cp);
      for (let i = 1; i < cps.length; i += 1) if (isMod(cps[i])) modBases.add(cps[i - 1]);
    } else if (cps.length === 2 && isRegion(cps[0]) && isRegion(cps[1])) {
      flags.add(String.fromCharCode(cps[0] - 0x1f1e6 + 65, cps[1] - 0x1f1e6 + 65));
    } else if (cps[cps.length - 1] === KEYCAP) {
      keycaps.add(String.fromCodePoint(cps[0]));
    } else if (cps.length === 2 && isMod(cps[1])) {
      modBases.add(cps[0]);
    } else if (cps[0] === 0x1f3f4 && cps[cps.length - 1] === 0xe007f) {
      tags.add(key);
    } else {
      throw new Error("unclassified catalog form " + key);
    }
  }
  const recent = new Map<number, string[]>();
  for (const [skeleton, version] of recentMax) {
    const list = recent.get(version) ?? [];
    list.push(skeleton);
    recent.set(version, list);
  }
  const ranges = (set: Set<number>) => {
    const sorted = [...set].sort((a, b) => a - b);
    const out: [number, number][] = [];
    for (const cp of sorted) {
      const last = out[out.length - 1];
      if (last && last[1] === cp - 1) last[1] = cp;
      else out.push([cp, cp]);
    }
    return out.map(([a, b]) => (a === b ? hex(a) : hex(a) + "-" + hex(b))).join(" ");
  };
  return {
    emoji: ranges(emoji),
    textPresentation: ranges(text),
    modifierBases: ranges(modBases),
    zwjComponents: ranges(components),
    flags: [...flags].sort().join(" "),
    keycaps: [...keycaps].sort().join(""),
    tags: [...tags].sort().join(" "),
    zwj: [...zwj].sort().join(" "),
    recent: [...recent.entries()].sort((a, b) => a[0] - b[0]).map(([v, keys]) => v + ":" + keys.sort().join(" ")).join("|"),
  };
}

describe("표는 목록에서 뽑은 것과 같다", () => {
  it("코어 이모지 목록(emojibase)에서 다시 뽑은 표와 글자 하나 다르지 않다 — 다르면 실패 문구의 표로 바꾼다", () => {
    expect({ ...BIG_EMOJI_TABLES }).toEqual(deriveBigEmojiTables(catalog, aliases));
  });

  it("목록의 모든 꼴(피부색 꼴 포함)은 이모지 하나로 센다", () => {
    const misses: string[] = [];
    for (const row of catalog.items) {
      const skins = ((row as readonly unknown[])[5] as string[] | undefined) ?? [];
      for (const glyph of [row[0], ...skins]) {
        if (emojiOnlyCount(glyph, Infinity) !== 1) misses.push(glyph);
      }
    }
    expect(misses).toEqual([]);
  });

  it("이모지 꼴이 기본인 글자는 변이 선택자를 떼어도 하나다(👍️ = 👍)", () => {
    for (const glyph of aliases) {
      expect(emojiOnlyCount(glyph.replaceAll("\uFE0F", ""), Infinity), glyph).toBe(1);
    }
  });
});

describe("판: 화면이 그릴 수 없는 새 이모지는 크게 만들지 않는다", () => {
  const forms = catalog.items.map((row) => ({ glyph: row[0], version: catalog.metadata?.[row[0]]?.version ?? 0 }));

  it("웹 기준판은 웹 고르개가 거르는 판과 같다", () => {
    const at = (version: number): RawCatalog => ({ v: 2, items: [["😀", "x", [], [], 0]], metadata: { "😀": { ko: "x", version } } });
    expect(parseWebCatalog(at(WEB))).toHaveLength(1);
    expect(parseWebCatalog(at(WEB + 0.1))).toHaveLength(0);
  });

  it("기준판보다 새 이모지는 거짓, 그 판이면 참", () => {
    const newer = forms.filter((form) => form.version > WEB);
    expect(newer.length).toBeGreaterThan(0);
    for (const form of newer) {
      expect(isBigEmojiBody(form.glyph, WEB), form.glyph).toBe(false);
      expect(isBigEmojiBody(form.glyph, form.version), form.glyph).toBe(true);
    }
  });

  it("폰처럼 낮은 판을 넘기면 그 판 뒤의 이모지(🫩 Emoji 16)는 거짓, 옛 이모지(👍)는 참", () => {
    expect(isBigEmojiBody("🫩", 15.1)).toBe(false);
    expect(isBigEmojiBody("🫩", 16)).toBe(true);
    expect(isBigEmojiBody("👍", 13.1)).toBe(true);
  });
});

/** [본문, 개수(0 = 이모지만이 아님), 까닭] */
const TABLE: readonly [string, number, string][] = [
  // 낱개
  ["👍", 1, "낱개 이모지"],
  ["a", 0, "글자"],
  ["🎉", 1, "낱개 이모지"],
  ["\uE000", 0, "목록에 없는 글자(사용자 영역)"],
  // 변이 선택자
  ["❤️", 1, "글자 꼴 기본 + 변이 선택자"],
  ["❤", 0, "글자 꼴 기본, 변이 선택자 없음 = 글자"],
  ["™️", 1, "™ + 변이 선택자"],
  ["™", 0, "맨 ™ 는 문장 부호처럼 글자다"],
  ["©", 0, "맨 © 는 글자다"],
  ["‼", 0, "맨 ‼ 는 문장 부호다"],
  ["👍️", 1, "이모지 꼴 기본 + 군더더기 변이 선택자"],
  ["❤︎", 0, "글자 꼴 선택자(U+FE0E)"],
  // 피부색
  ["👍🏽", 1, "피부색은 한 개"],
  ["☝🏻", 1, "글자 꼴 기본 + 피부색"],
  ["🏽", 0, "피부색 혼자"],
  ["🍕🏻", 0, "피부색을 받지 않는 바탕"],
  // 이음
  ["👨‍👩‍👧‍👦", 1, "가족은 한 개"],
  ["🧑🏻‍🤝‍🧑🏿", 1, "피부색이 다른 손잡은 사람은 한 개"],
  ["🏳️‍🌈", 1, "무지개 깃발은 한 개"],
  ["👍‍👍", 0, "목록에 없는 이음"],
  ["👨‍", 0, "끝에 남은 이음 글자"],
  ["🦰", 0, "머리 부품 혼자"],
  // 국기 · 키캡 · 태그 깃발
  ["🇰🇷", 1, "국기는 한 개"],
  ["🇰🇷🇯🇵🇺🇸", 3, "국기 셋"],
  ["🇦🇦", 0, "목록에 없는 지역 짝"],
  ["🇰", 0, "지역 글자 하나"],
  ["1️⃣", 1, "키캡"],
  ["1", 0, "숫자"],
  ["1⃣", 0, "변이 선택자 없는 키캡(목록 밖 꼴)"],
  ["🏴󠁧󠁢󠁥󠁮󠁧󠁿", 1, "잉글랜드 깃발(태그)"],
  ["🏴󠁧󠁢", 0, "닫히지 않은 태그"],
  // 개수
  ["👍👍", 2, "둘"],
  ["👍 👍 👍", 3, "셋, 사이 빈칸"],
  ["👍👍👍👍", 4, "넷은 크게 만들지 않는다"],
  ["👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦", 3, "가족 셋"],
  ["👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦", 4, "가족 넷"],
  // 빈칸
  ["  🎉  ", 1, "앞뒤 빈칸"],
  ["🎉\n🎉", 2, "줄바꿈도 사이 빈칸"],
  ["", 0, "빈 본문"],
  ["   ", 0, "빈칸뿐"],
  ["🎉\u200B", 0, "폭 없는 빈칸은 빈칸이 아니다"],
  // 글 · 문장 부호 · 링크 · 코드 · 인용 · 팀 표현
  ["👍!", 0, "문장 부호"],
  ["👍 좋아요", 0, "글자와 섞임"],
  ["👍1", 0, "숫자와 섞임"],
  ["https://x.test 👍", 0, "링크"],
  ["[👍](https://x.test)", 0, "링크 문법"],
  ["`👍`", 0, "코드"],
  ["```\n👍\n```", 0, "코드 블록"],
  ["> 👍", 0, "인용"],
  [":party:", 0, "팀 표현 낱말"],
  ["👍 :party:", 0, "이모지 + 팀 표현"],
];

describe("판정 표(R-9)", () => {
  it.each(TABLE)("%j → %i (%s)", (body, count, _why) => {
    const got = emojiOnlyCount(body, WEB, 99);
    expect(got).toBe(count);
    expect(isBigEmojiBody(body, WEB)).toBe(count >= 1 && count <= BIG_EMOJI_MAX);
  });

  it("표는 30사례 이상이고 참 · 거짓이 모두 있다", () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(30);
    expect(TABLE.filter(([, count]) => count >= 1 && count <= BIG_EMOJI_MAX).length).toBeGreaterThanOrEqual(10);
    expect(TABLE.filter(([, count]) => count === 0 || count > BIG_EMOJI_MAX).length).toBeGreaterThanOrEqual(10);
  });

  it("없는 본문은 거짓", () => {
    expect(isBigEmojiBody(null, WEB)).toBe(false);
    expect(isBigEmojiBody(undefined, WEB)).toBe(false);
  });

  it("상한을 넘으면 더 읽지 않는다(넷째에서 멈춘 값)", () => {
    expect(emojiOnlyCount("👍".repeat(500), WEB)).toBe(BIG_EMOJI_MAX + 1);
  });

  it("팀 표현의 크기 규칙은 그대로다 — 표현 하나는 지금처럼 크고, 이 판정은 거짓", () => {
    const party = { id: "e1", name: "party", displayName: "파티", status: "active", tags: [] } as unknown as Expression;
    expect(expressionMessageModel(":party:", [party]).size).toBe("large");
    expect(expressionMessageModel(":party: 👍", [party]).size).toBe("inline");
    expect(isBigEmojiBody(":party:", WEB)).toBe(false);
  });
});
