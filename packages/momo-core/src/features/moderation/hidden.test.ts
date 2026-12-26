import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError, type Message, type ThreadRollup } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createMessageCopy } from "../../testkit";
import { foldDeletedRuns } from "../timeline/deletedFold";
import { buildTimelineItems, canReportMessage, hasAnyAction, type TimelineStreamItem } from "../timeline/model";
import { hiddenVerdict, type HiddenVerdict } from "./hidden";
import { withoutHiddenFaces } from "./hiddenFaces";
import { hiddenOpenLabel, mistGlyphs } from "./hiddenLook";
import { foldHiddenRuns } from "./hiddenRuns";
import { fetchMyReports, isModerationChanged, reportedMessageIds } from "./mine";
import { myReports } from "./myReports";

// 가린 글의 재료와 판정 (ADR-0241 D5). 화면이 무엇을 그리는지는 두 앱의 시험이 본다.

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const LOUD = "00000000-0000-7000-8000-000000000102";
const PEER = "00000000-0000-7000-8000-000000000103";
const T0 = 1_785_238_380_000;
/** 서버처럼 쓴 때가 앞에 적힌 번호(UUIDv7). */
const idAt = (ms: number, n: number) => {
  const hex = ms.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(n).padStart(12, "0")}`;
};
const at = (seq: number) => T0 + seq * 60_000;
const m = (seq: number, over: Partial<Message> = {}): Message => ({
  id: idAt(at(seq), seq), channelId: WS, seq, hlcTs: at(seq), hlcCount: 0, authorMemberId: LOUD, type: "text", body: `글 ${seq}`, state: "sent", createdAtMs: at(seq), ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("이 글을 가릴까", () => {
  const book = { reported: new Set([m(1).id]) };

  it("신고한 글만 가린다. 번호의 대소문자는 상관없다", () => {
    expect(hiddenVerdict(book, { messageId: m(1).id })).toBe("reported");
    expect(hiddenVerdict(book, { messageId: m(1).id.toUpperCase() })).toBe("reported");
    expect(hiddenVerdict(book, { messageId: m(2).id })).toBeNull();
  });

  it("목록을 한 번도 못 읽었으면 「모름」이고, 글의 번호가 없는 자리는 가릴 것이 없다", () => {
    expect(hiddenVerdict(null, { messageId: m(1).id })).toBe("unknown");
    expect(hiddenVerdict(null, { messageId: undefined })).toBeNull();
    expect(hiddenVerdict(book, { messageId: null })).toBeNull();
  });
});

describe("내가 한 신고를 읽는다", () => {
  const answer = (status: number, body: unknown) => {
    const session: SessionPort = { getAccessToken: () => "s", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {} };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const row = (kind: string, id: string) => ({ target: { kind, id }, reportedAtMs: T0, state: "received" });

  it("글의 신고만 번호로 옮긴다. 사람과 이모티콘의 신고는 화면에서 아무것도 가리지 않는다", async () => {
    const fetchMock = answer(200, { reports: [row("message", m(1).id.toUpperCase()), row("member", LOUD), row("expression", PEER)] });
    expect(reportedMessageIds(await fetchMyReports(WS))).toEqual([m(1).id]);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://oort.test/v1/workspaces/${WS}/moderation/reports/mine`);
  });

  it("404만 「신고가 없는 옛 서버」다. 다른 실패는 던져서 빈 목록과 헷갈리지 않는다", async () => {
    answer(404, { error: { code: "not_found", message: "x" } });
    expect(await fetchMyReports(WS)).toBeNull();
    answer(500, { error: { code: "internal", message: "x" } });
    await expect(fetchMyReports(WS)).rejects.toBeInstanceOf(ApiError);
  });

  it("알 수 없는 답은 빈 목록으로 읽지 않는다: 건너뛰면 신고한 글이 비친다", () => {
    expect(() => reportedMessageIds({})).toThrow(WireShapeError);
    expect(() => reportedMessageIds({ reports: [{ target: { id: m(1).id } }] })).toThrow(WireShapeError);
    expect(() => reportedMessageIds({ reports: [{ target: { kind: "message" } }] })).toThrow(WireShapeError);
  });

  it("화면이 고를 수 없는 답은 읽기에서 실패한다: 고르다 던지면 그리기가 끝나지 않는다", async () => {
    const good = row("message", m(1).id);
    const bad = [{}, { reports: null }, ...(["target", "reportedAtMs", "state"] as const).map((key) => ({ reports: [good, { ...good, [key]: undefined }] })), { reports: [{ ...good, target: { kind: "member" } }] }];
    for (const body of bad) {
      answer(200, body);
      await expect(fetchMyReports(WS), JSON.stringify(body)).rejects.toBeInstanceOf(WireShapeError);
    }
    const whole = { reports: [good, row("member", LOUD)] };
    answer(200, whole);
    expect(myReports(await fetchMyReports(WS))).toHaveLength(2);
  });

  it("다시 읽으라는 신호는 하나뿐이다", () => {
    expect(isModerationChanged({ type: "moderation.changed" })).toBe(true);
    expect(isModerationChanged({ type: "read_state.changed" })).toBe(false);
    expect(isModerationChanged(null)).toBe(false);
  });
});

