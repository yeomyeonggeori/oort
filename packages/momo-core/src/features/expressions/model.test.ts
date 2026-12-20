import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import { describe, expect, it } from "vitest";
import { FIXTURE_EXPRESSIONS, FIXTURE_HIDDEN_DELTA, FIXTURE_LIST, FIXTURE_NOW_MS, FIXTURE_READY_DRAFT, FIXTURE_WORKSPACE_ID, fixtureManualDraft } from "./fixtures";
import { applyExpressionList, compareExpressionVersions, emptyExpressionCache, expressionCacheNeedsRefresh, isNextExpressionVersion, sameExpressionMedia } from "./cache";
import { expressionChoice, expressionDecider, expressionDraftCard, matchesExpressionChoice } from "./cards";
import { buildExpressionMessage, expressionAltText, expressionFallbackBody, expressionMessageModel, expressionResultMessage, expressionToken, isExpressionName, tokenizeExpressionReaction, tokenizeExpressions } from "./message";
import { koreanInitials, searchExpressions } from "./search";
import { emptyExpressionUsage, frequentExpressions, recentExpressions, recordExpressionUse, restoreExpressionUsage } from "./usage";
import { MANUAL_UPLOAD_CODES } from "./types";

const [party, faint, thumbs] = FIXTURE_EXPRESSIONS;
const onlyExpressions = (body: string) => tokenizeExpressions(body, FIXTURE_EXPRESSIONS).filter((token) => token.type === "expression");

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });

describe("expression search", () => {
  it("searches names, Korean labels, tags and emoji tags", () => {
    for (const query of ["PARTY", "  앵무  ", "축하", "🎉"]) expect(searchExpressions(FIXTURE_EXPRESSIONS, query).map((item) => item.id)).toEqual([party.id]);
    expect(searchExpressions(FIXTURE_EXPRESSIONS, "좋아요")[0].id).toBe(thumbs.id);
    expect(searchExpressions(FIXTURE_EXPRESSIONS, "없음")).toEqual([]);
  });
  it("handles Hangul initials, doubled consonants, and NFC", () => {
    expect(koreanInitials("기절 꽈악 ABC")).toBe("ㄱㅈ ㄲㅇ ABC");
    expect(searchExpressions(FIXTURE_EXPRESSIONS, "ㄱㅈ")[0].id).toBe(faint.id);
    expect(searchExpressions(FIXTURE_EXPRESSIONS, "ㅍㅌ")[0].id).toBe(party.id);
    expect(searchExpressions(FIXTURE_EXPRESSIONS, "기절".normalize("NFD"))[0].id).toBe(faint.id);
    expect(searchExpressions(FIXTURE_EXPRESSIONS, "ㄴㄴ")).toEqual([]);
  });
  it("ranks exact names before prefixes, tags and frequency; stable ties", () => {
    const exact = { ...party, name: "dance", id: "exact", tags: [] };
    const prefix = { ...faint, name: "dance_more", id: "prefix", tags: [] };
    const tag = { ...thumbs, id: "tag", tags: ["dance"] };
    let usage = emptyExpressionUsage(FIXTURE_WORKSPACE_ID, "member");
    for (let i = 0; i < 3; i++) usage = recordExpressionUse(usage, "tag", i);
    expect(searchExpressions([tag, prefix, exact], "dance", usage).map((item) => item.id)).toEqual(["exact", "prefix", "tag"]);
    expect(searchExpressions([tag, prefix, exact], "", usage)[0].id).toBe("tag");
    expect(searchExpressions([party, { ...faint, status: "hidden", media: null }], "")).toEqual([party]);
  });
});

