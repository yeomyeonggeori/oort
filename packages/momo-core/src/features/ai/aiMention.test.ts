import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import { CLAUDE_SUBSCRIPTION_AGENT_PAUSED } from "./aiHubModel";
import { agentWillNotAnswer, answeringMentionTarget, composerAgentNotice, mentionAnnotation } from "./aiMention";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";

// 문장은 사전에 있다(#6831). 제품과 같은 한국어 생성물로 풀어 예전과 같은 문장을 단정한다.
const koFm = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog }) as unknown as Parameters<typeof mentionAnnotation>[0];

const VIEWER = "00000000-0000-7000-8000-00000000000a";
const OWNER = "00000000-0000-7000-8000-00000000000b";

function agent(over: Partial<RosterMember> & { handle: string }): RosterMember {
  return {
    id: `id-${over.handle}`,
    workspaceId: "w",
    kind: "agent",
    status: "active",
    displayName: over.displayName ?? over.handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const teamKey = agent({ handle: "intern", displayName: "김인턴", brain: "team_key", callableBy: "everyone" });
const mineSub = agent({
  handle: "mine",
  displayName: "내 Claude",
  brain: "subscription",
  callableBy: "owner_only",
  ownerHumanId: VIEWER,
  owner: { id: VIEWER, displayName: "하늘" },
  hostOnline: true,
});
const otherSub = agent({
  handle: "sj",
  displayName: "민수의 Claude Code",
  brain: "subscription",
  callableBy: "owner_only",
  ownerHumanId: OWNER,
  owner: { id: OWNER, displayName: "민수" },
  hostOnline: false,
});
const otherKey = agent({
  handle: "sjkey",
  displayName: "민수 키",
  brain: "personal_key",
  callableBy: "owner_only",
  ownerHumanId: OWNER,
  owner: { id: OWNER, displayName: "민수" },
});
const pausedMine = agent({
  handle: "pm",
  displayName: "내 Claude",
  brain: "subscription",
  callableBy: "owner_only",
  ownerHumanId: VIEWER,
  hostOnline: true,
  brainUnavailableReason: CLAUDE_SUBSCRIPTION_AGENT_PAUSED,
});

describe("mentionAnnotation", () => {
  it("writes the second line from the core labels, for each kind of agent", () => {
    expect(mentionAnnotation(koFm, teamKey, VIEWER)).toMatchObject({ line: "팀 API 키 · 팀원 누구나", badge: "팀 API 키", locked: false });
    expect(mentionAnnotation(koFm, mineSub, VIEWER)).toMatchObject({
      line: "내 구독 · 나만 부를 수 있어요",
      badge: "내 구독",
      locked: false,
    });
    expect(mentionAnnotation(koFm, otherSub, VIEWER)).toMatchObject({
      line: "민수 님의 개인 구독 · 민수 님만 부를 수 있어요 · 맥 꺼짐",
      badge: "민수 님만",
      locked: true,
    });
    expect(mentionAnnotation(koFm, otherKey, VIEWER)?.locked).toBe(true);
    expect(mentionAnnotation(koFm, otherKey, VIEWER)?.line).toBe("개인 API 키 · 민수 님만");
    expect(mentionAnnotation(koFm, pausedMine, VIEWER)?.line).toBe("내 구독 · 나만 부를 수 있어요 · 문의 중");
  });

  it("draws nothing for a human, or for an agent the server did not describe", () => {
    expect(mentionAnnotation(koFm, agent({ handle: "h", kind: "human" }), VIEWER)).toBeNull();
    expect(mentionAnnotation(koFm, agent({ handle: "old" }), VIEWER)).toBeNull();
  });

  it("does not lock the owner out of their own agent when the viewer is unknown", () => {
    expect(mentionAnnotation(koFm, otherSub, null)?.locked).toBe(false);
  });
});

describe("composerAgentNotice", () => {
  it("names the owner when the viewer cannot call the agent", () => {
    expect(composerAgentNotice(koFm, [otherSub], VIEWER)).toBe(
      "민수의 Claude Code는 민수 님만 부를 수 있어요. 보내도 답하지 않아요."
    );
    expect(composerAgentNotice(koFm, [otherKey], VIEWER)).toContain("민수 님만 부를 수 있어요. 보내도 답하지 않아요.");
  });

  it("says nothing for agents the viewer can call", () => {
    expect(composerAgentNotice(koFm, [teamKey, mineSub], VIEWER)).toBeNull();
    expect(composerAgentNotice(koFm, [], VIEWER)).toBeNull();
    // 소유자를 알 수 없으면 비소유자 안내를 만들지 않는다(소유자 본인에게 거짓을 말하는 쪽이 더 나쁘다).
    expect(composerAgentNotice(koFm, [otherSub], null)).toBeNull();
  });

  it("says why a Claude agent that is paused will not answer, even to its owner", () => {
    const line = composerAgentNotice(koFm, [pausedMine], VIEWER);
    expect(line).toBe("내 Claude는 Claude 구독 대행이 Anthropic 약관 확인 전까지 쉬고 있어요. 보내도 답하지 않아요.");
    expect(line).not.toContain("팀 키로 대신");
  });

  it("counts the rest when several agents are called", () => {
    expect(composerAgentNotice(koFm, [teamKey, otherSub, otherKey], VIEWER)).toBe(
      "민수의 Claude Code는 민수 님만 부를 수 있어요. 보내도 답하지 않아요. 외 1명도 답하지 않아요."
    );
  });
});

describe("agentWillNotAnswer", () => {
  it("is true only for agents that cannot be called or are paused", () => {
    expect(agentWillNotAnswer(otherSub, VIEWER)).toBe(true);
    expect(agentWillNotAnswer(otherKey, VIEWER)).toBe(true);
    expect(agentWillNotAnswer(pausedMine, VIEWER)).toBe(true);
    expect(agentWillNotAnswer(teamKey, VIEWER)).toBe(false);
    expect(agentWillNotAnswer(mineSub, VIEWER)).toBe(false);
    expect(agentWillNotAnswer(otherSub, null)).toBe(false);
  });
});

describe("answeringMentionTarget", () => {
  it("keeps the target as is when everyone called answers", () => {
    const many = { kind: "many" as const, agents: [teamKey, mineSub] };
    expect(answeringMentionTarget(many, VIEWER)).toBe(many);
    const one = { kind: "one" as const, agent: teamKey };
    expect(answeringMentionTarget(one, VIEWER)).toBe(one);
    expect(answeringMentionTarget({ kind: "none" }, VIEWER)).toEqual({ kind: "none" });
  });

  it("drops agents that will not answer and folds many into one", () => {
    expect(answeringMentionTarget({ kind: "many", agents: [teamKey, otherSub] }, VIEWER)).toEqual({
      kind: "one",
      agent: teamKey,
    });
  });

  it("keeps many when two or more still answer", () => {
    expect(
      answeringMentionTarget({ kind: "many", agents: [teamKey, otherSub, mineSub, pausedMine] }, VIEWER)
    ).toEqual({ kind: "many", agents: [teamKey, mineSub] });
  });

  it("folds to none when nobody answers", () => {
    expect(answeringMentionTarget({ kind: "many", agents: [otherSub, otherKey] }, VIEWER)).toEqual({ kind: "none" });
    expect(answeringMentionTarget({ kind: "one", agent: pausedMine }, VIEWER)).toEqual({ kind: "none" });
  });
});

describe("큰 글자용 변형 (#3459)", () => {
  it("lineStatusFirst moves 문의 중 / 맥 꺼짐 to the front and keeps the same facts", () => {
    expect(mentionAnnotation(koFm, pausedMine, VIEWER)?.lineStatusFirst).toBe("문의 중 · 내 구독 · 나만 부를 수 있어요");
    expect(mentionAnnotation(koFm, otherSub, VIEWER)?.lineStatusFirst).toBe(
      "맥 꺼짐 · 민수 님의 개인 구독 · 민수 님만 부를 수 있어요"
    );
    // 상태가 없으면 본래 줄과 같다.
    expect(mentionAnnotation(koFm, teamKey, VIEWER)?.lineStatusFirst).toBe(mentionAnnotation(koFm, teamKey, VIEWER)?.line);
    expect(mentionAnnotation(koFm, otherKey, VIEWER)?.lineStatusFirst).toBe(mentionAnnotation(koFm, otherKey, VIEWER)?.line);
  });

  it("essentialFirst puts 보내도 답하지 않아요 in front without changing the facts", () => {
    const normal = composerAgentNotice(koFm, [otherSub], VIEWER);
    const first = composerAgentNotice(koFm, [otherSub], VIEWER, { essentialFirst: true });
    expect(first).toBe("보내도 답하지 않아요. 민수의 Claude Code는 민수 님만 부를 수 있어요.");
    expect(first).not.toBe(normal);
    expect(composerAgentNotice(koFm, [pausedMine], VIEWER, { essentialFirst: true })?.startsWith("보내도 답하지 않아요.")).toBe(
      true
    );
    expect(composerAgentNotice(koFm, [teamKey], VIEWER, { essentialFirst: true })).toBeNull();
  });

  it("only locked rows carry the screen-reader hint", () => {
    expect(mentionAnnotation(koFm, otherSub, VIEWER)?.lockedHint).toBe("고를 수는 있어요. 보내도 답하지 않아요.");
    expect(mentionAnnotation(koFm, otherKey, VIEWER)?.lockedHint).not.toBeNull();
    expect(mentionAnnotation(koFm, mineSub, VIEWER)?.lockedHint).toBeNull();
    expect(mentionAnnotation(koFm, pausedMine, VIEWER)?.lockedHint).toBeNull();
  });
});
