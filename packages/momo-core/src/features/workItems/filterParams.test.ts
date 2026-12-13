import { describe, expect, it } from "vitest";
import type { SharedWorkSession } from "../../lib/api";
import { workItemListSearch } from "./api";
import {
  legacyWorkItemsSearch,
  NO_WORK_ITEM_FILTER,
  searchAfterCardClose,
  workJobMatchesFilters,
  readWorkItemFilters,
  workItemDoneReadable,
  workItemFilterActive,
  workItemFilterQuery,
} from "./filterParams";

// 업무 목록 거르기 주소(#7292): 닫힌 값만 읽고, 모르는 값은 서버에 보내지 않는다. 옛 「작업」 주소 옮기기.

const CH = "0b5a7c2e-0000-4000-8000-00000000c001";
const ME = "0b5a7c2e-0000-4000-8000-0000000000a1";
const OTHER = "0b5a7c2e-0000-4000-8000-0000000000b2";
const ctx = (team: boolean) => ({ team, channelIds: [CH], personIds: [ME, OTHER] });
const read = (search: string, team = true) => readWorkItemFilters(new URLSearchParams(search), ctx(team));

describe("readWorkItemFilters (#7292)", () => {
  it("아는 값은 읽고, 채널 · 담당은 대소문자를 가리지 않고 아는 ID 글자 그대로 돌려준다", () => {
    expect(read(`doer=agent&dot=approval&channel=${CH.toUpperCase()}&assignee=${OTHER.toUpperCase()}`)).toEqual({
      assignee: OTHER, channel: CH, doer: "agent", dot: "approval",
    });
    expect(read("doer=person&dot=working")).toMatchObject({ doer: "person", dot: "working" });
  });

  it("모르는 값 · 모르는 ID · 서버 이름이 아닌 값은 버린다", () => {
    expect(read("doer=robot&dot=none&channel=c-unknown&assignee=someone")).toEqual(NO_WORK_ITEM_FILTER);
    expect(read("doer=Agent&dot=APPROVAL")).toEqual(NO_WORK_ITEM_FILTER);
  });

  it("담당은 팀 보기에서만 읽는다", () => {
    expect(read(`assignee=${OTHER}`, false).assignee).toBeNull();
    expect(read(`assignee=${OTHER}`, true).assignee).toBe(OTHER);
  });

  it("질의 칸은 빈 칸을 싣지 않는다", () => {
    expect(workItemFilterQuery(NO_WORK_ITEM_FILTER)).toEqual({});
    expect(workItemFilterQuery({ ...NO_WORK_ITEM_FILTER, dot: "working" })).toEqual({ dot: "working" });
    expect(workItemFilterActive(NO_WORK_ITEM_FILTER)).toBe(false);
    expect(workItemFilterActive({ ...NO_WORK_ITEM_FILTER, channel: CH })).toBe(true);
  });

  it("완료 묶음은 담당 거르기가 없거나 나일 때만 읽는다(H8)", () => {
    expect(workItemDoneReadable(NO_WORK_ITEM_FILTER, ME)).toBe(true);
    expect(workItemDoneReadable({ ...NO_WORK_ITEM_FILTER, assignee: ME.toUpperCase() }, ME)).toBe(true);
    expect(workItemDoneReadable({ ...NO_WORK_ITEM_FILTER, assignee: OTHER }, ME)).toBe(false);
  });
});

describe("주소 → 서버 질의 (#7292)", () => {
  it("팀 보기는 거르기 넷을 서버 이름으로, 내 작업 주소의 담당은 질의에 닿지 않는다", () => {
    const team = workItemFilterQuery(read(`assignee=${OTHER}&channel=${CH}&doer=agent&dot=approval`, true));
    expect(workItemListSearch({ view: "team", ...team, limit: 50 })).toBe(`?view=team&assignee=${OTHER}&channel=${CH}&doer=agent&dot=approval&limit=50`);
    const mine = workItemFilterQuery(read(`assignee=${OTHER}&dot=working`, false));
    expect(workItemListSearch({ view: "mine", ...mine })).toBe("?view=mine&dot=working");
  });
});