describe("expression tokens and message model (a)", () => {
  it("keeps exact tokens and original body; no extra sending field or props", () => {
    expect(buildExpressionMessage(party)).toEqual({ body: ":party_parrot:" });
    expect(expressionMessageModel(":party_parrot:", FIXTURE_EXPRESSIONS).fallbackBody).toBe(":party_parrot:");
    expect(tokenizeExpressions("앞 :party_parrot: 뒤", FIXTURE_EXPRESSIONS).map((token) => token.text).join("")).toBe("앞 :party_parrot: 뒤");
    expect(onlyExpressions(":party_parrot::ki_jeol:")).toHaveLength(2);
  });
  it("keeps code, escaped tokens, URLs and link destinations literal", () => {
    const samples = [
      "`:party_parrot:`", "``code ` :party_parrot:``", "\\:party_parrot:",
      "```text\n:party_parrot:\n```", "~~~\n:party_parrot:\n~~~", "    :party_parrot:",
      "> ~~~\n> :party_parrot:\n> ~~~", "- ~~~\n  :party_parrot:\n  ~~~",
      "> > ```\n> > :party_parrot:\n> > ```", ">     :party_parrot:",
      "https://example.org/:party_parrot:", "<https://example.org/:party_parrot:>",
      "[label](/path/:party_parrot:)", "[label](/nested(a):party_parrot:)",
    ];
    for (const body of samples) {
      expect(onlyExpressions(body), body).toEqual([]);
      expect(tokenizeExpressions(body, FIXTURE_EXPRESSIONS).map((token) => token.text).join(""), body).toBe(body);
    }
    expect(onlyExpressions("```\n:party_parrot:\n```\n:ki_jeol:")[0].text).toBe(":ki_jeol:");
    expect(onlyExpressions("`:party_parrot:` :ki_jeol:")).toHaveLength(1);
    expect(onlyExpressions("\\\\:party_parrot:")).toHaveLength(1);
  });
  it("accepts only exact known active reaction tokens, without trimming", () => {
    expect(tokenizeExpressionReaction(":party_parrot:", FIXTURE_EXPRESSIONS).type).toBe("expression");
    for (const value of [":missing:", " :party_parrot:", ":party_parrot: ", "hi :party_parrot:", ":PARTY_PARROT:", ":party_parrot::ki_jeol:", "👍"]) expect(tokenizeExpressionReaction(value, FIXTURE_EXPRESSIONS)).toEqual({ type: "text", text: value });
    expect(tokenizeExpressionReaction(":party_parrot:", [{ ...party, status: "deleted", media: null }]).type).toBe("text");
  });
  it.each([1, 2, 6, 7])("sizes %i pure expressions at the boundary", (count) => {
    expect(expressionMessageModel(Array(count).fill(":party_parrot:").join(" \n"), FIXTURE_EXPRESSIONS).size).toBe(count === 1 ? "large" : count <= 6 ? "medium" : "inline");
  });
  it.each(["", "hello :party_parrot:", ":party_parrot:!", ":missing:", ":party_parrot: 👍", "`:party_parrot:`"])("keeps mixed/unknown body inline: %s", (body) => {
    expect(expressionMessageModel(body, FIXTURE_EXPRESSIONS).size).toBe("inline");
  });
  it("retains whitespace in fallback and never substitutes a mutable display name", () => {
    const body = " \n:party_parrot: ";
    const renamed = { ...party, displayName: "다른 표시 이름" };
    expect(expressionFallbackBody(body)).toBe(body);
    expect(expressionMessageModel(body, [renamed]).fallbackBody).toBe(body);
    expect(expressionAltText(renamed)).toBe("다른 표시 이름 · 축하");
    expect(expressionMessageModel(body, [{ ...renamed, status: "hidden", media: null }]).size).toBe("inline");
    expect(() => buildExpressionMessage({ ...party, status: "deleted", media: null })).toThrow();
  });
  it("uses 2–30 ASCII name characters within the 32-char reaction ceiling", () => {
    expect(expressionToken("a".repeat(30))).toHaveLength(32);
    for (const name of ["x", "a".repeat(31), "한글", "CAPS", "bad/name", ":aa:"]) expect(isExpressionName(name)).toBe(false);
    expect(() => expressionToken("bad name")).toThrow();
  });
  it("revalidates result-card sends against live identity and state", () => {
    const result = { id: party.id, name: party.name, token: ":party_parrot:" };
    expect(expressionResultMessage(result, FIXTURE_EXPRESSIONS)).toEqual({ body: ":party_parrot:" });
    expect(expressionResultMessage(result, [])).toBeNull();
    expect(expressionResultMessage({ ...result, name: "ki_jeol" }, FIXTURE_EXPRESSIONS)).toBeNull();
    expect(expressionResultMessage({ ...result, token: ":ki_jeol:" }, FIXTURE_EXPRESSIONS)).toBeNull();
  });
});

