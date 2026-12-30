import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import { agentBrandFace, avatarIdentity, verifiedAgentBrand } from "./avatar";

// 에이전트 얼굴의 공식 표시 (#8170): 서버가 확인한 사실에만 붙고, 이름 · 핸들에는 붙지 않는다.

function agent(over: Record<string, unknown> = {}): RosterMember {
  return {
    id: "a1", workspaceId: "w", kind: "agent", status: "active", displayName: "도담", handle: "dodam",
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
  } as RosterMember;
}
const HERMES = { executionPlace: "same_server", authLocation: "hermes" };
const personal = (harness: string) => ({ personalAgent: { label: "내 것", ownerId: "o", harness, enabled: true } });

describe("verifiedAgentBrand", () => {
  it("뮤즈라는 이름은 얼굴의 근거가 아니다", () => {
    const named = agent({ displayName: "뮤즈", handle: "muse", detectedClientName: "muse" });
    expect(agentBrandFace(named, avatarIdentity(named))).toBeNull();
    expect(avatarIdentity(named).fallback).toEqual({ kind: "initial", text: "뮤" });
    expect(verifiedAgentBrand(agent({ product: "unknown" }))).toBeNull();
  });

  it.each(["muse", "dots", "grokbot", "pickle", "hermes"])("별칭을 지어도 %s 얼굴이고 사진이 먼저다", (product) => {
    const alias = agent({ displayName: "쥬쥬", product });
    expect(agentBrandFace(alias, avatarIdentity(alias))).toBe(product);
    const photo = agent({ ...alias, avatarUrl: "/v1/workspaces/w/members/a1/avatar/content?v=1" });
    expect(agentBrandFace(photo, avatarIdentity(photo))).toBeNull();
  });

  it("이름과 핸들만 Hermes · Claude인 에이전트에는 붙지 않는다", () => {
    expect(verifiedAgentBrand(agent({ displayName: "Hermes", handle: "hermes" }))).toBeNull();
    expect(verifiedAgentBrand(agent({ displayName: "Claude Code", handle: "claude" }))).toBeNull();
  });

  it("같은 서버의 Hermes는 서버가 두 사실을 모두 말할 때만이다", () => {
    expect(verifiedAgentBrand(agent(HERMES))).toBe("hermes");
    expect(verifiedAgentBrand(agent({ executionPlace: "same_server" }))).toBeNull();
    expect(verifiedAgentBrand(agent({ ...HERMES, executionPlace: "external_connection" }))).toBeNull();
  });

  it("Claude Code로 도는 개인 에이전트만 Claude 표식이고, 글자 없는 표식이 없는 Codex는 이니셜이다", () => {
    expect(verifiedAgentBrand(agent(personal("claude_code")))).toBe("claude");
    expect(verifiedAgentBrand(agent(personal("codex")))).toBeNull();
  });

  it("코메토와 사람은 그대로다", () => {
    expect(verifiedAgentBrand(agent({ ...HERMES, defaultIdentity: true }))).toBeNull();
    expect(verifiedAgentBrand(agent({ ...HERMES, kind: "human" }))).toBeNull();
  });

  it("사람이 올린 사진이 먼저다(받는 중 포함)", () => {
    const photo = agent({ ...HERMES, avatarUrl: "data:image/png;base64,AA" });
    expect(agentBrandFace(photo, avatarIdentity(photo))).toBeNull();
    expect(agentBrandFace(agent(HERMES), { imageUrl: null, contentPath: "/v1/x/avatar" })).toBeNull();
    expect(agentBrandFace(agent(HERMES), avatarIdentity(agent(HERMES)))).toBe("hermes");
  });
});
