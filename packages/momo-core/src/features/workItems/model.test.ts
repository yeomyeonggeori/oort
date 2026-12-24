import { describe, expect, it } from "vitest";
import ko from "../../i18n/catalogs/ko-KR/workItems.json";
import { activityBucket, activityTimeMs, elapsedMinutes, groupByActivity, parseActivityViewPref, type ActivityFacts } from "./activityView";
import { workItemFrameInvalidation, workItemQueryKeys } from "./api";
import { claimActions, planActions, REQUEST_MARKER_KEY, requestMarker, rowAgents } from "./cards";
import {
  checkWorkItemNote, dotLabelKeys, groupByStatus, linkTagKey, mergeWorkItemEventPages, originTagKey, WORK_ITEM_NOTE_MAX_CHARS,
  workItemEventsFromWire, workItemLinkFromWire, workItemLinkTagKey, workItemListFromWire, type WorkItem, type WorkItemEvent, type WorkItemLink,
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

  it("keeps a row without a home channel, and reads a row with one exactly as before (#8084)", () => {
    const { items } = workItemListFromWire({
      workItems: [
        row(4, "open", { homeChannelId: undefined }), row(3, "open", { homeChannelId: null }), row(2, "done", { homeChannelId: "" }),
        row(1, "open", { homeChannelId: "AbC" }),
      ],
    });
    expect(items.map((i) => [i.number, i.homeChannelId])).toEqual([[4, null], [3, null], [2, null], [1, "AbC"]]);
    expect(items[3]).toEqual({
      id: "00000000-0000-7000-8000-000000000001", number: 1, title: "t1", homeChannelId: "AbC", status: "planned",
      assigneeMemberId: "a", doerMemberId: null, requestedByMemberId: "a", onBehalfOfMemberId: "a", createdByMemberId: "a", createdAtMs: 1, closedAtMs: null,
      pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false },
      dueDate: null, description: null, startedFrom: null, createdVia: null,
    });
  });

  it("reads createdVia=dev only and ignores app/missing/closedVia-only/unknown origins (#7458)", () => {
    const { items } = workItemListFromWire({
      workItems: [
        row(1, "open", { createdVia: "dev" }),
        row(2, "open", { createdVia: null }),
        row(3, "open"),
        row(4, "done", { createdVia: null, closedVia: "dev" }),
        row(5, "done", { closedVia: "dev" }),
        row(6, "open", { createdVia: "unknown" }),
      ],
    });
    expect(items.map((i) => [i.number, i.createdVia])).toEqual([
      [1, "dev"],
      [2, null],
      [3, null],
      [4, null],
      [5, null],
      [6, null],
    ]);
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
    expect(requestMarker({ ...base, startedFrom: "signal", createdVia: "dev", requesterIsAgent: true }).kind).toBe("signal");
    expect(requestMarker({ ...base, startedFrom: "cli" }).kind).toBe("cli");
    expect(requestMarker({ ...base, createdVia: "dev" }).kind).toBe("cli");
    expect(label(REQUEST_MARKER_KEY.cli)).toBe("명령줄에서 만듦");
    expect(requestMarker({ ...base, createdVia: null, requesterIsAgent: true }).kind).toBe("agentOpened");
    expect(requestMarker({ ...base, createdVia: null })).toEqual({ kind: "onBehalf", memberId: "m" });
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

describe("remaining paths (#7283)", () => {
  const ev = (p: Partial<WorkItemEvent>): WorkItemEvent => ({
    source: "work_item", seq: null, supersedesSeq: null, runEventKind: null, refApprovalId: null, kind: "action", origin: "server",
    resultOrigin: null, isIntermediate: false, actorMemberId: null, runId: null, body: null, createdAtMs: 0, ...p,
  });
  const ids = (rows: WorkItemEvent[]) => rows.map((e) => (e.source === "work_item" ? `s${e.seq}` : `r${e.createdAtMs}`));

  it("merges pages: late rows re-sorted, a repeated seq kept once, a superseded row dropped across pages", () => {
    const page1 = [ev({ seq: 1, createdAtMs: 10 }), ev({ seq: 2, createdAtMs: 20, body: "draft" }), ev({ source: "agent_run", createdAtMs: 30 }), ev({ seq: 3, createdAtMs: 40 })];
    const page2 = [
      ev({ seq: 2, createdAtMs: 20, body: "draft" }),
      ev({ source: "agent_run", createdAtMs: 15 }),
      ev({ seq: 4, createdAtMs: 40, supersedesSeq: 2, body: "final" }),
      ev({ seq: 3, createdAtMs: 40 }),
    ];
    expect(ids(mergeWorkItemEventPages([page1, page2]))).toEqual(["s1", "r15", "r30", "s3", "s4"]);
    expect(ids(mergeWorkItemEventPages([page2, page1]))).toEqual(["s1", "r15", "r30", "s3", "s4"]);
  });

  it("lets a later replacement replace a replacement", () => {
    const rows = [ev({ seq: 1, createdAtMs: 1 }), ev({ seq: 2, createdAtMs: 2, supersedesSeq: 1 }), ev({ seq: 3, createdAtMs: 3, supersedesSeq: 2 })];
    expect(ids(mergeWorkItemEventPages([rows.slice(0, 2), rows.slice(2)]))).toEqual(["s3"]);
  });

  it("invalidates a changed item positively, and an in-between frame touches its progress log only", () => {
    const changed = { type: "work_item.changed", payload: { work_item_id: "00000000-0000-7000-8000-000000000142", work_item_number: 142 } };
    expect(workItemFrameInvalidation("ws", changed)).toEqual([
      workItemQueryKeys.lists("ws"), workItemQueryKeys.one("ws", 142), workItemQueryKeys.events("ws", 142),
    ]);
    const between = { type: "work_item.event", payload: { work_item_number: 142, kind: "thought", origin: "agent", is_intermediate: true } };
    expect(workItemFrameInvalidation("ws", between)).toEqual([workItemQueryKeys.events("ws", 142)]);
    const durable = { type: "work_item.event", payload: { work_item_number: 142, kind: "action", origin: "agent", is_intermediate: false } };
    expect(workItemFrameInvalidation("ws", durable)).toContainEqual(workItemQueryKeys.lists("ws"));
  });

  it("nests participants and links under the item key so the item frame reaches them", () => {
    const one = workItemQueryKeys.one("ws", 7);
    for (const key of [workItemQueryKeys.participants("ws", 7), workItemQueryKeys.links("ws", 7)]) expect(key.slice(0, one.length)).toEqual([...one]);
  });

  it("reads the open status into planned or in progress", () => {
    const { items } = workItemListFromWire({
      workItems: [row(1, "open", { openStatus: "in_progress" }), row(2, "open", { openStatus: "planned" }), row(3, "open"), row(4, "done", { openStatus: "in_progress" })],
    });
    expect(items.map((i) => i.status)).toEqual(["inProgress", "planned", "planned", "done"]);
  });

  it("caps a note at the server's 200 characters, counted after trimming, by code point", () => {
    expect(WORK_ITEM_NOTE_MAX_CHARS).toBe(200);
    expect(checkWorkItemNote("😀".repeat(200))).toEqual({ ok: true, body: "😀".repeat(200) });
    expect(checkWorkItemNote("😀".repeat(201))).toEqual({ ok: false, reason: "tooLong" });
    expect(checkWorkItemNote(`  ${"가".repeat(200)}\n`)).toEqual({ ok: true, body: "가".repeat(200) });
    expect(checkWorkItemNote(" \n ")).toEqual({ ok: false, reason: "empty" });
  });

  it("tags an agent's link until a person confirms it, and an unstated link not at all", () => {
    const base = workItemLinkFromWire({
      id: "l", system: "github", kind: "pr", url: "https://github.com/o/r/pull/1", attachedByKind: "agent", attachedByMemberId: "a",
      state: "merged", stateOrigin: "external", countsForSignal: false, createdAtMs: 1,
    }) as WorkItemLink;
    expect(label(workItemLinkTagKey(base))).toBe("에이전트가 붙인 링크");
    expect(label(workItemLinkTagKey({ ...base, state: null, stateOrigin: null }))).toBe("에이전트가 붙인 링크");
    expect(label(workItemLinkTagKey({ ...base, confirmedByMemberId: "h" }))).toBe("GitHub 기준");
    expect(label(workItemLinkTagKey({ ...base, attachedByKind: "human", stateOrigin: "agent", state: "deployed" }))).toBe("에이전트 보고");
    expect(workItemLinkTagKey({ ...base, attachedByKind: "human", state: null, stateOrigin: null })).toBeNull();
    // 사람의 코딩 도구가 붙인 링크(ADR-0222 증보 K5): 확인 전까지 같은 꼬리표이고, 시각이 없어도 줄이 남는다.
    const { createdAtMs: _when, ...untimed } = base;
    const byTool = workItemLinkFromWire({ ...untimed, attachedByKind: "human", attachedVia: "dev" }) as WorkItemLink;
    expect([byTool.attachedVia, byTool.createdAtMs]).toEqual(["dev", null]);
    expect(label(workItemLinkTagKey(byTool))).toBe("에이전트가 붙인 링크");
    expect(label(workItemLinkTagKey({ ...byTool, confirmedByMemberId: "h" }))).toBe("GitHub 기준");
    expect(workItemLinkFromWire({ ...base, kind: "wiki" })).toBeNull();
    expect(workItemLinkFromWire({ ...base, state: "shipped" })?.state).toBeNull();
  });
});