describe("device-local successful-use history", () => {
  it("orders recent by time, frequent by count first, and never mutates prior state", () => {
    const empty = emptyExpressionUsage(FIXTURE_WORKSPACE_ID, "member");
    let usage = recordExpressionUse(empty, party.id, 10);
    usage = recordExpressionUse(usage, party.id, 20);
    usage = recordExpressionUse(usage, faint.id, 30);
    expect(empty.entries).toEqual([]);
    expect(recentExpressions(usage).map((item) => item.id)).toEqual([faint.id, party.id]);
    expect(frequentExpressions(usage).map((item) => item.id)).toEqual([party.id, faint.id]);
    expect(frequentExpressions(usage, new Set([faint.id]))).toHaveLength(1);
    expect(recordExpressionUse(usage, party.id, 0).entries.find((entry) => entry.id === party.id)?.lastUsedAtMs).toBe(20);
  });
  it("breaks ties deterministically and caps counts", () => {
    let usage = recordExpressionUse(emptyExpressionUsage("ws", "member"), "b", 10);
    usage = recordExpressionUse(usage, "a", 10);
    expect(recentExpressions(usage).map((entry) => entry.id)).toEqual(["a", "b"]);
    usage.entries[0].count = Number.MAX_SAFE_INTEGER;
    expect(recordExpressionUse(usage, "a", 11).entries[0].count).toBe(Number.MAX_SAFE_INTEGER);
    expect(recordExpressionUse(usage, "a", NaN)).toBe(usage);
  });
  it("rejects other-account/workspace storage and corrupt/duplicate entries", () => {
    const usage = recordExpressionUse(emptyExpressionUsage("ws", "person"), "a", 10);
    expect(restoreExpressionUsage(usage, "other", "person").entries).toEqual([]);
    expect(restoreExpressionUsage(usage, "ws", "other").entries).toEqual([]);
    const corrupt = { ...usage, entries: [null, { id: "a", count: -1, lastUsedAtMs: 0 }, ...usage.entries, ...usage.entries] };
    expect(restoreExpressionUsage(corrupt, "ws", "person")).toEqual(usage);
    expect(restoreExpressionUsage(null, "ws", "person").entries).toEqual([]);
    expect(restoreExpressionUsage({ ...usage, v: 2 }, "ws", "person").entries).toEqual([]);
  });
});

