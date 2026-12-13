import { describe, expect, it } from "vitest";
import ko from "../../i18n/catalogs/ko-KR/workItems.json";
import { activityBucket, activityTimeMs, elapsedMinutes, groupByActivity, parseActivityViewPref, type ActivityFacts } from "./activityView";
import { workItemFrameInvalidation, workItemQueryKeys } from "./api";
import { claimActions, planActions, requestMarker, rowAgents } from "./cards";
import {
  dotLabelKeys, groupByStatus, linkTagKey, originTagKey, workItemEventsFromWire, workItemListFromWire, type WorkItem,
} from "./model";

const KO = ko as Record<string, string>;
const label = (key: string | null) => (key === null ? null : KO[key]);
const row = (n: number, state: string, extra: Record<string, unknown> = {}) => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`, number: n, title: `t${n}`,
  homeChannelId: "c", state, assigneeMemberId: "a", requestedByMemberId: "a", onBehalfOfMemberId: "a",
  createdByMemberId: "a", createdAtMs: 1, ...extra,
});

describe("work item wire", () => {
  it("drops only the row whose state is unknown, and keeps an item without an assignee", () => {
    const { items, nextCursor } = workItemListFromWire({
      workItems: [row(3, "open"), row(2, "archived"), row(1, "done", { assigneeMemberId: undefined })],
      nextCursor: "1",
    });
    expect(items.map((i) => i.number)).toEqual([3, 1]);
    expect(items[1].assigneeMemberId).toBeNull();
    expect(nextCursor).toBe("1");
  });

  it("drops an unknown event kind but keeps a row whose origin is missing or unknown", () => {
    const { events } = workItemEventsFromWire({
      events: [
        { kind: "action", origin: "server", isIntermediate: false, createdAtMs: 3 },
        { kind: "dance", origin: "server", isIntermediate: false, createdAtMs: 2 },
        { kind: "response", isIntermediate: false, createdAtMs: 1 },
        { kind: "action", origin: "robot", isIntermediate: true, createdAtMs: 4 },
      ],
      subworkPlans: [],
    });
    expect(events.map((e) => e.createdAtMs)).toEqual([1, 3, 4]);
    expect(events.map((e) => label(originTagKey(e.origin)))).toEqual(["에이전트 보고", null, "에이전트 보고"]);
  });
});

describe("origin tags (ADR-0222 D3)", () => {
  it("never draws a missing or unknown origin without a tag", () => {
    for (const origin of [null, undefined, "agent" as const]) expect(label(originTagKey(origin))).toBe("에이전트 보고");
    expect(label(originTagKey("external"))).toBe("GitHub 기준");
    expect(originTagKey("server")).toBeNull();
    expect(originTagKey("human")).toBeNull();
  });

  it("keeps an agent-attached link tagged until a person confirms it, even per GitHub", () => {
    expect(label(linkTagKey({ attachedByAgent: true, confirmed: false, statusOrigin: "external" }))).toBe("에이전트가 붙인 링크");
    expect(label(linkTagKey({ attachedByAgent: true, confirmed: true, statusOrigin: "external" }))).toBe("GitHub 기준");
  });
});

describe("list grouping and dots", () => {
  it("names both dots aloud", () => {
    expect(dotLabelKeys({ inProgress: true, approvalRequested: true }).map(label)).toEqual(["진행 중", "승인 요청"]);
    expect(dotLabelKeys({ inProgress: false, approvalRequested: false })).toEqual([]);
  });

  it("files cancelled under the collapsed done group", () => {
    const { items } = workItemListFromWire({ workItems: [row(1, "open"), row(2, "cancelled"), row(3, "done")] });
    const groups = groupByStatus(items as WorkItem[]);
    expect(groups.map((g) => [g.group, g.collapsed, g.items.map((i) => i.number)])).toEqual([
      ["planned", false, [1]], ["inProgress", false, []], ["done", true, [3, 2]],
    ]);
  });
});

describe("activity view", () => {
  const cal = { dayOf: (ms: number) => Math.floor(ms / 100), today: 10, weekStartDay: 7 };
  const f = (number: number, p: Partial<ActivityFacts>): ActivityFacts => ({ number, live: false, hasRun: null, closed: false, runStartedAtMs: null, runEndedAtMs: null, ...p });

  it("gives elapsed time to an agent run and none to work a person is doing", () => {
    expect(elapsedMinutes(f(1, { live: true, runStartedAtMs: 0 }), 120_000)).toBe(2);
    expect(elapsedMinutes(f(2, { live: true }), 120_000)).toBeNull();
  });

  it("orders doing, finished, yesterday, this week, earlier by the agent run's end", () => {
    const run = (n: number, runEndedAtMs: number) => f(n, { hasRun: true, closed: true, runEndedAtMs });
    const rows = [run(1, 650), run(2, 950), f(3, { live: true }), run(4, 1010), run(5, 750)];
    expect(groupByActivity(rows, cal).map((g) => g.rows.map((r) => r.number))).toEqual([[3], [4], [2], [5], [1]]);
    expect(activityTimeMs(run(4, 1010))).toBe(1010);
    expect(activityBucket(f(6, {}), cal)).toBeNull();
  });

  it("puts closed work a person did under finished with no time, never in a dated group", () => {
    for (const hasRun of [false, null]) {
      const human = f(7, { hasRun, closed: true, runEndedAtMs: 100 });
      expect(activityBucket(human, cal)).toBe("finished");
      expect(activityTimeMs(human)).toBeNull();
    }
  });

  it("remembers the eye button only for the exact on value", () => {
    expect(parseActivityViewPref("on")).toBe(true);
    for (const v of ["off", "true", null, undefined]) expect(parseActivityViewPref(v)).toBe(false);
  });
});

describe("frames, request marker, cards", () => {
  it("invalidates that work item and the lists only", () => {
    const frame = { type: "work_item.event", payload: { work_item_number: 142, kind: "action" } };
    expect(workItemFrameInvalidation("ws", frame)).toEqual([
      workItemQueryKeys.lists("ws"), workItemQueryKeys.one("ws", 142), workItemQueryKeys.events("ws", 142),
    ]);
    expect(workItemFrameInvalidation("ws", { type: "message.new", payload: { work_item_number: 142 } })).toEqual([]);
    expect(workItemFrameInvalidation("ws", { type: "work_item.changed", payload: {} })).toEqual([]);
  });

  it("picks the request marker in order", () => {
    const base = { startedFrom: null, requesterIsAgent: false, onBehalfOfMemberId: "m" };
    expect(requestMarker({ ...base, startedFrom: "signal", requesterIsAgent: true }).kind).toBe("signal");
    expect(requestMarker({ ...base, startedFrom: "cli" }).kind).toBe("cli");
    expect(requestMarker({ ...base, requesterIsAgent: true }).kind).toBe("agentOpened");
    expect(requestMarker(base)).toEqual({ kind: "onBehalf", memberId: "m" });
  });

  it("shows at most three agents and drops revise at the revision limit", () => {
    const ps = ["a", "b", "c", "d"].map((memberId) => ({ memberId, kind: "agent" as const }));
    expect(rowAgents([{ memberId: "h", kind: "human" }, ...ps])).toEqual({ shown: ["a", "b", "c"], more: 1 });
    expect(planActions({ revision: 4, canDecide: true })).toEqual(["proceed", "revise", "stop"]);
    expect(planActions({ revision: 5, canDecide: true })).toEqual(["proceed", "stop"]);
    expect(planActions({ revision: 1, canDecide: false })).toEqual([]);
  });

  it("offers no only to the person who filed the unassigned work item", () => {
    expect(claimActions({ canAllow: true, canDeny: false })).toEqual(["allow"]);
    expect(claimActions({ canAllow: true, canDeny: true })).toEqual(["allow", "deny"]);
    expect(claimActions({ canAllow: false, canDeny: false })).toEqual([]);
  });
});
