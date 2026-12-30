import { describe, expect, it } from "vitest";
import type { WorkSteps } from "@momo/core/features/projects/steps";
import type { WorkItem } from "@momo/core/features/workItems/model";
import type { AttachedList } from "@/lib/tauriRepoAttach";
import { attachLines, attachSay, heldBy, type AttachFacts } from "./attachRows";

// 「내 컴퓨터」의 줄이 말하는 것 (#8080, ADR-0190 D3-m의 표).

const WS = "0190ffff-0000-7000-8000-000000000001";
const ME = "0190aaaa-0000-7000-8000-000000000001";
const P1 = "0190cccc-0000-7000-8000-000000000001";
const C1 = "0190dddd-0000-7000-8000-000000000001";
const work = (number: number) => ({ number, title: `업무 ${number}` }) as WorkItem;
const facts = (over: Partial<AttachFacts> = {}): AttachFacts => ({
  running: false, shell: "on", onServer: true, tool: "claude_code", entry: "here", used: false, held: { items: [], unread: false }, left: [], ...over,
});

describe("줄의 둘째 글", () => {
  it.each<[string, Partial<AttachFacts>, string]>([
    ["막 붙였다", {}, "nextOpen"],
    ["서버의 목록을 아직 못 읽었다", { onServer: undefined }, "nextOpen"],
    ["도는 중이면 다른 것보다 먼저다", { running: true, shell: "ended" }, "running"],
    ["끝났다", { shell: "ended" }, "failed"],
    ["저장소가 바뀌었다", { shell: "changed" }, "failed"],
    ["폴더가 없다", { shell: "missing" }, "failed"],
    ["값을 든 채 기다린다", { shell: "waiting" }, "failed"],
    ["서버에 그 연결이 없다", { onServer: false, used: true }, "failed"],
    ["Claude Code에 항목이 없다", { entry: "none" }, "failed"],
    ["Codex에 아직 안 넣었다", { entry: "none", tool: "codex" }, "codexOnce"],
    ["앱을 옮겨서 Claude Code의 항목이 낡았다", { entry: "elsewhere", used: true }, "failed"],
    ["앱을 옮겨서 Codex의 글이 낡았다", { entry: "elsewhere", used: true, tool: "codex" }, "codexOnce"],
    ["쓰였고 쥔 것이 없다", { used: true }, "idle"],
    ["쓰인 것은 넣지 못한 것을 이긴다", { used: true, entry: "none" }, "idle"],
    ["쥔 것을 읽지 못했으면 비었다고 하지 않는다", { used: true, held: { items: [], unread: true } }, "unread"],
    ["옛 연결이 쥔 업무가 남았다", { left: [work(12)] }, "takeOver"],
    ["옛 업무가 남았어도 넣지 못한 것이 먼저다", { left: [work(12)], entry: "none" }, "failed"],
    ["지금 하는 업무가 옛 업무보다 먼저다", { left: [work(12)], held: { items: [work(3)], unread: false } }, "work"],
  ])("%s", (_name, over, is) => expect(attachSay(facts(over)).is).toBe(is));

  it("업무가 여럿이면 첫 업무와 나머지의 수다", () => {
    expect(attachSay(facts({ held: { items: [work(3), work(5), work(8)], unread: false } }))).toEqual({ is: "work", first: work(3), more: 2 });
  });
});

describe("줄", () => {
  const row = (over: object = {}) => ({ folder: "/Users/x/a", tool: "claude_code", server: "s", workspaceId: WS, memberId: ME, projectId: P1, connectionId: C1, attachedAtMs: 1, state: "on", ...over });
  const list = (over: Partial<Record<keyof AttachedList, unknown>> = {}) =>
    ({ oort: "/oort", blocked: null, readable: true, rows: [], changing: [], claude: "here", codex: "here", waiting: [], leftovers: [], ...over }) as AttachedList;
  const lines = (over: object, tried: Parameters<typeof attachLines>[3] = []) => attachLines(list(over), { workspaceId: WS, memberId: ME }, P1, tried);

  it("내가 이 프로젝트에 붙인 것만, 붙인 차례로 선다", () => {
    const rows = [
      row({ folder: "/Users/x/b", attachedAtMs: 9, connectionId: "c9" }), row({ attachedAtMs: 2 }),
      row({ folder: "/Users/x/남", memberId: "다른 사람" }), row({ folder: "/Users/x/남", projectId: "다른 프로젝트" }), row({ folder: "/Users/x/남", workspaceId: "다른 공간" }),
    ];
    expect(lines({ rows }).map((line) => [line.folder, line.connectionIds])).toEqual([["/Users/x/a", [C1]], ["/Users/x/b", ["c9"]]]);
  });

  it("한 폴더의 두 도구는 두 줄이다", () => {
    expect(lines({ rows: [row(), row({ tool: "codex", connectionId: "c2" })] })).toHaveLength(2);
  });

  it("다시 누르기를 기다리는 것은 앞의 줄을 대신하고, 떼면 둘 다 뗀다", () => {
    const waiting = [{ prepared: "p1", tool: "claude_code", folder: "/Users/x/a", projectId: P1, workspaceId: WS, memberId: ME, connectionId: "c2" }];
    expect(lines({ rows: [row({ state: "ended" })], waiting })).toEqual([expect.objectContaining({ shell: "waiting", prepared: "p1", connectionIds: [C1, "c2"] })]);
  });

  it("이 화면에서 안 붙은 것은 목록에 없을 때만 더 선다", () => {
    const tried = [{ folder: "/Users/x/a", tool: "claude_code" as const }];
    expect(lines({}, tried)).toEqual([expect.objectContaining({ shell: "failed", connectionIds: [] })]);
    expect(lines({ rows: [row()] }, tried)).toEqual([expect.objectContaining({ shell: "on" })]);
  });
});

describe("그 연결이 쥔 업무 (ADR-0216 D37)", () => {
  const item = (number: number, over: object = {}) => ({ number, status: "inProgress", proposal: false, flow: { held: true }, ...over }) as unknown as WorkItem;
  const open = (over: object) => ({ steps: [{ outcome: "open", holderMemberId: ME, holderConnectionId: null, ...over }] }) as unknown as WorkSteps;
  const held = (items: WorkItem[], steps: [number, WorkSteps][]) => { const found = heldBy([C1], items, new Map(steps), ME); return [found.items.map((i) => i.number), found.unread]; };

  it("번호가 맞는 것만 센다. 대소문자는 가리지 않는다", () => {
    expect(held([item(1), item(2)], [[1, open({ holderConnectionId: C1.toUpperCase() })], [2, open({ holderConnectionId: "c9" })]])).toEqual([[1], false]);
  });
  it("남이 쥔 것은 모르는 것이 아니다", () => expect(held([item(1)], [[1, open({ holderMemberId: "남" })]])).toEqual([[], false]));
  it("단계 줄을 못 읽었거나 내가 쥐었는데 번호가 없으면 모르는 것이다", () => {
    expect(held([item(1)], [])).toEqual([[], true]);
    expect(held([item(1)], [[1, open({})]])).toEqual([[], true]);
  });
  it("쥐지 않은 업무는 묻지 않는다", () => expect(held([item(1, { flow: { held: false } })], [])).toEqual([[], false]));
  it("업무 목록을 아직 못 읽었다", () => expect(heldBy([C1], undefined, new Map(), ME)).toEqual({ items: [], unread: true }));
});
