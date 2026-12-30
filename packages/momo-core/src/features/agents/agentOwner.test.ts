import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, type LocaleService } from "../../i18n";
import type { Channel, RosterMember } from "../../lib/api";
import { mentionAnnotation } from "../ai/aiMention";
import { makeDirectory } from "../workspace/directory";
import { agentHasOwner, agentNameParts, agentOwnerBadge, agentOwnerName, isOthersPersonalAgent, isPersonalClassifiedAgent } from "./agentOwner";
import { dmAgentPicks } from "./dmAgents";

const SEOYEON = "00000000-0000-7000-8000-000000000101", DOYUN = "00000000-0000-7000-8000-000000000102";
const row = (over: Partial<RosterMember> & Pick<RosterMember, "id">): RosterMember => ({
  workspaceId: "w", kind: "agent", status: "active", displayName: "뮤즈", handle: "muse",
  channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
});
/** 서버가 데려온 비서에 싣는 그대로: 주인은 id로만 온다. */
const outside = { brain: "external", callableBy: "everyone", classification: "team", classificationStatus: "classified", executionPlace: "external_connection" } as const;
const teamRun = { brain: "team_key", callableBy: "everyone", classification: "team", classificationStatus: "classified", executionPlace: "shared_runner" } as const;

const seoyeon = row({ id: SEOYEON, kind: "human", displayName: "이서연", handle: "seoyeon" });
const doyun = row({ id: DOYUN, kind: "human", displayName: "박도윤", handle: "doyun" });
const hers = row({ id: "a-hers", handle: "seoyeon-muse", ownerHumanId: SEOYEON.toUpperCase(), ...outside });
const his = row({ id: "a-his", handle: "doyun-muse", ownerHumanId: DOYUN, ...outside });
const cometto = row({ id: "a-cometto", displayName: "코메토", handle: "cometto", defaultIdentity: true, ownerHumanId: SEOYEON, ...teamRun });
const intern = row({ id: "a-intern", displayName: "정리 도우미", handle: "helper", ownerHumanId: SEOYEON, ...teamRun });
const directory = makeDirectory([seoyeon, doyun, hers, his, cometto, intern]);

let ko: LocaleService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});

describe("이 에이전트는 누구의 것인가 (#8092)", () => {
  it("데려온 비서와 개인의 것은 주인의 이름을 말한다", () => {
    expect(agentOwnerName(hers, directory)).toBe("이서연");
    expect(agentOwnerName(his, directory)).toBe("박도윤");
    expect(agentOwnerName(row({ id: "p", ownerHumanId: DOYUN, classification: "personal", classificationStatus: "classified", executionPlace: "shared_runner" }), directory)).toBe("박도윤");
  });

  it("코메토와, 우리 서버가 팀을 위해 돌리는 에이전트에는 주인을 적지 않는다", () => {
    for (const agent of [cometto, intern, row({ id: "h", ownerHumanId: SEOYEON, ...outside, executionPlace: "same_server" }), row({ ...cometto, ...outside })]) {
      expect(agentHasOwner(agent), agent.handle).toBe(false);
      expect(agentOwnerName(agent, directory)).toBeNull();
    }
    expect(agentOwnerName(seoyeon, directory)).toBeNull();
  });

  it("명부에 없는 주인은 서버가 적어 준 이름으로, 그것도 없으면 말하지 않는다", () => {
    const gone = row({ id: "g", ownerHumanId: "00000000-0000-7000-8000-0000000009ff", ...outside });
    expect(agentOwnerName(gone, directory)).toBeNull();
    expect(agentOwnerName({ ...gone, owner: { id: "x", displayName: "지난 주인" } }, directory)).toBe("지난 주인");
  });

  it("어디서 도는지 모르는 옛 서버에서는 아는 주인을 숨기지 않는다", () => {
    expect(agentOwnerName(row({ id: "o", ownerHumanId: DOYUN }), directory)).toBe("박도윤");
  });
});

