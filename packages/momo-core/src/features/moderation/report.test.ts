import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createMessageCopy } from "../../testkit";
import {
  checkReport,
  REPORT_NOTE_MAX,
  REPORT_REASON_KEYS,
  REPORT_REASONS,
  REPORT_REFUSAL_KEYS,
  reportNotice,
  reportRefusal,
  reportScene,
  sendReport,
  type ReportScene,
} from "./report";

// 신고하기의 말과 보내는 것 (ADR-0241 D1 · D11 · 6절). 말은 결정 문서의 글자 그대로다: 고치면 문서부터 고친다.

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const WS = "00000000-0000-7000-8000-000000000001";
const TARGET = { kind: "message" as const, id: "0199eeee-0000-7000-8000-000000000007" };

const calls: { url: string; body: unknown }[] = [];
function answer(status: number, body: unknown) {
  const session: SessionPort = { getAccessToken: () => "s", getRefreshToken: () => null, getPersistedSession: () => null, applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {} };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
}
afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("보내기 전의 한 줄은 D11의 글자 그대로다", () => {
  const say = (scene: Partial<ReportScene>, nameHidden = false) => {
    const { key, values } = reportNotice({ target: "message", name: "서준", agent: false, admin: false, place: "open", ...scene }, nameHidden);
    return ko(key, values as never);
  };

  it.each<[string, Partial<ReportScene>, string]>([
    ["채널", {}, "관리자에게 이 글과 내 이름만 보여요. 서준 님에게는 알리지 않아요"],
    ["1:1", { place: "direct" }, "관리자에게 이 글과 내 이름만 보여요. 평소에는 못 보는 글이에요. 서준 님에게는 알리지 않아요"],
    ["그룹 · 비공개 채널", { place: "closed" }, "관리자에게 이 글과 내 이름만 보여요. 평소에는 못 보는 글이에요. 서준 님에게는 알리지 않아요"],
    ["관리자나 소유자의 글", { admin: true }, "서준 님을 뺀 관리자에게 이 글과 내 이름만 보여요. 본인에게는 알리지 않아요"],
    ["관리자와의 1:1", { admin: true, place: "direct" }, "서준 님을 뺀 관리자에게 이 글과 내 이름만 보여요. 평소에는 못 보는 글이에요. 본인에게는 알리지 않아요"],
    ["에이전트의 글", { agent: true }, "관리자에게 이 글과 내 이름만 보여요"],
    ["에이전트와의 1:1", { agent: true, place: "direct" }, "관리자에게 이 글과 내 이름만 보여요. 평소에는 못 보는 글이에요"],
    ["관리자 역할의 에이전트", { agent: true, admin: true }, "관리자에게 이 글과 내 이름만 보여요"],
    ["사람", { target: "member" }, "관리자에게 이 사람의 이름과 사진과 내 이름만 보여요. 서준 님에게는 알리지 않아요"],
    ["관리자인 사람", { target: "member", admin: true }, "서준 님을 뺀 관리자에게 이 사람의 이름과 사진과 내 이름만 보여요. 본인에게는 알리지 않아요"],
    ["에이전트", { target: "member", agent: true }, "관리자에게 이 에이전트의 이름과 사진과 내 이름만 보여요"],
  ])("%s", (_name, scene, line) => expect(say(scene)).toBe(line));

  it.each<[string, Partial<ReportScene>, string]>([
    ["이름을 가리는 신고", {}, "관리자에게 이 글만 보이고, 내 이름은 가려요"],
    ["이름을 가려도 1:1이면 짐작된다", { place: "direct" }, "관리자에게 이 글만 보이고, 내 이름은 가려요. 그래도 짐작할 수 있어요"],
    ["그룹에서는 짐작한다고 말하지 않는다", { place: "closed" }, "관리자에게 이 글만 보이고, 내 이름은 가려요"],
    ["관리자의 글이어도 같다", { admin: true }, "관리자에게 이 글만 보이고, 내 이름은 가려요"],
    ["사람", { target: "member" }, "관리자에게 이 사람의 이름과 사진만 보이고, 내 이름은 가려요"],
  ])("%s", (_name, scene, line) => expect(say(scene, true)).toBe(line));
});