describe("이어진 가린 글은 겹쳐서 하나", () => {
  const items = (messages: Message[], lastReadSeq = 0, unreadCount = 0) => buildTimelineItems(messages, { lastReadSeq, unreadCount });
  const fold = (list: TimelineStreamItem[], hidden: number[], open: number[] = []) => {
    const ids = (seqs: number[]) => new Set(seqs.map((seq) => m(seq).id));
    const [reported, opened] = [ids(hidden), ids(open)];
    return foldHiddenRuns(list, (item) => (item.kind === "message" ? item.message : null), (id): HiddenVerdict => (reported.has(id) ? "reported" : null), (id) => opened.has(id));
  };
  const shape = (rows: ReturnType<typeof fold>) =>
    rows.filter((row) => row.kind !== "day").map((row) => (row.kind === "message" ? (row.hidden ? `${row.hidden.open ? "펼침" : "가림"}${row.hidden.seqs.join("+")}${row.hidden.open && row.hidden.last ? "끝" : ""}` : String(row.message.seq)) : row.kind));

  it("바로 이어진 것은 쓴 사람이 달라도 하나다. 마지막 글의 자리에 서고, 겹친 글의 번호를 든다", () => {
    const rows = fold(items([m(1), m(2, { authorMemberId: PEER }), m(3), m(4, { authorMemberId: ME })]), [1, 2, 3]);
    expect(shape(rows)).toEqual(["가림1+2+3", "4"]);
    const run = rows.find((row) => row.hidden !== undefined)!;
    expect(run).toMatchObject({ key: items([m(3)]).at(-1)!.key, message: { seq: 3 }, startsGroup: true, deletedFoldedIds: [m(1).id, m(2).id] });
  });

  it("가리지 않은 글 · 여기까지 읽음 줄 · 날짜 줄에서 끊는다", () => {
    expect(shape(fold(items([m(1), m(2, { authorMemberId: PEER }), m(3)]), [1, 3]))).toEqual(["가림1", "2", "가림3"]);
    expect(shape(fold(items([m(1), m(2)], 1, 1), [1, 2]))).toEqual(["가림1", "unread", "가림2"]);
    const day = 24 * 60 * 60_000;
    expect(fold(items([m(1), m(2, { createdAtMs: at(2) + day })]), [1, 2]).map((row) => row.hidden?.ids.length ?? row.kind)).toEqual(["day", 1, "day", 1]);
  });

  it("펼친 묶음은 글마다 제 줄이 서고 「다시 가리기」는 끝 줄에만 선다. 가린 것과는 이어지지 않는다", () => {
    expect(shape(fold(items([m(1), m(2), m(3)]), [1, 2, 3], [1, 2, 3]))).toEqual(["펼침1+2+3", "펼침1+2+3", "펼침1+2+3끝"]);
    expect(shape(fold(items([m(1), m(2), m(3)]), [1, 2, 3], [1]))).toEqual(["펼침1끝", "가림2+3"]);
  });

  it("묶음 다음 글은 같은 사람의 것이어도 이름과 얼굴을 다시 세운다", () => {
    // 한 분 안에 이어 쓴 셋: 가리지 않으면 이름은 첫 글에만 선다.
    const list = items([1, 2, 3].map((seq) => m(seq, { createdAtMs: T0 + seq * 1_000 })));
    const starts = (hidden: number[]) => fold(list, hidden).flatMap((row) => (row.kind === "message" ? [row.startsGroup] : []));
    expect(starts([])).toEqual([true, false, false]);
    expect(starts([2])).toEqual([true, true, true]);
  });

  it("지운 글도 신고했으면 지운 글 접기에 들어가지 않는다: 남의 이름 아래에 서지 않는다", () => {
    const gone = { state: "deleted" as const, body: undefined };
    const rows = foldDeletedRuns(fold(items([m(1, gone), m(2, gone), m(3, gone)]), [2]), () => ({ hasRollup: false, hasReactions: false }));
    expect(shape(rows)).toEqual(["1", "가림2", "3"]);
  });
});

