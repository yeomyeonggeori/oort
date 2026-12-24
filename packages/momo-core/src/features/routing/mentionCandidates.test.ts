import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import { matchMentionMembers } from "./mentionCandidates";

const member = (handle: string, over: Partial<RosterMember> = {}): RosterMember => ({
  id: handle, workspaceId: "w", kind: "human", status: "active", role: "member", displayName: handle, handle,
  channelCount: 1, channelIds: ["c"], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
});
const agent = (handle: string, paused?: boolean, over: Partial<RosterMember> = {}) =>
  member(handle, { kind: "agent", ...(paused === undefined ? {} : { paused }), ...over });
const handles = (rows: readonly RosterMember[]) => rows.map((row) => row.handle);

describe("@ 목록 (#8079)", () => {
  // 연습 서버에서 본 그대로: 이름 차례의 앞 여섯이 모두 멈춘 에이전트였고 사람이 0줄이었다.
  const dead = Array.from({ length: 8 }, (_, n) => agent(`agent-${n + 1}`, true));

  it("멈춘 에이전트는 사람과 움직이는 에이전트 뒤에 선다", () => {
    const roster = [...dead, agent("cometto", false), member("jihu"), member("seoyeon")];
    expect(handles(matchMentionMembers(roster, ""))).toEqual(["cometto", "jihu", "seoyeon", "agent-1", "agent-2", "agent-3"]);
    expect(handles(matchMentionMembers([...dead, member("agent-lead")], "agent"))[0]).toBe("agent-lead");
  });

  it("내보내고 새로 초대한 짝에서는 핸들이나 이름을 다 쳐도 움직이는 쪽이 먼저다", () => {
    const pair = [
      agent("claude", true, { displayName: "Claude" }), agent("claude-2", false, { displayName: "Claude" }),
      agent("sunny-bot", true, { displayName: "Sunny Bot" }), agent("sunny-bot-2", false, { displayName: "Sunny Bot" }),
    ];
    for (const typed of ["cl", "claude", "Claude"]) expect(handles(matchMentionMembers(pair, typed)), typed).toEqual(["claude-2", "claude"]);
    for (const typed of ["sunny", "sunny-bot", "Sunny Bot"]) expect(handles(matchMentionMembers(pair, typed)), typed).toEqual(["sunny-bot-2", "sunny-bot"]);
  });

  it("이름을 다 치면 멈춘 에이전트도 나온다: 맞는 사람이 많아도 마지막 줄 하나는 그 자리다", () => {
    const roster = [...dead, agent("agent-10", false), agent("codex", true, { displayName: "코덱스" }), member("codexfan")];
    expect(handles(matchMentionMembers(roster, "agent-1"))).toEqual(["agent-10", "agent-1"]);
    expect(handles(matchMentionMembers(roster, "코덱스"))).toEqual(["codex"]);
    expect(handles(matchMentionMembers(roster, "code"))).toEqual(["codexfan", "codex"]);
    const fans = Array.from({ length: 7 }, (_, n) => member(`codexfan${n + 1}`));
    expect(handles(matchMentionMembers([...roster, ...fans], "codex"))).toEqual(["codexfan", "codexfan1", "codexfan2", "codexfan3", "codexfan4", "codex"]);
    // 같은 이름으로 여러 번 내보냈으면 핸들을 다 친 것이 먼저다.
    const same = [agent("codex-2", true, { displayName: "codex" }), agent("codex", true, { displayName: "codex" }), ...fans];
    expect(handles(matchMentionMembers(same, "codex")).at(-1)).toBe("codex");
    // 다 치지 않은 멈춘 에이전트에게는 자리를 남기지 않는다.
    expect(handles(matchMentionMembers([...roster, ...fans], "code"))).not.toContain("codex");
  });

  it("멈춤을 말하지 않는 옛 서버와 사람은 명부 차례 그대로이고, 비활성은 서지 않는다", () => {
    const roster = [agent("zeta"), member("alpha"), member("gone", { status: "suspended" }), agent("beta", false)];
    expect(handles(matchMentionMembers(roster, ""))).toEqual(["zeta", "alpha", "beta"]);
  });

  it("별칭이 맞춘 멤버가 앞에 온다", () => {
    const helper = agent("cometto", false, { aliases: ["oort"] } as Partial<RosterMember>);
    expect(handles(matchMentionMembers([member("oortfan"), helper], "oort"))).toEqual(["cometto", "oortfan"]);
  });
});