describe("fetch-failure approval cards and exact preview choice", () => {
  it.each(MANUAL_UPLOAD_CODES)("preserves source and upload control for %s", (code) => {
    const draft = fixtureManualDraft(code);
    const card = expressionDraftCard(draft, FIXTURE_NOW_MS);
    expect(card).toMatchObject({ state: "manual_upload_required", sourceLink: "https://giphy.com/gifs/example", code, canApprove: false, canUpload: true, preview: null });
    // The agent card's link is the site alone (#5966).
    expect(card.sourceSiteLink).toBe("https://giphy.com/");
    expect(ko(card.uploadLabelKey)).toBe("직접 올리기");
    expect(expressionChoice(draft, FIXTURE_NOW_MS)).toBeNull();
  });
  it("lets only a non-guest within the add policy decide, and keeps the buttons while the role is unknown (#5966)", () => {
    // Blocked: a guest under either policy, a plain member when only admins add.
    expect(expressionDecider("guest", "members")).toEqual({ canDecide: false, reasonKey: "expressions.approval.guestsCannotDecide" });
    expect(expressionDecider("guest", "admins")).toEqual({ canDecide: false, reasonKey: "expressions.approval.guestsCannotDecide" });
    expect(expressionDecider("member", "admins")).toEqual({ canDecide: false, reasonKey: "expressions.approval.adminsDecide" });
    // Allowed: owners and admins always, members when members add, and nobody is locked out on a role not yet read.
    expect(expressionDecider("owner", "admins")).toEqual({ canDecide: true });
    expect(expressionDecider("admin", "admins")).toEqual({ canDecide: true });
    expect(expressionDecider("member", "members")).toEqual({ canDecide: true });
    expect(expressionDecider(undefined, "admins")).toEqual({ canDecide: true });
  });
  it("keeps the source link to the site alone whatever the draft carries (#5966)", () => {
    const base = fixtureManualDraft("source_unavailable");
    const withSource = (sourceUrl: unknown) => expressionDraftCard({ ...base, origin: { ...base.origin, sourceUrl } } as typeof base, FIXTURE_NOW_MS).sourceSiteLink;
    expect(withSource("https://user:pw@media.example.com:8443/cats/wave.gif?sig=1#x")).toBe("https://media.example.com:8443/");
    expect(withSource("https://media.example.com/")).toBe("https://media.example.com/");
    expect(withSource("javascript:alert(1)")).toBeNull();
    expect(withSource("not a url")).toBeNull();
    expect(withSource(undefined)).toBeNull();
  });
  it("requires an unexpired ready preview; replacement invalidates the viewed choice", () => {
    const choice = expressionChoice(FIXTURE_READY_DRAFT, FIXTURE_NOW_MS)!;
    expect(matchesExpressionChoice(FIXTURE_READY_DRAFT, choice, FIXTURE_NOW_MS)).toBe(true);
    expect(matchesExpressionChoice({ ...FIXTURE_READY_DRAFT, revision: "2" }, choice, FIXTURE_NOW_MS)).toBe(false);
    expect(matchesExpressionChoice(FIXTURE_READY_DRAFT, { ...choice, sha256: "0".repeat(64) }, FIXTURE_NOW_MS)).toBe(false);
    expect(matchesExpressionChoice(FIXTURE_READY_DRAFT, { ...choice, draftId: "other" }, FIXTURE_NOW_MS)).toBe(false);
    expect(expressionChoice(FIXTURE_READY_DRAFT, FIXTURE_READY_DRAFT.expiresAtMs)).toBeNull();
    expect(expressionDraftCard(fixtureManualDraft(), FIXTURE_READY_DRAFT.expiresAtMs).canUpload).toBe(false);
    expect(expressionDraftCard(FIXTURE_READY_DRAFT, FIXTURE_NOW_MS, false)).toMatchObject({ state: "settled", canApprove: false, canUpload: false, preview: null });
  });
});

