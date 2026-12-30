import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import type { RosterMember } from "../../lib/api";
import { createMessageCopy } from "../../testkit/i18n";
import type { HostedAgentConnection } from "./model";
import { myAssistant } from "./myAssistant";

const ME = "00000000-0000-7000-8000-000000000101", OTHER = "00000000-0000-7000-8000-000000000102";
const formatMessage = createMessageCopy({ messageLocale: "ko-KR", catalog });

const muse = (over: Partial<RosterMember> = {}) => ({
  id: "00000000-0000-7000-8000-0000000000e1", workspaceId: "ws", kind: "agent", status: "active", role: "member", displayName: "이서연의 뮤즈",
  handle: "seoyeon-muse", ownerHumanId: ME, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
}) as RosterMember;
const connection = {
  id: "c1", agentMemberId: muse().id, inviteId: "i1", status: "active", authMode: "static_bearer", audience: "/v1/mcp/agent-port",
  approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1,
} satisfies HostedAgentConnection;
const ask = (members: RosterMember[], connections: HostedAgentConnection[] | null) =>
  myAssistant("muse", { members, connections, viewerId: ME, formatMessage, nowMs: 2 });

// 자리마다의 말은 personalAssistants.test.ts와 브라우저 시험이 본다. 여기는 「없다」와 「모른다」를 가르는 것만 본다.
describe("내 비서가 있나 (#8092)", () => {
  it("연결을 못 읽었으면, 명부에 내 것이 있을 때만 「모른다」이다. 있을지도 모르는 것을 또 데려오라고 하지 않는다", () => {
    expect(ask([muse()], null)).toBe("unknown");
    expect(ask([muse({ ownerHumanId: OTHER })], null)).toBeNull();
    expect(ask([], null)).toBeNull();
  });

  it("읽었으면 그 연결과 멤버를 준다. 명부에 없는 연결은 셈하지 않는다", () => {
    expect(ask([muse()], [connection])).toEqual({ member: muse(), connection, stage: "in" });
    expect(ask([], [connection])).toBeNull();
    expect(ask([muse()], [])).toBeNull();
  });
});
