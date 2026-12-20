import { describe, expect, it } from "vitest";
import type { Message } from "@momo/core/lib/api";
import { isRowlessSystemMessage, isSystemLineMessage } from "./systemLineRows";

// #2766 — 허들 기록 글: 이 화면이 아는 payload는 카드 · 한 줄로(말풍선 행이 아니다), 모르는 payload는 서버가 쓴 평문의 시스템 줄로 떨어진다.

const base = { type: "system", state: "sent", body: "허들이 시작됐어요" } as const;
const known = { kind: "huddle", v: 1, huddle_id: "h1", state: "live", started_at: "2026-12-06T00:00:00.000Z", participant_ids: ["m1"] };
const msg = (props: Record<string, unknown> | undefined, over: Partial<Message> = {}) =>
  ({ ...base, props, ...over }) as Pick<Message, "type" | "props" | "body" | "state">;

describe("허들 기록 글의 줄 판정", () => {
  it("아는 payload는 줄 없는 행(카드 · 한 줄)이고, 시스템 줄 판정도 참이라 작성자 묶음을 끊는다", () => {
    expect(isRowlessSystemMessage(msg(known))).toBe(true);
    expect(isSystemLineMessage(msg(known))).toBe(true);
  });

  it("모르는 v도 시스템 줄로 남는다(말풍선으로 새지 않는다). 카드가 아니라 서버 평문이다", () => {
    const unknown = msg({ ...known, v: 99 });
    expect(isSystemLineMessage(unknown)).toBe(true);
    expect(isRowlessSystemMessage(unknown)).toBe(true);
  });

  it("본문이 비면 줄로 그릴 말이 없다 — 조용히 사라지지 않고 일반 행으로 남는다(어긋난 모양)", () => {
    expect(isSystemLineMessage(msg({ ...known, v: 99 }, { body: " " }))).toBe(false);
  });

  it("허들이 아닌 system 글과 일반 글은 건드리지 않는다", () => {
    expect(isSystemLineMessage(msg({ kind: "something_else" }))).toBe(false);
    expect(isSystemLineMessage(msg(known, { type: "text" }))).toBe(false);
    expect(isRowlessSystemMessage(msg(undefined))).toBe(false);
  });
});