describe("workspace catalogue cache", () => {
  const empty = emptyExpressionCache(FIXTURE_WORKSPACE_ID, "member");
  it("applies snapshot/delta and evicts hidden images without disturbing other rows", () => {
    const initial = applyExpressionList(empty, FIXTURE_LIST);
    expect(initial.applied).toBe(true);
    expect(empty.items).toEqual([]);
    const update = applyExpressionList(initial.cache, FIXTURE_HIDDEN_DELTA);
    expect(update.applied).toBe(true);
    expect(update.cache.items.map((item) => item.id)).not.toContain(party.id);
    expect(update.cache.items).toHaveLength(2);
    expect(update.evictImageIds).toEqual([party.id]);
    expect(applyExpressionList(update.cache, FIXTURE_LIST).applied).toBe(false);
  });
  // #5575: 같은 그림을 다시 읽었는데 키 차례만 다르면(계약은 차례를 정하지 않는다) 앞 판은 JSON 문자열이 달라 모든 그림을 걷었다
  // (30초마다 · 창 포커스마다 clearImages → 세대 교체). 값으로 견주면 걷지 않고, 그림이 정말 바뀐 등록만 걷는다.
  it("does not evict a picture whose media merely arrives with its keys in another order (#5575)", () => {
    const current = applyExpressionList(empty, FIXTURE_LIST).cache;
    const reordered = (media: NonNullable<typeof party.media>) => JSON.parse(JSON.stringify({
      thumb: Object.fromEntries(Object.entries(media.thumb).reverse()),
      large: Object.fromEntries(Object.entries(media.large).reverse()),
      small: Object.fromEntries(Object.entries(media.small).reverse()),
    })) as NonNullable<typeof party.media>;
    const reread = applyExpressionList(current, { ...FIXTURE_LIST, items: FIXTURE_LIST.items.map((item) => ({ ...item, media: reordered(item.media!) })) });
    expect(reread.applied).toBe(true);
    expect(reread.evictImageIds).toEqual([]);
    expect(sameExpressionMedia(party.media, reordered(party.media!))).toBe(true);
    // 정말로 바뀐 그림(sha · 크기 · 형식)은 그 등록만 걷는다.
    const changed = { ...party, version: "4", media: { ...party.media!, large: { ...party.media!.large, sha256: "b".repeat(64) } } };
    const update = applyExpressionList(current, { ...FIXTURE_HIDDEN_DELTA, items: [changed] });
    expect(update.applied).toBe(true);
    expect(update.evictImageIds).toEqual([party.id]);
    for (const field of ["mime", "bytes", "width", "height", "frameCount", "durationMs"] as const) {
      const other = { ...party.media!, thumb: { ...party.media!.thumb, [field]: field === "mime" ? "image/gif" : party.media!.thumb[field] as number + 1 } };
      expect(sameExpressionMedia(party.media, other), field).toBe(false);
    }
    expect(sameExpressionMedia(null, null)).toBe(true);
    expect(sameExpressionMedia(party.media, null)).toBe(false);
  });
  it("rejects another workspace, a delta gap, duplicate names/ids and renames", () => {
    const current = applyExpressionList(empty, FIXTURE_LIST).cache;
    expect(applyExpressionList(current, { ...FIXTURE_LIST, workspaceId: "other" }).needsFullRefresh).toBe(true);
    const foreignEmpty = applyExpressionList(current, { ...FIXTURE_LIST, workspaceId: "other", items: [] });
    expect(foreignEmpty).toMatchObject({ applied: false, needsFullRefresh: true });
    expect(foreignEmpty.cache).toBe(current);
    expect(applyExpressionList(current, { ...FIXTURE_HIDDEN_DELTA, baseVersion: "2" }).needsFullRefresh).toBe(true);
    expect(applyExpressionList(current, { ...FIXTURE_HIDDEN_DELTA, items: [{ ...party, workspaceId: "other", version: "4" }] }).applied).toBe(false);
    expect(applyExpressionList(current, { ...FIXTURE_LIST, items: [party, party] }).applied).toBe(false);
    expect(applyExpressionList(current, { ...FIXTURE_LIST, items: [party, { ...faint, name: party.name }] }).applied).toBe(false);
    expect(applyExpressionList(current, { ...FIXTURE_HIDDEN_DELTA, items: [{ ...party, name: "new_name", version: "4" }] }).applied).toBe(false);
  });
  it("knows the version right after another one, on digits and not on a number (a response is laid over the cache as a delta only then, #5491)", () => {
    for (const [prior, next] of [["0", "1"], ["3", "4"], ["9", "10"], ["99", "100"], ["199", "200"], ["9007199254740992", "9007199254740993"], ["9223372036854775806", "9223372036854775807"]])
      expect(isNextExpressionVersion(prior, next), `${prior} -> ${next}`).toBe(true);
    // 사이에 다른 변경이 끼었거나(+2), 같거나 앞선 version 이거나, 십진 글자가 아니면 「바로 다음」이 아니다.
    for (const [prior, next] of [["3", "5"], ["3", "3"], ["4", "3"], ["9", "11"], ["9007199254740992", "9007199254740994"], ["3", "04"], ["03", "4"], ["3", ""], ["", "1"], ["3", "4 "], ["a", "b"]])
      expect(isNextExpressionVersion(prior, next), `${prior} -> ${next}`).toBe(false);
  });
  it("detects bigint changes without number rounding and treats reset as authoritative", () => {
    expect(compareExpressionVersions("9007199254740993", "9007199254740992")).toBeGreaterThan(0);
    expect(compareExpressionVersions("10", "9")).toBeGreaterThan(0);
    expect(() => compareExpressionVersions("01", "1")).toThrow();
    const current = applyExpressionList(empty, FIXTURE_LIST).cache;
    expect(expressionCacheNeedsRefresh(current, FIXTURE_WORKSPACE_ID, "4")).toBe(true);
    expect(expressionCacheNeedsRefresh(current, "other", "4")).toBe(false);
    expect(expressionCacheNeedsRefresh(current, FIXTURE_WORKSPACE_ID, "2")).toBe(false);
    const update = applyExpressionList(current, { ...FIXTURE_LIST, version: "4", items: [faint] });
    expect(update.cache.items).toEqual([faint]);
    expect(update.evictImageIds).toEqual([party.id, thumbs.id]);
  });
});