describe("나머지 말도 D11 그대로다", () => {
  it("사유 여섯과 그 차례", () => {
    expect(REPORT_REASONS.map((reason) => ko(REPORT_REASON_KEYS[reason]))).toEqual(["괴롭힘", "성적인 내용", "스팸", "폭력이나 위험", "개인정보", "기타"]);
    expect(ko("moderation.report.note")).toBe("어떤 일인지 한 줄");
    expect(ko("moderation.report.action")).toBe("신고하기");
  });

  it("묻는 중과 보낸 뒤, 볼 사람이 없을 때", () => {
    expect(ko("moderation.report.checking")).toBe("확인하고 있어요");
    expect(ko("moderation.report.sent")).toBe("신고했어요");
    expect(ko("moderation.report.nameHidden")).toBe("내 이름은 가렸어요");
    expect(ko("moderation.report.notSent")).toBe("보내지 못했어요");
    expect(ko("moderation.report.nobody", { target: "message" })).toBe("이 신고를 볼 사람이 없어요. 내 화면에서는 가렸어요");
    // 사람을 신고하면 화면에서 가려지는 글이 없다.
    expect(ko("moderation.report.nobody", { target: "member" })).toBe("이 신고를 볼 사람이 없어요");
    expect(ko("moderation.report.contact")).toBe("운영자에게 문의");
  });

  it("거절마다 제 말이 있고, 한도를 넘으면 오늘은 더 못 보낸다고 말한다", () => {
    expect(ko(REPORT_REFUSAL_KEYS.limit)).toBe("오늘은 더 신고할 수 없어요. 내일 다시 신고해 주세요");
    expect(ko(REPORT_REFUSAL_KEYS.gone, { target: "message" })).toBe("지워졌거나 볼 수 없는 글이에요");
    expect(ko(REPORT_REFUSAL_KEYS.yours, { target: "message" })).toBe("내 글은 신고할 수 없어요");
    expect(ko(REPORT_REFUSAL_KEYS.retry)).toBe("신고하지 못했어요");
  });
});

describe("신고된 쪽과 자리를 읽는다", () => {
  const who = (over: object) => ({ displayName: "서준", kind: "human" as const, role: "member" as const, ...over });
  const place = (channel?: Parameters<typeof reportScene>[2]) => reportScene("message", who({}), channel).place;

  it("둘만의 1:1 · 그룹과 비공개 채널 · 공개 채널을 가른다", () => {
    expect(place({ kind: "dm", memberIds: ["a", "b"] })).toBe("direct");
    expect(place({ kind: "dm", memberIds: ["a", "b", "c"] })).toBe("closed");
    expect(place({ kind: "private", memberIds: [] })).toBe("closed");
    expect(place({ kind: "public", memberIds: [] })).toBe("open");
    expect(place(undefined)).toBe("open");
  });

  it("소유자와 관리자만 볼 사람에서 빠진다. 명부에 없는 쓴 사람에게는 알리고 말고가 없다", () => {
    expect(["owner", "admin", "member", "guest"].map((role) => reportScene("message", who({ role }) as never).admin)).toEqual([true, true, false, false]);
    expect(reportScene("message", null)).toMatchObject({ name: "", agent: true, admin: false });
    expect(reportScene("message", who({ kind: "agent" }) as never).agent).toBe(true);
  });
});

describe("묻고 보낸다", () => {
  it("먼저 이름을 가리는 신고인지 묻는다. 대상만 보낸다", async () => {
    answer(200, { nameHidden: true });
    await expect(checkReport(WS, TARGET)).resolves.toEqual({ nameHidden: true });
    expect(calls).toEqual([{ url: `https://oort.test/v1/workspaces/${WS}/moderation/reports/check`, body: { target: TARGET } }]);
    // 답을 못 알아보면 「이름이 보인다」로 읽지 않는다.
    answer(200, {});
    await expect(checkReport(WS, TARGET)).rejects.toBeInstanceOf(WireShapeError);
  });

  it("한 줄은 「기타」에서만 가고, 빈 줄은 보내지 않는다", async () => {
    answer(200, { sent: true, nameHidden: false, noteDropped: false });
    await sendReport(WS, TARGET, "spam", "적어 둔 말");
    await sendReport(WS, TARGET, "other", "  자꾸 이래요 ");
    await sendReport(WS, TARGET, "other", "   ");
    expect(calls.map(({ body }) => body)).toEqual([
      { target: TARGET, reason: "spam" },
      { target: TARGET, reason: "other", note: "자꾸 이래요" },
      { target: TARGET, reason: "other" },
    ]);
    expect(REPORT_NOTE_MAX).toBe(500);
  });

  it("문의처는 `https`와 `mailto`만 받는다", async () => {
    const contact = async (operatorContactUrl?: string) => {
      answer(200, { sent: false, nameHidden: false, noteDropped: false, operatorContactUrl });
      return (await sendReport(WS, TARGET, "spam", "")).operatorContactUrl;
    };
    expect(await contact("https://example.test/help")).toBe("https://example.test/help");
    expect(await contact("mailto:help@example.test")).toBe("mailto:help@example.test");
    expect(await contact("javascript:alert(1)")).toBeUndefined();
    expect(await contact("http://example.test")).toBeUndefined();
    expect(await contact()).toBeUndefined();
  });

  it("거절의 뜻: 다시 눌러도 같은 것과 다시 해 볼 것을 가른다", () => {
    const refusal = (status: number, code?: string) => reportRefusal(new ApiError(status, "x", code));
    expect(refusal(404)).toBe("gone");
    expect(refusal(422, "report_target_is_yours")).toBe("yours");
    expect(refusal(429, "report_limit_reached")).toBe("limit");
    // 429는 하루 한도와 잠깐의 몰림이 같은 상태다.
    expect(refusal(429)).toBe("retry");
    expect(refusal(503)).toBe("retry");
    expect(reportRefusal(new Error("끊김"))).toBe("retry");
  });
});
