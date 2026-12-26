import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { WireShapeError } from "../../lib/wire";
import { createMessageCopy } from "../../testkit";
import { myReports, myReportStateKey } from "./myReports";

// 설정의 「내가 한 신고」 (ADR-0241 D5).

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const row = (over: object = {}) => ({ target: { kind: "message", id: "m" }, reportedAtMs: 1, state: "received", ...over });

describe("내가 한 신고", () => {
  it("상태 넷의 말은 D5 그대로이고, 모르는 상태도 받은 것은 맞다", () => {
    expect(["received", "handled", "no_viewer", "expired", "새 상태"].map((state) => ko(myReportStateKey(state)))).toEqual(["받았어요", "처리했어요", "볼 사람이 없어요", "기간이 지났어요", "받았어요"]);
  });

  it("무엇을 · 언제 · 상태와, 서버가 준 때에만 문의처를 읽는다", () => {
    const rows = myReports({ reports: [row(), row({ target: { kind: "member", id: "p" }, state: "no_viewer", operatorContactUrl: "mailto:ops@example.test" }), row({ operatorContactUrl: "javascript:alert(1)" })] });
    expect(rows).toEqual([
      { kind: "message", targetId: "m", reportedAtMs: 1, state: "received" },
      { kind: "member", targetId: "p", reportedAtMs: 1, state: "no_viewer", operatorContactUrl: "mailto:ops@example.test" },
      { kind: "message", targetId: "m", reportedAtMs: 1, state: "received" },
    ]);
  });

  it("알아볼 수 없는 답은 「신고한 것이 없어요」가 아니라 오류다", () => {
    for (const broken of [{}, { reports: [row({ state: undefined })] }, { reports: [row({ reportedAtMs: undefined })] }, { reports: [row({ target: {} })] }]) expect(() => myReports(broken)).toThrow(WireShapeError);
  });
});
