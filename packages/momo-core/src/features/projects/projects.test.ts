import { describe, expect, it } from "vitest";
import { workItemListFromWire } from "../workItems/model";
import { projectOfWorkFrame } from "./api";
import { nextMilestone } from "./model";
import { activeWork, countWork, groupWork } from "./work";

// 서버의 목록 응답 그대로의 줄(#8191 `project_work_items_pg.rs` · `WorkItemListRowDto`): 우선순위 「없음」과 제안이 아님은 칸이 없고,
// 연결이 만든 업무의 `createdAtMs`는 그 주인이 아니면 오지 않는다.
const ME = "0190aaaa-0000-7000-8000-000000000001";
const PEER = "0190aaaa-0000-7000-8000-000000000002";
const row = (number: number, extra: Record<string, unknown> = {}) => ({
  createdVia: null, closedVia: null, id: `0190bbbb-0000-7000-8000-${String(number).padStart(12, "0")}`, number, title: `업무 ${number}`,
  projectId: "0190cccc-0000-7000-8000-000000000001", state: "open", assigneeMemberId: ME, requestedByMemberId: ME, onBehalfOfMemberId: ME,
  createdByMemberId: ME, createdAtMs: 1_790_000_000_000, openStatus: "planned", activity: "none", ...extra,
});
const read = (...rows: unknown[]) => workItemListFromWire({ workItems: rows, counts: { open: 1, done: 0 } }).items;

describe("프로젝트 업무 (#8202)", () => {
  it("시각이 없는 업무를 버리지 않고, 받지 않은 제안은 어느 수에도 어느 묶음에도 넣지 않는다", () => {
    const { createdAtMs: _gone, ...timeless } = row(1, { createdVia: "dev", activity: "working" });
    const items = read(timeless, row(2, { proposal: true, activity: "working" }));
    expect(items.map((i) => [i.number, i.createdAtMs, i.proposal])).toEqual([[1, null, undefined], [2, 1_790_000_000_000, true]]);
    expect(countWork(items, ME)).toEqual({ needsReply: 0, doing: 1 });
    expect(activeWork(items, ME).map((i) => i.number)).toEqual([1]);
  });

  it("승인 요청은 내가 담당일 때만 응답 필요이고 남의 것은 기다림이다(ID의 글자 크기는 가리지 않는다)", () => {
    const items = read(row(1, { activity: "approval" }), row(2, { activity: "approval", assigneeMemberId: PEER }));
    expect(countWork(items, ME.toUpperCase())).toEqual({ needsReply: 1, doing: 0 });
    expect(groupWork(items, "state", ME).map((g) => g.key)).toEqual(["needsReply", "waiting"]);
  });

  it("내 개인 채널의 프레임은 시각이 없어도 읽는다", () => {
    const frame = { type: "work_item.changed", v: 1, payload: { project_id: "p", work_item_id: "i", work_item_number: 3 } };
    expect(projectOfWorkFrame(frame)).toBe("p");
    expect(projectOfWorkFrame({ ...frame, type: "inbox_item.created" })).toBeNull();
  });

  it("다음 날짜는 보는 사람의 달력으로 오늘부터 가장 이른 것이다", () => {
    const at = (id: string, dueDate: string | null) => ({ id, name: id, dueDate });
    const evening = new Date(2026, 11, 22, 23, 30);
    expect(nextMilestone([at("a", "2027-01-09"), at("b", "2026-12-21"), at("c", "2026-12-22"), at("d", null)], evening)).toMatchObject({ milestone: { id: "c" }, days: 0 });
  });
});
