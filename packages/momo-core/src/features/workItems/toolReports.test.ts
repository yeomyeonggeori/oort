import { beforeEach, describe, expect, it, vi } from "vitest";

// 내 코딩 도구가 남긴 줄 (#8080). 모양은 서버의 DTO(`WorkItemToolReportDto` · `WorkItemToolReportRowDto`)와 `work_item_report_pg.rs`에서 옮겼다.
const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (orig) => ({ ...(await orig<object>()), authedRequest: request }));
const { listWorkToolLines, removeWorkToolLine } = await import("./api");
const { workItemFromWire } = await import("./model");
const { latestToolReport, toolReportView, workToolLinesFromWire } = await import("./toolReports");

const ME = "0190aaaa-0000-7000-8000-00000000000a";
const PEER = "0190aaaa-0000-7000-8000-00000000000b";
const row = (extra: Record<string, unknown> = {}) => ({
  id: "i", number: 7, title: "t", homeChannelId: null, state: "open", assigneeMemberId: ME,
  requestedByMemberId: ME, onBehalfOfMemberId: ME, createdAtMs: 1, ...extra,
});
const wire = [
  { id: "l0", kind: "status", createdAtMs: 5 },
  { id: "l1", kind: "note", text: "첫 줄", createdAtMs: 10 },
  { id: "l2", kind: "note", text: "둘째 줄", createdAtMs: 20 },
  { id: "l3", kind: "link", linkId: "k1", createdAtMs: 30 },
  { id: "l4", kind: "note", text: "셋째 줄", createdAtMs: 40 },
];
const lines = workToolLinesFromWire({ toolReports: wire });

beforeEach(() => request.mockReset());

describe("읽기", () => {
  it("업무의 한 줄: 시각은 온 때만 있고, 글이 없거나 깨졌으면 없는 것이다", () => {
    const read = (toolReport: unknown) => workItemFromWire(row({ toolReport }))?.toolReport;
    expect(read({ text: "하는 중", reportedAtMs: 40 })).toEqual({ text: "하는 중", reportedAtMs: 40 });
    expect(read({ text: "하는 중" })).toEqual({ text: "하는 중", reportedAtMs: null });
    expect(read({ text: "하는 중", reportedAtMs: "어제" })).toEqual({ text: "하는 중", reportedAtMs: null });
    for (const broken of [undefined, null, "글", {}, { text: "" }, { text: 3 }]) expect(read(broken)).toBeUndefined();
  });

  it("기록 첫 쪽의 줄: 모르는 값은 버리지 않고 비우며, 가리킬 수 없는 줄만 빠진다", () => {
    expect(lines.map((l) => [l.id, l.kind])).toEqual([["l0", "status"], ["l1", "note"], ["l2", "note"], ["l3", "link"], ["l4", "note"]]);
    expect(workToolLinesFromWire({ toolReports: [{ id: "x", kind: "photo", createdAtMs: "?" }, { kind: "note", text: "이름 없음" }, 3] }))
      .toEqual([{ id: "x", kind: null, text: null, linkId: null, createdAtMs: null }]);
    for (const none of [{}, { toolReports: null }, null]) expect(workToolLinesFromWire(none)).toEqual([]);
  });

  it("부르는 길", async () => {
    request.mockResolvedValue({ json: () => ({ events: [], toolReports: wire }) });
    expect((await listWorkToolLines("ws", 7)).length).toBe(5);
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items/7/events?limit=1");
    await removeWorkToolLine("ws", 7, "a/b");
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items/7/tool-reports/a%2Fb", { method: "DELETE" });
  });
});

describe("화면에 설 것", () => {
  const mine = { assigneeMemberId: ME.toUpperCase(), toolReport: { text: "셋째 줄", reportedAtMs: 40 } };

  it("내 업무: 마지막 줄이 지금이고 나머지가 최근 것부터 선다. 상태와 링크는 세지 않는다", () => {
    expect(toolReportView(mine, ME, lines)).toEqual({
      mine: true,
      latest: { id: "l4", text: "셋째 줄", atMs: 40 },
      earlier: [{ id: "l2", text: "둘째 줄", atMs: 20 }, { id: "l1", text: "첫 줄", atMs: 10 }],
    });
  });

  it("내 줄을 아직 읽지 못했으면 업무의 한 줄만, 지울 수 없이 선다", () => {
    expect(toolReportView(mine, ME, undefined)).toEqual({ mine: true, latest: { id: null, text: "셋째 줄", atMs: 40 }, earlier: [] });
  });

  it("읽은 줄이 비었으면 업무에 남은 옛 글을 되살리지 않는다", () => {
    expect(toolReportView(mine, ME, [])).toBeNull();
    expect(toolReportView(mine, ME, lines.filter((l) => l.kind !== "note"))).toBeNull();
    // 모르는 종류는 글이 있어도 지울 수 있는 줄이 아니다.
    expect(toolReportView(mine, ME, workToolLinesFromWire({ toolReports: [{ id: "x", kind: "photo", text: "사진", createdAtMs: 50 }] }))).toBeNull();
  });

  it("남의 업무: 글뿐이다. 시각이나 내 줄이 있어도 내주지 않는다", () => {
    expect(toolReportView({ ...mine, assigneeMemberId: PEER }, ME, lines)).toEqual({ mine: false, latest: { id: null, text: "셋째 줄", atMs: null }, earlier: [] });
    expect(toolReportView({ ...mine, assigneeMemberId: null }, ME, lines)?.mine).toBe(false);
  });

  it("업무에 한 줄이 없으면 서지 않는다", () => {
    expect(toolReportView({ assigneeMemberId: ME }, ME, lines)).toBeNull();
  });

  it("지운 뒤 남은 것 가운데 가장 최근 것이 업무의 한 줄이다", () => {
    expect(latestToolReport(lines.filter((l) => l.id !== "l4"))).toEqual({ text: "둘째 줄", reportedAtMs: 20 });
    expect(latestToolReport([])).toBeUndefined();
  });
});