describe("legacyWorkItemsSearch (#7292)", () => {
  it.each([
    ["?view=team", "?tab=team"],
    ["?who=team", "?tab=team"],
    ["?view=mine", ""],
    ["?who=mine", ""],
    ["?who=mine&view=team", ""],
    ["?who=bogus&view=team", "?tab=team"],
    ["?view=team&dot=working", "?dot=working&tab=team"],
    ["?view=mine&tab=team", ""],
  ])("%s → %s", (from, to) => expect(legacyWorkItemsSearch(from)).toBe(to));

  it("옛 열쇠가 없으면 옮기지 않는다", () => {
    expect(legacyWorkItemsSearch("")).toBeNull();
    expect(legacyWorkItemsSearch("?tab=team&doer=agent")).toBeNull();
  });
});

const CH2 = "0b5a7c2e-0000-4000-8000-00000000c002";
const job = (o: Partial<SharedWorkSession>) => ({ source: "run", homeChannel: { id: CH, name: null }, state: "running", phase: null, ...o }) as SharedWorkSession;
const only = (o: Partial<typeof NO_WORK_ITEM_FILTER>) => ({ ...NO_WORK_ITEM_FILTER, ...o });

describe("workJobMatchesFilters (#7292 M-1)", () => {
  it("거르기가 없으면 모두 지나고, 하는 쪽은 run=에이전트 · 세션=사람", () => {
    expect(workJobMatchesFilters(job({}), NO_WORK_ITEM_FILTER)).toBe(true);
    expect(workJobMatchesFilters(job({}), only({ doer: "agent" }))).toBe(true);
    expect(workJobMatchesFilters(job({}), only({ doer: "person" }))).toBe(false);
    expect(workJobMatchesFilters(job({ source: "session" }), only({ doer: "person" }))).toBe(true);
    expect(workJobMatchesFilters(job({ source: "session" }), only({ doer: "agent" }))).toBe(false);
  });
  it("채널은 집 채널(대소문자 무관), 점은 승인 대기 run · 도는 줄, 담당은 늘 거짓", () => {
    expect(workJobMatchesFilters(job({ homeChannel: { id: CH.toUpperCase(), name: null } }), only({ channel: CH }))).toBe(true);
    expect(workJobMatchesFilters(job({ homeChannel: { id: CH2, name: null } }), only({ channel: CH }))).toBe(false);
    expect(workJobMatchesFilters(job({ phase: "awaiting_approval" }), only({ dot: "approval" }))).toBe(true);
    expect(workJobMatchesFilters(job({}), only({ dot: "approval" }))).toBe(false);
    expect(workJobMatchesFilters(job({ state: "done" }), only({ dot: "working" }))).toBe(false);
    expect(workJobMatchesFilters(job({}), only({ dot: "working" }))).toBe(true);
    expect(workJobMatchesFilters(job({}), only({ assignee: ME }))).toBe(false);
  });
});

describe("searchAfterCardClose (#7292 M-3)", () => {
  const close = (search: string, ledger: boolean) => searchAfterCardClose(new URLSearchParams(search), ledger).toString();
  it("원장이 켜져 있으면 card와 함께 옛 view · who 열쇠를 업무 목록 탭으로 옮긴다", () => {
    expect(close("view=team&card=s1", true)).toBe("tab=team");
    expect(close("who=mine&card=s1", true)).toBe("");
    expect(close("view=team&card=s1&doer=agent", true)).toBe("doer=agent&tab=team");
    expect(close("card=s1", true)).toBe("");
  });
  it("꺼져 있으면 card만 지운다", () => {
    expect(close("view=team&card=s1", false)).toBe("view=team");
  });
});
