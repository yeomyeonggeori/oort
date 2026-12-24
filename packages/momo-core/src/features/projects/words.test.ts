import { describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog } from "../../i18n";
import { ApiError } from "../../lib/api";
import { workItemListFromWire, type WorkItemLink } from "../workItems/model";
import { cameLate, linkName, mayAssign, moveFailureKey, moveLock, nowSays } from "./words";
import { groupMyWork, myWorkGroupOf } from "./work";

// 서버의 `view=mine_or_confirm` 답 그대로의 줄(openapi `WorkItemNow` · `WorkItemFlow`): 없는 칸은 null이 아니라 빠진다.
const ME = "0190aaaa-0000-7000-8000-000000000001";
const PEER = "0190aaaa-0000-7000-8000-000000000002";
const row = (number: number, { flow, now, ...extra }: Record<string, unknown> = {}) => ({
  id: `0190bbbb-0000-7000-8000-${String(number).padStart(12, "0")}`, number, title: `업무 ${number}`, projectId: "0190cccc-0000-7000-8000-000000000001",
  state: "open", assigneeMemberId: ME, requestedByMemberId: ME, onBehalfOfMemberId: ME, openStatus: "planned", activity: "none", ...extra,
  flow: { textVersion: "v", stageId: "s", held: false, blocked: false, assigneeAccepted: true, ...(flow as object) },
  now: { waitsFor: [], yourTurn: false, ...(now as object) },
});
const read = (...rows: unknown[]) => workItemListFromWire({ workItems: rows, counts: { open: 1, done: 0 } }).items;
const one = (extra: Record<string, unknown>) => read(row(1, extra))[0]!;
const confirm = { stepId: "x", reviewerMemberId: ME, reviewerAvailable: true };

describe("내 업무의 세 묶음", () => {
  it("응답 필요는 서버의 yourTurn을 따른다. 보관한 프로젝트의 확인은 답할 길이 없어 기다림이다", () => {
    const at = (extra: Record<string, unknown>) => myWorkGroupOf(one(extra), ME);
    expect(at({ flow: confirm, now: { yourTurn: true } })).toBe("needsReply");
    expect(at({ flow: confirm, now: { yourTurn: false } })).toBe("waiting");
    expect(at({ flow: { halt: "ask" }, now: { yourTurn: true } })).toBe("needsReply");
    expect(at({ flow: { halt: "ask" }, now: { yourTurn: false } })).toBe("waiting");
  });

  it("승인 요청은 yourTurn이 아니어도 담당인 나에게 응답 필요이고, 남의 것과 남의 확인에 걸린 것은 아니다", () => {
    const at = (extra: Record<string, unknown>) => myWorkGroupOf(one({ activity: "approval", ...extra }), ME);
    expect(at({ flow: { held: true } })).toBe("needsReply");
    expect(at({ flow: { held: true }, assigneeMemberId: PEER })).toBe("waiting");
    expect(at({ flow: { ...confirm, reviewerMemberId: PEER } })).toBe("waiting");
  });

  it("남이 맡겨 아직 받지 않은 것도 막힌 것도 빠지지 않고 기다림에 선다. 제안과 끝난 것만 빠진다", () => {
    const items = read(
      row(1, { flow: { assigneeAccepted: false } }), row(2, { flow: { halt: "returns" } }), row(3, { flow: { held: true } }),
      row(4, { flow: { blocked: true } }), row(5, { proposal: true }), row(6, { state: "done" }), row(7, { flow: confirm, now: { yourTurn: true } }), row(8),
    );
    const groups = groupMyWork(items, ME);
    expect(groups.map((g) => g.key)).toEqual(["needsReply", "doing", "waiting"]);
    expect(groups.map((g) => g.items.map((i) => i.number).sort())).toEqual([[7], [3], [1, 2, 4, 8]]);
    expect(groupMyWork(read(row(5, { proposal: true })), ME)).toEqual([]);
  });

  it("now를 모르는 옛 서버에서는 상태의 판정 그대로다", () => {
    const { now: _now, ...old } = row(1, { flow: confirm });
    expect(myWorkGroupOf(read(old)[0]!, ME)).toBe("needsReply");
  });
});

