import { describe, expect, it } from "vitest";
import { workItemListFromWire, type WorkItem } from "../workItems/model";
import { projectOfWorkFrame } from "./api";
import { nextMilestone } from "./model";
import { evidenceFor, handedBy, handedNote, sentBackTo, workStepsFromWire } from "./steps";
import { activeWork, awaitsTaking, changedSince, confirmsNow, countWork, decisionsOf, descriptionToSend, filterWork, groupWork, HOLDER_UNREAD, pickOf, progressOf, reachOfMove, readWords, stoppedByStageChange, titleToSend, withAssignee, workOfMember, workStateOf } from "./work";
import { nowSays } from "./words";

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
    expect(groupWork(items, "state", ME, new Map()).map((g) => g.key)).toEqual(["needsReply", "waiting"]);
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

  // 서버 `WorkItemFlowDto`(#8191 WV-3a): 없는 칸은 null이 아니라 빠지고, 시각은 없다.
  const flow = (extra: Record<string, unknown> = {}) => ({ flow: { textVersion: "v", stageId: "s", held: false, blocked: false, assigneeAccepted: true, ...extra } });

  it("단계를 아는 업무의 상태: 확인은 그 사람에게만 응답 필요이고, 앞 업무는 막힘이 아니라 기다림이다", () => {
    const state = (extra: Record<string, unknown>, more: Record<string, unknown> = {}) => workStateOf(read(row(1, { ...flow(extra), ...more }))[0]!, ME);
    const mine = { stepId: "x", reviewerMemberId: ME, reviewerAvailable: true };
    expect(state(mine)).toBe("needsReply");
    // 내가 담당이어도 확인할 사람이 남이면 내 차례가 아니다.
    expect(state({ ...mine, reviewerMemberId: PEER })).toBe("waiting");
    expect(state({ ...mine, reviewerMemberId: PEER, reviewerAvailable: false })).toBe("blocked");
    expect(state({ halt: "ask" })).toBe("needsReply");
    expect(state({ halt: "ask" }, { assigneeMemberId: PEER })).toBe("waiting");
    expect([state({ halt: "flow" }), state({ halt: "returns" })]).toEqual(["blocked", "blocked"]);
    expect(state({ blocked: true })).toBe("waiting");
    expect(state({ held: true })).toBe("doing");
    // 한 단계를 지나 진행 중이지만 아무도 쥐지 않았다.
    expect(state({}, { openStatus: "in_progress" })).toBe("ready");
    expect(confirmsNow(read(row(1, flow({ ...mine, reviewerMemberId: PEER })))[0]!, ME)).toBe(false);
  });

  it("담당이 바뀌어 아직 받지 않은 업무는 앞사람이 시작했어도 예정이다. 쥐었거나 확인을 기다리면 지금이다", () => {
    const begun = (number: number, extra: Record<string, unknown>) => row(number, { openStatus: "in_progress", ...flow({ assigneeAccepted: false, ...extra }) });
    const items = read(begun(1, {}), begun(2, { assigneeAccepted: true }), begun(3, { held: true }), begun(4, { stepId: "x", reviewerMemberId: PEER, reviewerAvailable: true }));
    const { now, next } = workOfMember(items, ME, "human", ME, new Map());
    expect([now.map((i) => i.number).sort(), next.map((i) => i.number)]).toEqual([[2, 3, 4], [1]]);
  });

  it("결정 대기: 답할 것이 먼저, 받을 것이 그 뒤다. 받을 것은 응답 필요로 세지 않는다", () => {
    const items = read(
      row(1, { priority: "urgent", ...flow({ assigneeAccepted: false }) }), row(2, flow({ stepId: "x", reviewerMemberId: ME, reviewerAvailable: true })),
      row(3, flow()), row(4, { assigneeMemberId: PEER, ...flow({ assigneeAccepted: false }) }),
    );
    expect(decisionsOf(items, ME).map((i) => i.number)).toEqual([2, 1]);
    expect(countWork(items, ME).needsReply).toBe(1);
  });

  it("보낼 글: 서버가 거절하는 보이지 않는 글자를 걷고, 제목은 한 줄로, 빈 설명은 없음으로", () => {
    expect(titleToSend("  카드\r\n등록\u200b\t화면\u0007 ")).toBe("카드 등록 화면");
    expect(descriptionToSend("\ufeff첫 줄\r\n\t둘째 줄\u2028고마워요 \u2764\ufe0f\u3164\n\n")).toBe("첫 줄\n  둘째 줄\n고마워요 \u2764");
    expect(descriptionToSend(" \n\u200b ")).toBeNull();
  });

  it("막힘은 서버가 단계를 줄 때만 센다", () => {
    expect(countWork(read(row(1)), ME)).not.toHaveProperty("blocked");
    expect(countWork(read(row(1, flow({ halt: "flow" })), row(2, flow())), ME)).toEqual({ needsReply: 0, doing: 0, blocked: 1 });
  });

  it("진척은 받은 업무와 끝난 업무만 센다", () => {
    const open = read(row(1, { milestoneId: "M1" }), row(2, { milestoneId: "m1", proposal: true }), row(3));
    const counts = progressOf(open, read(row(4, { milestoneId: "m1", state: "done" })));
    expect([counts.get("m1"), counts.get("")]).toEqual([{ done: 1, total: 2 }, { done: 0, total: 1 }]);
  });

  it("옮기기는 사람의 확인을 건너뛰지 못한다", () => {
    const stages = [{ id: "a", person: false }, { id: "s", person: false }, { id: "p", person: true }, { id: "z", person: false }];
    const reach = (extra: Record<string, unknown>, state = "open") => reachOfMove(read(row(1, { ...flow(extra), state }))[0]!, stages);
    expect(reach({})).toEqual({ stages: 3, end: false });
    expect(reach({ stageId: "z" })).toEqual({ stages: 4, end: true });
    expect(reach({ stageId: "p", halt: "ask" })).toEqual({ stages: 4, end: true });
  });

  // 서버 목록은 쥐었다는 것만 주고(`WorkItemFlowDto.held`), 누구인지는 단계 줄에만 있다. `doerMemberId`는 프로젝트 업무에서 비어 온다.
  it("누가 하는지는 묶기 · 거르기 · 사람마다 보기가 한 판정이다. 읽지 못한 것은 「없음」이 아니다", () => {
    const AGENT = "0190aaaa-0000-7000-8000-000000000003";
    const held = (holderMemberId?: string) => workStepsFromWire({ steps: [{ id: "x", seq: 1, stageId: "s", stageName: "만들기", actor: "agent", outcome: "open", agentReport: false, note: {}, holderMemberId }], needs: [], stageChoices: [] });
    const items = read(row(1, flow({ held: true })), row(2, flow({ held: true })), row(3, flow()), row(4, flow({ stepId: "x", reviewerMemberId: PEER, reviewerAvailable: true })));
    const look = { quick: null, query: "", picked: [pickOf("agent", AGENT)] };
    const all = (steps: Parameters<typeof filterWork>[3]) => ({
      groups: groupWork(items, "agent", ME, steps).map((g) => [g.key, g.items.map((i) => i.number)]),
      picked: filterWork(items, look, ME, steps).map((i) => i.number),
      now: workOfMember(items, AGENT.toUpperCase(), "agent", ME, steps).now.map((i) => i.number),
      unread: workOfMember(items, AGENT, "agent", ME, steps).unread,
    });
    expect(all(new Map([[1, held(AGENT)], [2, held(ME)]]))).toEqual({ groups: [[AGENT, [1]], [ME, [2]], ["", [4, 3]]], picked: [1], now: [1], unread: false });
    expect(all(new Map([[1, held(AGENT)]]))).toEqual({ groups: [[AGENT, [1]], ["", [4, 3]], [HOLDER_UNREAD, [2]]], picked: [1], now: [1], unread: true });
    // 받아 둔 줄이 쥐기 전의 것이어도 모르는 것이다.
    expect(all(new Map([[1, held()], [2, held(ME)]]))).toMatchObject({ picked: [], now: [], unread: true });
    // 사람의 자리는 담당이라 단계 줄이 없어도 안다.
    expect(workOfMember(items, ME, "human", ME, new Map()).unread).toBe(false);
  });

  // 두 사실은 서버가 정해 목록에 싣는다(`work_item_flow.rs` by_hand · assignee_available, 시험은 `work_item_take_pg.rs` by_hand_is_a_fact_until_a_tool_had_the_stage).
  it("「맡길 수 있어요」는 맡길 수 있을 때만: 담당이 손으로 하는 업무는 서버가 그렇다고 할 때만 「하고 있어요」다", () => {
    const says = (extra: Record<string, unknown>) => {
      const [item] = read(row(1, { openStatus: "in_progress", ...flow(extra) }));
      return [workStateOf(item!, PEER), nowSays(item!, PEER)?.key];
    };
    expect(says({ byHand: true })).toEqual(["doing", "workItems.project.nowDoing"]);
    expect(says({ byHand: false })).toEqual(["ready", "workItems.project.nowReady"]);
    // 이 사실을 모르는 서버에서는 전과 같다. 앞 업무를 기다리는 것은 여전히 기다림이다.
    expect(says({})).toEqual(["ready", "workItems.project.nowReady"]);
    expect(says({ byHand: true, blocked: true })[0]).toBe("waiting");
  });

  it("맡는 쪽을 바꾸면 멈추는 업무: 그 단계에서 쥔 것만 세고, 그 업무만의 맡는 쪽은 빼고, 모르면 수가 없다", () => {
    const at = (number: number, extra: Record<string, unknown> = {}) => row(number, flow({ held: true, stageId: "s2", ...extra }));
    const items = read(at(1), at(2), at(3, { held: false }), at(4, { stageId: "s1" }), { ...at(5), proposal: true });
    const line = (choices: { stageId: string }[]) => workStepsFromWire({ needs: [], steps: [], stageChoices: choices.map((c) => ({ current: true, ...c, handler: { kind: "any" } })) });
    const none = line([]);
    expect(stoppedByStageChange(items, "S2", new Map([[1, none], [2, none]]))).toBe(2);
    expect(stoppedByStageChange(items, "s2", new Map([[1, line([{ stageId: "s2" }])], [2, line([{ stageId: "s1" }])]]))).toBe(1);
    expect(stoppedByStageChange(items, "s3", new Map())).toBe(0);
    // 단계 줄이나 목록을 읽지 못했으면 0이 아니라 모르는 것이다.
    expect(stoppedByStageChange(items, "s2", new Map([[1, none]]))).toBeNull();
    expect(stoppedByStageChange(undefined, "s2", new Map())).toBeNull();
  });

  it("프로젝트에서 뺀 사람이 담당인 업무는 맡길 수 없다: 막힘이고, 그 사람을 까닭으로 말한다. 다른 사람에게 맡기면 풀린다", () => {
    const at = (extra: Record<string, unknown>) => read(row(1, { assigneeMemberId: PEER, ...flow(extra) }))[0]!;
    const says = (item: ReturnType<typeof at>) => [workStateOf(item, ME), nowSays(item, ME)];
    const stuck = ["blocked", { key: "workItems.flow.assigneeGone", memberId: PEER }];
    expect(says(at({ assigneeAvailable: false }))).toEqual(stuck);
    expect(says(at({ assigneeAvailable: true }))).toEqual(["ready", { key: "workItems.project.nowReady" }]);
    // 이 사실을 모르는 서버에서는 빠졌다고 하지 않는다.
    expect(says(at({}))[0]).toBe("ready");
    // 아직 받지 않은 채 빠졌어도 기다릴 사람이 없다. 이미 누가 쥔 것은 그대로 하고 있음이다.
    expect(says(at({ assigneeAvailable: false, assigneeAccepted: false }))).toEqual(stuck);
    expect(says(at({ assigneeAvailable: false, held: true }))[0]).toBe("doing");
    // 담당을 막 바꾼 줄에는 앞 담당의 두 사실을 남기지 않는다. 같은 사람을 다시 고른 것은 바꾼 것이 아니다.
    const moved = withAssignee(at({ assigneeAvailable: false }), ME);
    expect([workStateOf(moved, ME), awaitsTaking(moved, ME)]).toEqual(["ready", false]);
    expect(workStateOf(withAssignee(at({ byHand: true }), ME), ME)).toBe("ready");
    expect(workStateOf(withAssignee(at({ byHand: true }), PEER.toUpperCase()), ME)).toBe("doing");
  });

  it("읽은 뒤에 바뀐 글: 판이 다른 것만 고르고, 그 뒤에 온 것은 섞지 않는다", () => {
    const at = (number: number, textVersion: string) => row(number, flow({ textVersion }));
    const seen = readWords(read(at(1, "a"), at(2, "b")));
    expect(changedSince(seen, read(at(1, "a"), at(2, "b")))).toEqual([]);
    expect(changedSince(seen, read(at(1, "a"), at(2, "c"), at(3, "z"))).map((i) => i.number)).toEqual([2]);
  });

  it("앞 확인 때 읽은 쪽지는 이번 확인의 근거가 아니다", () => {
    const steps = workStepsFromWire({ steps: [
      { id: "B", seq: 2, stageId: "s", stageName: "확인", actor: "person", outcome: "open", reviewerMemberId: ME, agentReport: false, note: {} },
      { id: "a", seq: 1, stageId: "s", stageName: "만들기", actor: "agent", outcome: "handed_on", holderMemberId: PEER, agentReport: true, note: { done: "옮겼어요" } },
    ], needs: [], stageChoices: [] });
    expect(evidenceFor(steps, "b")).toMatchObject({ note: { done: "옮겼어요" } });
    expect(evidenceFor(steps, "c")).toBeUndefined();
    // 어느 연결이 쥐었는지는 주인에게만 온다. 말하지 않는 서버에서는 모르는 것이다.
    const held = (over: object) => workStepsFromWire({ steps: [{ id: "x", seq: 1, stageId: "s", stageName: "만들기", actor: "agent", outcome: "open", agentReport: false, note: {}, holderMemberId: PEER, ...over }], needs: [], stageChoices: [] }).steps[0]!.holderConnectionId;
    expect([held({ holderConnectionId: "c-1" }), held({}), held({ holderConnectionId: null })]).toEqual(["c-1", null, null]);
    expect(evidenceFor(undefined, "b")).toBeUndefined();
    expect(evidenceFor({ ...steps, steps: steps.steps.slice(0, 1) }, "b")).toBeNull();
  });

  it("쪽지는 에이전트 보고로 읽고, 남의 줄에는 시각이 없고, 사람이 옮겨 온 확인에는 옛 쪽지를 근거로 대지 않는다", () => {
    const step = (seq: number, extra: Record<string, unknown> = {}) => ({ id: String(seq), seq, stageId: "s", stageName: "만들기", actor: "agent", outcome: "handed_on", holderMemberId: PEER, agentReport: true, note: { done: "비밀번호를 옮겼어요" }, ...extra });
    const steps = (...rows: unknown[]) => workStepsFromWire({ steps: rows, needs: [], stageChoices: [], skippedStageIds: [] }).steps;
    const open = step(3, { outcome: "open", actor: "person", agentReport: false, note: {}, reviewerMemberId: ME });
    expect(handedNote(steps(open, step(2)))).toMatchObject({ note: { done: "비밀번호를 옮겼어요" }, agentReport: true, endedAtMs: null });
    expect(handedNote(steps(open, step(2, { outcome: "moved", agentReport: false, note: {}, endedByMemberId: ME }), step(1)))).toBeNull();
    expect(handedNote(steps(open, step(2, { note: {}, redactedByMemberId: ME })))).toMatchObject({ redacted: true });
    // 확인할 사람이 바뀌면 서버가 확인 줄을 닫고 다시 연다. 새로 확인할 사람도 같은 쪽지를 본다. 사람이 돌려보낸 줄은 지나치지 않는다.
    const closed = { actor: "person", outcome: "returned", agentReport: false, note: {} };
    expect(handedNote(steps(open, step(3, { ...closed, reasonCode: "reviewer_changed" }), step(2)))).toMatchObject({ note: { done: "비밀번호를 옮겼어요" } });
    expect(handedNote(steps(open, step(3, closed), step(2)))).toBeNull();
  });

  it("확인을 넘긴 쪽은 쪽지가 없어도 안다: 앱에서 옮긴 사람이 먼저이고, 없으면 보고한 에이전트다", () => {
    const step = (seq: number, extra: Record<string, unknown> = {}) => ({ id: String(seq), seq, stageId: "s", stageName: "만들기", actor: "agent", outcome: "handed_on", holderMemberId: PEER, agentReport: true, note: {}, ...extra });
    const open = step(3, { outcome: "open", actor: "person", holderMemberId: null, agentReport: false, reviewerMemberId: ME });
    const by = (...rows: unknown[]) => handedBy(workStepsFromWire({ steps: rows, needs: [], stageChoices: [] }), "3");
    expect(by(open, step(2))).toBe(PEER);
    expect(by(open, step(2, { outcome: "moved", agentReport: false, endedByMemberId: ME }))).toBe(ME);
    expect(by(open, step(9, { actor: "person", outcome: "returned", agentReport: false, holderMemberId: null, reasonCode: "reviewer_changed" }), step(2))).toBe(PEER);
    // 답해서 닫힌 뒤에도 넘긴 쪽은 그대로다: 답한 나도, 그 뒤에 열린 줄도 아니다.
    const answered = step(3, { actor: "person", holderMemberId: null, agentReport: false, reviewerMemberId: ME, endedByMemberId: ME });
    expect(by(step(4, { outcome: "open", holderMemberId: null, agentReport: false }), answered, step(2))).toBe(PEER);
    // 읽었는데 모르는 것(null)과 아직 읽지 않은 것(undefined)은 다르다.
    expect([by(open), by(step(2)), handedBy(undefined, "3")]).toEqual([null, undefined, undefined]);
  });

  it("나에게 되돌아온 업무는 인박스와 같은 셈으로 가린다: 아무도 쥐지 않은 에이전트 단계의 바로 앞을 남이 앱에서 되돌렸을 때다", () => {
    const step = (seq: number, extra: Record<string, unknown>) => ({ id: String(seq), seq, stageId: "s", stageName: "만들기", agentReport: false, note: {}, ...extra });
    const now = step(5, { actor: "agent", outcome: "open" });
    const sent = step(3, { actor: "person", outcome: "returned", endedByMemberId: PEER, reason: "둘째 줄이 길어요" });
    const swept = step(4, { actor: "person", outcome: "returned", reasonCode: "flow_changed" });
    const mine = (rows: unknown[], me = ME, assignee: string | null = ME) => sentBackTo(me, { assigneeMemberId: assignee } as WorkItem, workStepsFromWire({ steps: rows, needs: [], stageChoices: [] }).steps)?.reason ?? null;
    expect(mine([now, sent])).toBe("둘째 줄이 길어요");
    expect(mine([now, swept, sent])).toBe("둘째 줄이 길어요");
    expect(mine([now, sent], ME.toUpperCase())).toBe("둘째 줄이 길어요");
    for (const [why, rows, me, assignee] of [
      ["도구가 쥠", [{ ...now, holderMemberId: PEER }, sent]],
      ["사람 단계가 열림", [{ ...now, actor: "person" }, sent]],
      ["열린 단계가 없음", [sent]],
      ["통과한 것", [now, { ...sent, outcome: "handed_on" }]],
      ["연결이 되돌림", [now, { ...sent, actor: "agent" }]],
      ["누구인지 모름", [now, { ...sent, endedByMemberId: undefined }]],
      ["내가 되돌림", [now, { ...sent, endedByMemberId: ME }]],
      ["그 뒤 사람이 옮김", [now, step(4, { actor: "agent", outcome: "moved", endedByMemberId: PEER }), sent]],
      ["남의 업무", [now, sent], ME, PEER],
      ["담당이 없음", [now, sent], ME, null],
    ] as [string, unknown[], string?, (string | null)?][]) expect(mine(rows, me, assignee === undefined ? ME : assignee), why).toBeNull();
  });
});