describe("가린 글의 말과 무늬", () => {
  it("화면 읽기의 이름: 하나면 수를 안 붙인다", () => {
    const say = (count: number) => { const { key, values } = hiddenOpenLabel(count); return ko(key, values); };
    expect(say(1)).toBe("신고한 글 보기");
    expect(say(3)).toBe("신고한 글 3개 보기");
  });

  it("무늬는 글의 번호로만 정해진다: 같은 글은 늘 같고, 진짜 글을 받을 길이 없다", () => {
    expect(mistGlyphs(m(1).id)).toBe(mistGlyphs(m(1).id.toUpperCase()));
    expect(new Set([1, 2, 3, 4, 5].map((seq) => mistGlyphs(m(seq).id))).size).toBe(5);
    expect(mistGlyphs(m(1).id)).toMatch(/^[가-힣 ]{7,15}$/);
    expect(mistGlyphs).toHaveLength(1);
  });
});

describe("스레드의 얼굴", () => {
  const root = m(10, { authorMemberId: ME });
  const rollup: ThreadRollup = { replyCount: 3, lastReplySeq: 13, lastReplyAtMs: at(13), participantIds: [LOUD, PEER], participantCount: 2 };
  const verdictOf = (id: string): HiddenVerdict => (id === m(12).id ? "reported" : null);
  const replies = [m(11, { authorMemberId: PEER }), m(12), m(13, { authorMemberId: PEER })];
  const faces = (...rest: [replies: Message[], unfound?: string[]]) => withoutHiddenFaces(root, rollup, rest[0], verdictOf, rest[1]).participantIds;

  it("가린 답글만 쓴 사람은 빠지고, 다른 답글도 쓴 사람은 남는다. 답글 수는 그대로다", () => {
    expect(faces(replies)).toEqual([PEER]);
    expect(faces([...replies, m(14)])).toEqual([LOUD, PEER]);
    expect(withoutHiddenFaces(root, rollup, replies, verdictOf).replyCount).toBe(3);
  });

  it("답글을 아직 안 받았고 신고한 글이 이 스레드의 것일 수 있으면 얼굴을 세우지 않는다", () => {
    expect(faces([], [m(12).id])).toEqual([]);
    expect(faces([m(11, { authorMemberId: PEER })], [m(12).id])).toEqual([PEER]);
    // 번호에서 쓴 때를 읽을 수 없으면 이 스레드의 것일 수 있다고 본다.
    expect(faces([], ["0b8f7a52-3f0e-4c1a-9a57-3a1f2f6f9c11"])).toEqual([]);
  });

  it("신고한 글이 그 스레드가 시작하기 전이나 마지막 답글 뒤의 것이면 얼굴은 그대로다", () => {
    expect(faces([], [m(1).id])).toEqual([LOUD, PEER]);
    expect(faces([], [m(30).id])).toEqual([LOUD, PEER]);
  });
});

describe("신고할 수 있는 글", () => {
  it("남의 살아 있는 글이면 종류를 가리지 않는다. 내 글 · 지운 글 · 못 보낸 글은 아니다", () => {
    expect(canReportMessage(m(1), ME)).toBe(true);
    expect(canReportMessage(m(1, { type: "system" }), ME)).toBe(true);
    expect(canReportMessage(m(1, { type: "tool_call" }), ME)).toBe(true);
    expect(canReportMessage(m(1, { authorMemberId: ME.toUpperCase() }), ME)).toBe(false);
    expect(canReportMessage(m(1, { state: "deleted" }), ME)).toBe(false);
    expect(canReportMessage(m(1, { state: "failed" }), ME)).toBe(false);
  });

  it("신고만 되는 글에도 메뉴가 선다", () => {
    const none = { reply: false, quote: false, react: false, pin: false, edit: false, delete: false };
    expect(hasAnyAction(none)).toBe(false);
    expect(hasAnyAction({ ...none, report: true })).toBe(true);
  });
});