describe("지금의 말", () => {
  it("앞 업무는 볼 수 있는 것만 이름으로 말하고, 못 보는 것만 남으면 이름 없이 말한다", () => {
    const item = one({ flow: { blocked: true } });
    expect(nowSays(item, ME, { needs: [{ number: 2, title: "앞", state: "open" }, { number: 3, title: "끝난 앞", state: "done" }] })).toEqual({ key: "workItems.flow.after", titles: ["앞"] });
    expect(nowSays(item, ME)).toEqual({ key: "workItems.flow.waitsWork" });
  });

  it("확인할 사람이 나일 때만 내 차례라고 하고, 남이면 그 사람의 이름을 준다", () => {
    expect(nowSays(one({ flow: confirm }), ME)).toEqual({ key: "workItems.flow.yourTurn" });
    expect(nowSays(one({ flow: { ...confirm, reviewerMemberId: PEER } }), ME)).toEqual({ key: "workItems.flow.waitsFor", memberId: PEER });
  });
});

describe("할 수 있는 일", () => {
  it("담당은 지금 담당과 이끄는 사람만 바꾸고, 담당이 확인할 차례면 이끄는 사람만 바꾼다", () => {
    expect([mayAssign(one({}), ME, false), mayAssign(one({}), PEER, false), mayAssign(one({}), PEER, true)]).toEqual([true, false, true]);
    expect([mayAssign(one({ flow: confirm }), ME, false), mayAssign(one({ flow: confirm }), ME, true)]).toEqual([false, true]);
  });

  it("기다리는 확인은 이끄는 사람도 옮기지 못하고, 흐름이 바뀐 것은 이끄는 사람만 옮긴다", () => {
    expect(moveLock(one({ flow: confirm }), ME, true)).toBe("workItems.flow.confirmDecides");
    expect([moveLock(one({ flow: { halt: "flow" } }), ME, false), moveLock(one({ flow: { halt: "flow" } }), ME, true)]).toEqual(["workItems.project.leadOnly", null]);
    expect([moveLock(one({}), ME, false), moveLock(one({}), PEER, false)]).toEqual([null, "workItems.flow.steersOnly"]);
  });

  it("늦게 닿은 답은 실패가 아니고, 거절은 까닭을 말한다", () => {
    const error = (status: number, code: string) => new ApiError(status, "", code);
    expect([cameLate(error(409, "work_item_step_closed")), cameLate(error(409, "project_archived"))]).toEqual([true, false]);
    expect(moveFailureKey(error(403, "forbidden"), "approve")).toBe("workItems.flow.notReviewer");
    expect(moveFailureKey(error(403, "forbidden"), "release")).toBe("workItems.flow.notAllowed");
    expect(moveFailureKey(error(409, "project_archived"), "approve")).toBe("workItems.project.archivedNow");
    expect([moveFailureKey(error(503, "x"), "approve"), moveFailureKey(new Error("net"), "approve")]).toEqual(["workItems.flow.sendFailed", "workItems.flow.sendFailed"]);
  });
});

it("단계의 맡는 쪽을 바꾸는 창은 업무의 담당을 바꾸는 말로 읽히지 않는다(일본어는 둘이 같은 낱말이다)", async () => {
  const ja = createMessageService({ messageLocale: "ja-JP", catalog: await loadMessageCatalog("ja-JP") });
  expect(ja.formatMessage("workItems.project.changeTitle")).toContain(ja.formatMessage("workItems.property.stage"));
});

it("링크의 이름은 주소에서만 읽는다", () => {
  const link = (system: string, kind: string) => ({ system, kind }) as WorkItemLink;
  expect(linkName(link("github", "pr"), "https://github.com/acme/pay/pull/214?x=1")).toBe("pay#214");
  expect(linkName(link("linear", "issue"), "https://linear.app/acme/issue/PAY-7/title")).toBe("PAY-7");
  expect(linkName(link("other", "doc"), "https://example.com/a")).toBe("example.com/a");
});
