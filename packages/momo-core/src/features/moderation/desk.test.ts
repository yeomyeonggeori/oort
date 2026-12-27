import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import {
  agoWords, askDelete, canDeleteToo, canRestore, caseMark, caseReasonKey, caseWhere, doneWords, endedByMyPress, fetchCase, isLate, parseCase, pressCase,
  pressRefusal, PRESS_REFUSAL_KEYS, reportedBy, takeDownSlot, type CasePress, type DeskCase,
} from "./desk";
import { fetchCases } from "./deskList";

// 처리함의 판정과 말 (ADR-0241 D3 · D7 · D11). 말은 결정 문서의 글자 그대로다: 고치면 문서부터 고친다.

const locale = createLocaleService({ ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"], timeZone: "Asia/Seoul" }), catalog: koCatalog });
const ko = locale.formatMessage;
const say = (ref: { key: never; values?: never } | { key: string; values?: unknown }) => ko(ref.key as never, ref.values as never);
const WS = "00000000-0000-7000-8000-000000000001";
const CASE = "0199cccc-0000-7000-8000-000000000001";
const ME = "0199AAAA-0000-7000-8000-000000000001", OTHER = "0199aaaa-0000-7000-8000-000000000002", TAE = "0199aaaa-0000-7000-8000-000000000003";
const AT = 1_785_238_380_000;

const copy = (over: object = {}) => ({ name: "문태경", messageType: "text", body: "그만 물어보세요", cardWords: [], edited: false, files: [], ...over });
const report = (n: number, over: object = {}) => ({ id: "0199dddd-0000-7000-8000-00000000000" + n, reason: "harassment", reportedAtMs: AT, by: { memberId: OTHER, name: "한지후" }, copy: copy(), changed: false, ...over });
const wire = (over: object = {}) => ({
  id: CASE, target: { kind: "message", id: "0199eeee-0000-7000-8000-000000000007" }, openedAtMs: AT, outcome: null, nameHidden: false, gone: false,
  whose: { memberId: TAE, name: "문태경", kind: "human" }, place: { kind: "direct" }, reports: [report(1)], takeDown: "you", removal: "allowed", history: [], ...over,
});
const made = (over: object = {}): DeskCase => parseCase(wire(over));
const step = (action: string, by: string | null, over: object = {}) => ({ action, ...(by ? { by: { memberId: by, name: by === ME ? "서하늘" : "강도윤" } } : {}), atMs: AT + 1000, messageDeleted: false, ...over });

describe("사건 하나를 읽는다", () => {
  it("같은 사본을 보고 한 신고는 한 글 아래에 모이고, 고친 뒤의 신고는 제 글을 따로 갖는다", () => {
    const c = made({
      reports: [
        report(1, { changed: true }),
        report(2, { by: undefined, reason: "other", note: "또 그래요", changed: true }),
        report(3, { copy: copy({ body: "고친 말", edited: true }) }),
      ],
    });
    expect(c.copies.map(({ body, edited, changed, reports }) => [body, edited, changed, reports.map(({ by, note }) => by ?? note)])).toEqual([
      ["그만 물어보세요", false, true, ["한지후", "또 그래요"]],
      ["고친 말", true, false, ["한지후"]],
    ]);
  });

  it("카드의 말이나 첨부가 다르면 다른 글이다", () => {
    const file = (id: string) => ({ id, name: "a.png", mime: "image/png", sizeBytes: 1 });
    expect(made({ reports: [report(1, { copy: copy({ cardWords: ["하나"] }) }), report(2, { copy: copy({ cardWords: ["둘"] }) })] }).copies).toHaveLength(2);
    expect(made({ reports: [report(1, { copy: copy({ files: [file("f1")] }) }), report(2, { copy: copy({ files: [file("f2")] }) })] }).copies).toHaveLength(2);
  });

  it("사람은 그때의 이름과 사진으로, 이모티콘은 하나로 모은다", () => {
    const person = (n: number, pictureId?: string, name = "문태경") => report(n, { copy: { name, cardWords: [], edited: false, files: [], ...(pictureId ? { pictureId } : {}) } });
    const member = (...reports: object[]) => made({ target: { kind: "member", id: TAE }, place: undefined, takeDown: undefined, reports }).copies.length;
    expect(member(person(1, "photo-1"), person(2, "photo-1"))).toBe(1);
    expect(member(person(1, "photo-1"), person(2, "photo-2"))).toBe(2);
    expect(member(person(1), person(2, undefined, "바꾼 이름"))).toBe(2);
    // 에이전트의 사진은 신고마다 새로 담겨 그 신고의 번호로 온다. 번호가 달라도 다른 사진이라는 뜻이 아니다.
    expect(member(person(1, report(1).id), person(2, report(2).id))).toBe(1);
    const expression = made({ target: { kind: "expression", id: "e" }, reports: [person(1, "picture", "졸린 고양이"), person(2, undefined, "졸린 고양이")] });
    expect(expression.copies.map(({ pictureId, reports }) => [pictureId, reports.length])).toEqual([["picture", 2]]);
  });

  it("끝낸 사람과 메모를 가른다. 「그대로 두기」 뒤에 지웠으면 지운 쪽이 끝낸 사람이다", () => {
    const c = made({ outcome: "message_deleted", history: [step("note", OTHER, { note: "내일 만나서 얘기해 볼게요" }), step("keep", ME), step("delete_message", OTHER), step("note", null, { note: "다 봤어요" })] });
    expect(c.ended).toEqual({ by: { memberId: OTHER, name: "강도윤" }, atMs: AT + 1000 });
    expect(c.notes).toEqual([{ by: "강도윤", text: "내일 만나서 얘기해 볼게요" }, { text: "다 봤어요" }]);
    expect(made({ history: [step("note", OTHER, { note: "아직" })] }).ended).toBeUndefined();
  });

  it("알아볼 수 없는 답은 빈 카드가 아니라 오류다", () => {
    for (const broken of [{ id: undefined }, { target: { kind: "room", id: "x" } }, { openedAtMs: undefined }, { whose: { name: "문태경" } }, { reports: [] }]) {
      expect(() => made(broken), JSON.stringify(broken)).toThrow(WireShapeError);
    }
  });
});

describe("지우기 자리와 내보내기 (D7)", () => {
  const expression = (over: object = {}) => made({ target: { kind: "expression", id: "e" }, place: undefined, removal: undefined, reports: [report(1, { reason: "other" })], ...over });
  it.each<[string, DeskCase, ReturnType<typeof takeDownSlot>]>([
    ["지울 수 있는 글", made(), "delete"],
    ["쓴 사람이 먼저 지운 글도 남은 말을 비우러 지운다", made({ gone: true }), "delete"],
    ["내가 신고했고 볼 사람이 또 있다", made({ takeDown: "another" }), "another"],
    ["내가 신고했고 나 혼자다", made({ takeDown: "nobody" }), "operator"],
    ["모르는 답이면 지우기를 내지 않는다", made({ takeDown: undefined }), "operator"],
    ["사람의 신고에는 지울 글이 없다", made({ target: { kind: "member", id: TAE }, takeDown: undefined }), "operator"],
    ["이모티콘은 내가 신고했어도 지운다", expression({ takeDown: "nobody" }), "delete"],
    ["지워진 이모티콘", expression({ gone: true }), null],
  ])("%s", (_name, c, slot) => expect(takeDownSlot(c)).toBe(slot));

  it("되살리기는 사유가 모두 「기타」이고 내가 신고한 것이 아닐 때만 선다", () => {
    expect(canRestore(expression())).toBe(true);
    expect(canRestore(expression({ reports: [report(1, { reason: "other" }), report(2, { reason: "copyright" })] }))).toBe(false);
    expect(canRestore(expression({ takeDown: "another" }))).toBe(false);
    expect(canRestore(expression({ gone: true }))).toBe(false);
    expect(canRestore(made({ reports: [report(1, { reason: "other" })] }))).toBe(false);
  });

  it("「이 글도 지우기」는 내가 지울 수 있는 글이 남아 있을 때만 선다", () => {
    expect(canDeleteToo(made())).toBe(true);
    for (const over of [{ takeDown: "another" }, { takeDown: "nobody" }, { gone: true }, { target: { kind: "member", id: TAE } }]) expect(canDeleteToo(made(over)), JSON.stringify(over)).toBe(false);
  });
});

describe("말은 D11의 글자 그대로다", () => {
  it.each<[string, object, string]>([
    ["채널의 글", { place: { kind: "public", channelId: "c", name: "낭독회" } }, "쓴 사람도 지워진 것을 알게 돼요. 되돌릴 수 없어요"],
    ["1:1의 글", {}, "1:1이라 상대가 알렸다고 짐작할 수 있어요. 되돌릴 수 없어요"],
    ["그룹의 글", { place: { kind: "group" } }, "쓴 사람도 지워진 것을 알게 돼요. 되돌릴 수 없어요"],
    ["에이전트의 글", { whose: { memberId: TAE, name: "배송 길잡이", kind: "agent" }, place: { kind: "public", name: "낭독회" } }, "되돌릴 수 없어요"],
    ["에이전트와의 1:1", { whose: { memberId: TAE, name: "배송 길잡이", kind: "agent" } }, "되돌릴 수 없어요"],
    ["이미 지워진 글", { gone: true }, "되돌릴 수 없어요"],
  ])("지우기를 묻는 말: %s", (_name, over, line) => expect(say(askDelete(made(over)))).toBe(line));

  it.each<[string, string, string]>([
    ["kept", "그대로 뒀어요", "숨긴 채 뒀어요"],
    ["message_deleted", "글을 지웠어요", "글을 지웠어요"],
    ["member_removed", "문태경 님을 내보냈어요", "문태경 님을 내보냈어요"],
    ["message_deleted_member_removed", "문태경 님을 내보내고 글도 지웠어요", "문태경 님을 내보내고 글도 지웠어요"],
    ["expression_restored", "이모티콘을 되살렸어요", "이모티콘을 되살렸어요"],
    ["expression_deleted", "이모티콘을 지웠어요", "이모티콘을 지웠어요"],
    ["account_removed", "끝났어요", "끝났어요"],
  ])("끝난 뒤의 말: %s", (outcome, message, expression) => {
    expect(say(doneWords(made(), outcome))).toBe(message);
    expect(say(doneWords(made({ target: { kind: "expression", id: "e" } }), outcome))).toBe(expression);
  });

  it("누가 신고했는지", () => {
    const by = (over: object) => {
      const c = made(over);
      return say(reportedBy(c, c.copies[0]!.reports[0]!));
    };
    expect(by({})).toBe("한지후 님이 신고");
    expect(by({ nameHidden: true, reports: [report(1, { by: undefined })] })).toBe("이름을 가린 신고 · 누가 시킨 글인지 몰라서예요");
    // 사람을 신고한 것에는 시킨 글이라는 것이 없다.
    expect(by({ target: { kind: "member", id: TAE }, nameHidden: true, reports: [report(1, { by: undefined })] })).toBe("이름을 가린 신고");
    expect(by({ reports: [report(1, { by: undefined })] })).toBe("떠난 멤버가 신고");
  });

  it("어디인지. 방의 이름은 서버가 준 때에만 말한다", () => {
    const where = (over: object) => caseWhere(ko, made(over));
    expect(where({})).toBe("1:1 대화");
    expect(where({ place: { kind: "group" } })).toBe("그룹 대화");
    expect(where({ place: { kind: "public", channelId: "c", name: "낭독회" } })).toBe("#낭독회");
    expect(where({ place: { kind: "private", channelId: "c", name: "운영" } })).toBe("#운영");
    expect(where({ place: { kind: "private" } })).toBe("비공개 채널");
    expect(where({ target: { kind: "member", id: TAE }, place: undefined })).toBe("사람");
    expect(where({ target: { kind: "member", id: TAE }, place: undefined, whose: { memberId: TAE, name: "교정 봇", kind: "agent" } })).toBe("에이전트");
    expect(where({ target: { kind: "expression", id: "e" }, place: undefined })).toBe("이모티콘");
  });

  it("언제인지. 다 찬 것만 세고, 하루가 지나면 달력의 날로 말한다", () => {
    const MIN = 60_000, HOUR = 60 * MIN;
    // 2026-07-28 20:33 (서울)
    const ago = (passed: number) => agoWords(locale, AT - passed, AT);
    expect([0, MIN - 1, MIN, 59 * MIN + 40_000, HOUR, 24 * HOUR - 1, 24 * HOUR, 72 * HOUR].map(ago)).toEqual(["방금", "방금", "1분 전", "59분 전", "1시간 전", "23시간 전", "어제", "3일 전"]);
    expect([24 * HOUR - 1, 24 * HOUR].map((passed) => isLate({ openedAtMs: AT - passed }, AT))).toEqual([false, true]);
  });

  it("「신고한 뒤 고친 글」은 바뀌었을 때만, 「이미 지워진 글」은 지워졌을 때만 붙는다. 이 신고로 지우고 끝냈으면 붙지 않는다", () => {
    const mark = (over: object, changed = false) => {
      const c = made({ reports: [report(1, { changed })], ...over });
      const at = caseMark(c, c.copies[0]!);
      return at && say(at);
    };
    expect([mark({}), mark({}, true), mark({ gone: true }), mark({ gone: true }, true), mark({ gone: true, outcome: "kept" }, true)]).toEqual([null, "신고한 뒤 고친 글", "이미 지워진 글", "이미 지워진 글", "이미 지워진 글"]);
    expect([mark({ gone: true, outcome: "message_deleted" }, true), mark({ gone: true, outcome: "message_deleted_member_removed" })]).toEqual([null, null]);
    expect(mark({ target: { kind: "member", id: TAE }, gone: true })).toBe("이미 나간 사람");
    expect(mark({ target: { kind: "expression", id: "e" }, gone: true })).toBe("이미 지워진 이모티콘");
  });

  it("단추 · 칸 · 표시의 말", () => {
    expect(["empty", "late", "changed", "keep", "delete", "note", "noteField", "removeOwner", "alsoDelete", "askRemove"].map((key) => ko(`moderation.desk.${key}` as never))).toEqual([
      "확인할 신고가 없어요", "하루 지남", "신고한 뒤 고친 글", "그대로 두기", "글 지우기", "메모 남기기", "메모 (관리자만 봐요)", "소유자는 내보낼 수 없어요", "이 글도 지우기",
      "모든 채널에서 빠지고 바로 로그아웃돼요. 같은 이메일로는 다시 못 들어와요",
    ]);
    expect(ko("moderation.desk.remove", { name: "문태경" })).toBe("문태경 님 내보내기");
    expect(ko("moderation.desk.racedBy", { name: "강도윤" })).toBe("강도윤 님이 먼저 끝냈어요");
    expect(["harassment", "copyright", "face", "새 사유"].map((reason) => ko(caseReasonKey(reason)))).toEqual(["괴롭힘", "저작권", "사람 얼굴", "기타"]);
  });
});

describe("거절을 읽는다", () => {
  const refused = (status: number, code?: string) => pressRefusal(new ApiError(status, "x", code));
  it("409 `case_closed`만 「누가 먼저 끝냈다」이고, 모르는 실패는 「확인하지 못했다」이다", () => {
    expect(refused(409, "case_closed")).toBe("closed");
    expect(refused(404)).toBe("missing");
    expect(refused(422, "case_other_reasons")).toBe("reasons");
    expect([refused(403, "case_reported_by_you"), refused(422, "case_wrong_target"), refused(409, "last_owner"), refused(403)]).toEqual(["cannot", "cannot", "cannot", "cannot"]);
    expect([refused(503), refused(500), refused(429), pressRefusal(new TypeError("Failed to fetch")), pressRefusal(new WireShapeError())]).toEqual(Array(5).fill("retry"));
    expect(ko(PRESS_REFUSAL_KEYS.retry)).toBe("끝났는지 확인하지 못했어요. 다시 눌러 주세요");
  });

  const ended = (outcome: string, by: string | null, removal = "allowed") => made({ outcome, removal, history: [step("keep", by)] });
  const remove = (deleteMessage: boolean): CasePress => ({ action: "remove_member", deleteMessage });
  it.each<[string, DeskCase, CasePress, boolean]>([
    ["같은 것을 내가 했다", ended("message_deleted", ME), { action: "delete_message" }, true],
    ["번호의 대소문자는 가리지 않는다", ended("kept", ME.toLowerCase()), { action: "keep" }, true],
    ["같은 것을 남이 했다", ended("message_deleted", OTHER), { action: "delete_message" }, false],
    ["내가 다른 기기에서 다른 것을 했다", ended("kept", ME), { action: "delete_message" }, false],
    ["끝낸 사람을 모른다", ended("message_deleted", null), { action: "delete_message" }, false],
    ["내보내고 글도 지웠다", ended("message_deleted_member_removed", ME), remove(true), true],
    ["글은 두고 내보냈다", ended("member_removed", ME), remove(false), true],
    ["글까지 지우려 했는데 내보내기만 되어 있다", ended("member_removed", ME), remove(true), false],
    // 이미 나간 사람이면 서버는 한 것만 적는다: 글을 지웠으면 「글 지움」, 아니면 「그대로 둠」.
    ["이미 나간 사람 · 글을 지웠다", ended("message_deleted", ME, "left"), remove(true), true],
    ["이미 나간 사람 · 한 것이 없다", ended("kept", ME, "left"), remove(false), true],
    ["아직 있는 사람인데 글만 지워져 있다", ended("message_deleted", ME), remove(true), false],
    ["되살렸다", ended("expression_restored", ME), { action: "restore_expression" }, true],
    ["이모티콘을 지웠다", ended("expression_deleted", ME), { action: "delete_expression" }, true],
  ])("다시 읽어 내 것인지 가른다: %s", (_name, now, press, mine) => expect(endedByMyPress(now, press, ME)).toBe(mine));
});

describe("서버와 주고받는다", () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  function answer(status: number, body: unknown) {
    const session: SessionPort = { getAccessToken: () => "s", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {} };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url).replace(`https://oort.test/v1/workspaces/${WS}/moderation/`, ""), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }));
  }
  afterEach(() => {
    calls.length = 0;
    vi.unstubAllGlobals();
    resetCoreHost();
  });

  it("목록은 번호와 때만 읽고, 옛 서버(404)는 빈 목록이 아니라 처리함이 없는 것이다", async () => {
    answer(200, { openCount: 51, cases: [{ id: CASE, kind: "message", openedAtMs: AT, outcome: null }], nextCursor: "a b" });
    await expect(fetchCases(WS, "open")).resolves.toEqual({ openCount: 51, cases: [{ id: CASE, openedAtMs: AT }], next: "a b" });
    await fetchCases(WS, "ended", "a b");
    expect(calls.map(({ url }) => url)).toEqual(["cases?list=open", "cases?list=ended&cursor=a%20b"]);
    answer(404, {});
    await expect(fetchCases(WS, "open")).resolves.toBeNull();
    // 못 읽은 것을 「신고가 없다」로 읽지 않는다.
    for (const status of [403, 500]) {
      answer(status, {});
      await expect(fetchCases(WS, "open")).rejects.toMatchObject({ status });
    }
    answer(200, { cases: [] });
    await expect(fetchCases(WS, "open")).rejects.toBeInstanceOf(WireShapeError);
  });

  it("끝내는 일에는 앱이 본 상태를 함께 보내고, 메모에는 보내지 않는다. 답은 서버가 한 것이다", async () => {
    answer(200, { outcome: "message_deleted" });
    await expect(pressCase(WS, CASE, { action: "remove_member", deleteMessage: true }, "open")).resolves.toBe("message_deleted");
    await pressCase(WS, CASE, { action: "delete_message" }, "kept");
    answer(200, { outcome: null });
    await expect(pressCase(WS, CASE, { action: "note", note: "다시 볼게요" }, "open")).resolves.toBeNull();
    expect(calls).toEqual([
      { url: `cases/${CASE}/actions`, method: "POST", body: { action: "remove_member", deleteMessage: true, seen: "open" } },
      { url: `cases/${CASE}/actions`, method: "POST", body: { action: "delete_message", seen: "kept" } },
      { url: `cases/${CASE}/actions`, method: "POST", body: { action: "note", note: "다시 볼게요" } },
    ]);
    // 무엇을 했는지 못 알아보면 되었다고 하지 않는다.
    answer(200, {});
    await expect(pressCase(WS, CASE, { action: "keep" }, "open")).rejects.toBeInstanceOf(WireShapeError);
  });

  it("사건을 읽는 길은 하나다", async () => {
    answer(200, wire());
    expect((await fetchCase(WS, CASE)).copies[0]!.body).toBe("그만 물어보세요");
    expect(calls.map(({ url }) => url)).toEqual([`cases/${CASE}`]);
  });
});
