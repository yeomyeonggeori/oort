import type { PlainMessageKey } from "../../i18n/keys";
import { arrayField, num, record, str, WireShapeError } from "../../lib/wire";
import { contactUrl } from "./report";

// 설정의 「내가 한 신고」 (ADR-0241 D5 · D11). 가리기와 같은 답(`fetchMyReports`)에서 읽는다. 서버가 주는 것은 무엇을 · 언제 · 지금의 상태뿐이다:
// 사유도, 무엇을 했는지도 없다. 화면도 신고한 글의 말을 찾아다 보이지 않는다.

export interface MyReport {
  kind: string;
  targetId: string;
  reportedAtMs: number;
  state: string;
  /** 볼 사람이 없었거나, 기간이 지났거나, 하루가 지나도록 안 끝났을 때만 온다. */
  operatorContactUrl?: string;
}

export function myReports(answer: unknown): MyReport[] {
  const rows = arrayField(record(answer), "reports");
  if (rows === null) throw new WireShapeError();
  return rows.map((row) => {
    const target = record(row)?.target;
    const kind = str(target, "kind");
    const targetId = str(target, "id");
    const reportedAtMs = num(row, "reportedAtMs");
    const state = str(row, "state");
    if (!kind || !targetId || reportedAtMs === undefined || !state) throw new WireShapeError();
    const operatorContactUrl = contactUrl(str(row, "operatorContactUrl"));
    return { kind, targetId, reportedAtMs, state, ...(operatorContactUrl === undefined ? {} : { operatorContactUrl }) };
  });
}

const STATE_KEYS: Record<string, PlainMessageKey | undefined> = {
  handled: "moderation.mineState.handled",
  no_viewer: "moderation.mineState.noViewer",
  expired: "moderation.mineState.expired",
};
/** 상태 넷의 말. 모르는 상태는 「받았어요」다: 서버가 받은 것만은 맞다. */
export const myReportStateKey = (state: string): PlainMessageKey => STATE_KEYS[state] ?? "moderation.mineState.received";
