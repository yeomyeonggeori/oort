import { describe, expect, it } from "vitest";
import type { MembershipRole, RosterMember } from "../../lib/api";
import { askLineup, askStarters, askTarget, looksLikeAsk } from "./model";

const ME = "00000000-0000-7000-8000-000000000001";

function member(id: string, extra: Partial<RosterMember>): RosterMember {
  return {
    id, workspaceId: "w", kind: "agent", status: "active", displayName: id, handle: id,
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  } as RosterMember;
}

const cometto = (extra: Partial<RosterMember> = {}) =>
  member("cometto", { defaultIdentity: true, asleep: false, paused: false, classification: "team", ...extra });

describe("친 말이 시키는 말인가", () => {
  it.each([
    "디자인 채널 만들어 줘", "초대해줘", "이번 주 회의 요약해 주세요", "누가 담당이야?", "어두운 화면으로 바꿔줄래",
    "배포 언제 할까요", "Create a design channel", "what changed this week", "나는 오늘 회의가 세 개 더 남았어",
  ])("%s → 시킨다", (text) => expect(looksLikeAsk(text)).toBe(true));

  // ↵ 하나로 메시지가 나가므로, 채널 · 사람 이름이나 찾는 말로 읽힐 수 있으면 시키지 않는다.
  it.each(["", "공지", "보고", "광고", "필요", "디자인", "배포 로그 어제", "이해", "design", "create", "design review notes"])(
    "%s → 시키지 않는다",
    (text) => expect(looksLikeAsk(text)).toBe(false)
  );
});

describe("누구에게 가나", () => {
  const helper = member("helper", { classification: "team" });

  it("처음은 기본 신원이고, 고른 상대가 있으면 그 상대다", () => {
    const members = [helper, cometto()];
    expect(askTarget(members, ME, null)).toMatchObject({ kind: "ready", agent: { id: "cometto" } });
    expect(askTarget(members, ME, "HELPER")).toMatchObject({ kind: "ready", agent: { id: "helper" } });
    expect(askTarget(members, ME, "나간 에이전트")).toMatchObject({ kind: "ready", agent: { id: "cometto" } });
  });

  it("고르는 자리에는 쉬는 에이전트도 까닭과 함께 서고, 내가 부를 수 없는 에이전트는 없다", () => {
    const members = [
      member("napping", { classification: "team", paused: true }),
      helper,
      member("claude", { classification: "team", brainUnavailableReason: "claude_subscription_agent_paused" }),
      member("theirs", { classification: "team", paused: true, callableBy: "owner_only", ownerHumanId: "someone" }),
      member("retired", { classification: "team", status: "suspended" as RosterMember["status"] }),
      cometto({ asleep: true }),
    ];
    expect(askLineup(members, ME).map(({ agent, rest }) => [agent.id, rest])).toEqual([
      ["cometto", "asleep"], ["napping", "paused"], ["helper", null], ["claude", "unavailable"],
    ]);
    // 시킬 수 있는 상대의 목록은 그대로다. 쉬는 에이전트가 섞이면 그쪽으로 보내진다.
    expect(askTarget(members, ME, "napping")).toMatchObject({ kind: "ready", agent: { id: "helper" }, options: [{ id: "helper" }] });
  });

  it("개인 에이전트는 상대가 되지 않는다", () => {
    const mine = member("mine", { classification: "personal", ownerHumanId: ME });
    expect(askTarget([mine], ME, "mine")).toEqual({ kind: "none" });
  });

  it("코메토가 잠들었거나 멈췄고 다른 상대가 없으면 시킬 수 없다고 말한다", () => {
    expect(askTarget([cometto({ asleep: true })], ME, null)).toMatchObject({ kind: "resting", reason: "asleep" });
    expect(askTarget([cometto({ paused: true })], ME, null)).toMatchObject({ kind: "resting", reason: "paused" });
    expect(askTarget([cometto({ asleep: true }), helper], ME, null)).toMatchObject({ kind: "ready", agent: { id: "helper" } });
  });
});

describe("권하는 일", () => {
  const ids = (role: MembershipRole, members = [cometto()]) =>
    askStarters(askTarget(members, ME, null), role, true).map((starter) => starter.id);

  it("관리자가 승인하는 일은 관리자에게만 권한다", () => {
    expect(ids("owner")).toEqual(["channel", "summary", "find", "invite", "agent"]);
    expect(ids("member")).toEqual(["summary", "find"]);
    expect(ids("guest")).toEqual(["summary", "find"]);
  });

  it("코메토가 아닌 상대에게는 권하지 않는다", () => {
    expect(ids("owner", [member("helper", { classification: "team" })])).toEqual([]);
  });
});