describe("고르는 자리의 둘째 줄", () => {
  it("이름이 똑같은 둘은 주인으로 갈린다. 코메토에는 아무것도 붙지 않는다", () => {
    expect(agentNameParts(directory, hers)).toEqual({ name: "뮤즈", handle: "이서연" });
    expect(agentNameParts(directory, his)).toEqual({ name: "뮤즈", handle: "박도윤" });
    expect(agentNameParts(directory, cometto)).toEqual({ name: "코메토" });
  });

  it("한 사람이 같은 이름을 둘 두었거나 주인의 이름까지 같으면 핸들을 함께 적는다", () => {
    const second = row({ id: "a-hers-2", handle: "seoyeon-muse-2", ownerHumanId: SEOYEON, ...outside });
    const twins = makeDirectory([seoyeon, doyun, hers, second, his]);
    expect([hers, second, his].map((agent) => agentNameParts(twins, agent).handle)).toEqual(["@seoyeon-muse · 이서연", "@seoyeon-muse-2 · 이서연", "박도윤"]);
    const namesake = makeDirectory([seoyeon, { ...doyun, displayName: "이서연" }, hers, his]);
    expect(agentNameParts(namesake, his).handle).toBe("@doyun-muse · 이서연");
  });

  it("주인이 없는 것이 이름만 같으면 지금처럼 핸들이다", () => {
    const team = row({ id: "a-team", ownerHumanId: SEOYEON, handle: "team-muse", ...teamRun });
    const mixed = makeDirectory([seoyeon, hers, team]);
    expect([hers, team].map((agent) => agentNameParts(mixed, agent).handle)).toEqual(["이서연", "@team-muse"]);
  });

  it("에이전트 추가의 목록이 주인을 싣고, 코메토의 줄은 비어 있다", () => {
    const dm = { id: "dm", workspaceId: "w", kind: "dm", muted: false, memberIds: [SEOYEON, DOYUN, "a-hers"] } as unknown as Channel;
    expect(dmAgentPicks(dm, directory, SEOYEON).map((pick) => [pick.member.id, pick.state, pick.handle])).toEqual([
      ["a-hers", "here", "이서연"],
      ["a-his", "open", "박도윤"],
      ["a-cometto", "open", null],
      ["a-intern", "open", null],
    ]);
  });

  it("@ 목록의 줄은 주인으로 시작한다. 팀의 것에는 붙지 않는다", () => {
    expect(mentionAnnotation(ko, hers, SEOYEON, directory)?.line).toBe("이서연 · 외부 서비스 · 팀원 누구나");
    expect(mentionAnnotation(ko, his, SEOYEON, directory)?.lineStatusFirst).toBe("박도윤 · 외부 서비스 · 팀원 누구나");
    expect(mentionAnnotation(ko, cometto, SEOYEON, directory)?.line).toBe("팀 API 키 · 팀원 누구나");
  });

  it("쓰는 AI를 모르는 옛 서버에서도 주인은 말하고, 이미 누구의 것인지 말하는 구독의 줄은 되풀이하지 않는다", () => {
    expect(mentionAnnotation(ko, row({ id: "o", ownerHumanId: DOYUN }), SEOYEON, directory)).toMatchObject({ line: "박도윤", badge: null, locked: false });
    const sub = row({ id: "s", ownerHumanId: DOYUN, owner: { id: DOYUN, displayName: "박도윤" }, brain: "subscription", callableBy: "owner_only" });
    expect(mentionAnnotation(ko, sub, SEOYEON, directory)?.line).toBe(mentionAnnotation(ko, sub, SEOYEON)?.line);
  });
});

describe("「○○ · 나만」 이름표 판정 (ADR-0162 증보 18, #8092)", () => {
  const personal = (over: Partial<RosterMember> = {}) =>
    row({
      id: "a-personal",
      handle: "seoyeon-muse",
      ownerHumanId: SEOYEON,
      brain: "external",
      executionPlace: "external_connection",
      classification: "personal",
      classificationStatus: "classified",
      callableBy: "owner_only",
      ...over,
    });

  it.each([
    ["개인 · 주인", personal(), SEOYEON, "이서연 · 나만"],
    ["개인 · 남", personal(), DOYUN, "이서연"],
    ["개인 · 옛 서버 callableBy=everyone", personal({ callableBy: "everyone" }), SEOYEON, "이서연 · 나만"],
    ["개인 · 옛 서버 callableBy=everyone · 남", personal({ callableBy: "everyone" }), DOYUN, "이서연"],
    ["팀 · callableBy=owner_only는 믿지 않음", personal({ classification: "team", callableBy: "owner_only" }), SEOYEON, "이서연"],
    ["classification 없음 · callableBy=owner_only는 믿지 않음", personal({ classification: undefined, callableBy: "owner_only" }), SEOYEON, "이서연"],
    ["분류 미확정(pending)", personal({ classificationStatus: "pending" }), SEOYEON, "이서연"],
    ["코메토", cometto, SEOYEON, null],
  ] as const)("%s → %s", (_label, target, viewer, expected) => {
    expect(agentOwnerBadge(target, directory, viewer, "나만")).toBe(expected);
  });

  it("isPersonalClassifiedAgent는 classification으로만 가르고 callableBy는 무시한다", () => {
    expect(isPersonalClassifiedAgent(personal({ callableBy: "everyone" }))).toBe(true);
    expect(isPersonalClassifiedAgent(personal({ classification: "team", callableBy: "owner_only" }))).toBe(false);
    expect(isPersonalClassifiedAgent(personal({ classification: undefined, callableBy: "owner_only" }))).toBe(false);
    expect(isPersonalClassifiedAgent(personal({ classificationStatus: "pending" }))).toBe(false);
  });

  it("남의 「나만」만 부를 수 없는 것으로 본다. 주인을 모르면 그렇다고 하지 않는다", () => {
    expect(isOthersPersonalAgent(personal(), DOYUN)).toBe(true);
    expect(isOthersPersonalAgent(personal(), SEOYEON)).toBe(false);
    expect(isOthersPersonalAgent(personal({ classification: "team" }), DOYUN)).toBe(false);
    expect(isOthersPersonalAgent(personal({ ownerHumanId: undefined, owner: undefined }), DOYUN)).toBe(false);
    expect(isOthersPersonalAgent(personal(), null)).toBe(false);
  });

  it("고르는 자리와 @ 목록도 주인에게는 「이서연 · 나만」, 남에게는 「이서연」이고 팀원 누구나로 덮어쓰지 않는다", () => {
    const ownPersonal = personal({ callableBy: "everyone" });
    const dir = makeDirectory([seoyeon, doyun, ownPersonal]);
    expect(agentNameParts(dir, ownPersonal, { viewerId: SEOYEON, onlyMeLabel: "나만" })).toEqual({ name: "뮤즈", handle: "이서연 · 나만" });
    expect(agentNameParts(dir, ownPersonal, { viewerId: DOYUN, onlyMeLabel: "나만" })).toEqual({ name: "뮤즈", handle: "이서연" });
    expect(mentionAnnotation(ko, ownPersonal, SEOYEON, dir)?.line).toBe("이서연 · 나만 · 외부 서비스");
    expect(mentionAnnotation(ko, ownPersonal, DOYUN, dir)?.line).toBe("이서연 님만 · 외부 서비스");
  });
});
