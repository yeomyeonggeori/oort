import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import type { HostedAgentConnection } from "./model";
import {
  PERSONAL_ASSISTANTS,
  PERSONAL_ASSISTANTS_COPY,
  personalAssistantRows,
  soonPersonalAssistants,
} from "./personalAssistants";

const AGENT = "00000000-0000-7000-8000-0000000000a1";
const WS = "00000000-0000-7000-8000-000000000001";

function connection(over: Partial<HostedAgentConnection> = {}): HostedAgentConnection {
  return {
    id: "00000000-0000-7000-8000-0000000000c1",
    agentMemberId: AGENT,
    status: "pairing_pending",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1,
    updatedAtMs: 1,
    ...over,
  };
}

function grok(over: Partial<RosterMember> = {}): RosterMember {
  return {
    id: AGENT,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "그록봇",
    handle: "grokbot",
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 1,
    ...over,
  } as RosterMember;
}

const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";
const rowsOf = (input: Pick<Parameters<typeof personalAssistantRows>[0], "members" | "connections">) =>
  personalAssistantRows({ viewerId: ME, grokSeed: { displayName: "이서연의 그록봇", handle: "seoyeon-grokbot", number: 1 }, ...input });

const row = (id: string, rows: ReturnType<typeof personalAssistantRows>) => {
  const found = rows.find((item) => item.entry.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

describe("개인 비서 목록 행 모델", () => {
  it("카탈로그 순서는 그록봇, dots, Muse이고 이름은 이니셜 마크만 쓴다", () => {
    expect(PERSONAL_ASSISTANTS.map((entry) => entry.id)).toEqual(["grok", "dots", "muse"]);
    for (const entry of PERSONAL_ASSISTANTS) {
      expect(entry.mark.length).toBe(1);
    }
  });

  it("제공사는 레포에 근거가 있는 줄에만 채운다 (Muse만, 그록봇·dots는 비움)", () => {
    const provider = Object.fromEntries(
      PERSONAL_ASSISTANTS.map((entry) => [entry.id, entry.provider ?? null])
    );
    expect(provider).toEqual({ grok: null, dots: null, muse: "Meta" });
  });

  it("연결이 없으면 「연결 안 됨」과 주 행동 「연결」 하나, 이름이 비어 있으면 자동 발급", () => {
    const rows = rowsOf({ members: [], connections: [] });
    const grokRow = row("grok", rows);
    expect(grokRow.badge.text).toBe(PERSONAL_ASSISTANTS_COPY.notConnectedBadge);
    expect(grokRow.action?.kind).toBe("connect");
    expect(grokRow.action?.launch).toMatchObject({
      presetId: "grok",
      displayName: "이서연의 그록봇",
      handle: "seoyeon-grokbot",
      seedNumber: 1,
      autoAdvance: "create",
    });
  });

  it("남이 데려온 그록봇은 이 줄의 상태가 아니다: 「연결 안 됨」이고 내 것을 데려올 수 있다 (#8092)", () => {
    const rows = rowsOf({ members: [grok({ ownerHumanId: OTHER })], connections: [connection({ status: "active" })] });
    expect(row("grok", rows).badge.text).toBe(PERSONAL_ASSISTANTS_COPY.notConnectedBadge);
    expect(row("grok", rows).action?.launch).toMatchObject({ handle: "seoyeon-grokbot", autoAdvance: "create" });
  });

  it("내가 데려온 것은 주인의 이름이 붙었어도 「연결됨」 쪽이다 (#8092)", () => {
    const mine = grok({ ownerHumanId: ME, displayName: "이서연의 그록봇", handle: "seoyeon-grokbot-2" });
    expect(row("grok", rowsOf({ members: [mine], connections: [connection({ status: "active" })] })).action?.kind).toBe("manage");
    expect(row("grok", rowsOf({ members: [mine], connections: [connection({ status: "expired" })] })).action?.launch).toMatchObject({
      displayName: "이서연의 그록봇",
      handle: "seoyeon-grokbot-2",
    });
  });

  it("상태마다 행동이 정확히 하나이거나 없다", () => {
    const cases: Array<[Partial<HostedAgentConnection>, string | null]> = [
      [{ status: "pairing_pending" }, "regenerate"],
      [{ status: "expired" }, "regenerate"],
      [{ status: "detected" }, "approve"],
      [{ status: "detected", activeCredentialId: "cred" }, "resume"],
      [{ status: "active" }, "manage"],
      [{ status: "cleanup_pending" }, null],
    ];
    for (const [over, kind] of cases) {
      const rows = rowsOf({
        members: [grok()],
        connections: [connection(over)],
      });
      const action = row("grok", rows).action;
      expect(action?.kind ?? null).toBe(kind);
      if (action && action.kind !== "manage") {
        expect(action.launch?.connectionId).toBe("00000000-0000-7000-8000-0000000000c1");
      }
    }
  });

  it("활성 행의 배지는 생존 라벨을 그리라는 표지이고 연결 상태 낱말로 말하지 않는다", () => {
    const rows = rowsOf({
      members: [grok()],
      connections: [connection({ status: "active" })],
    });
    expect(row("grok", rows).badge).toMatchObject({ kind: "liveness", agentMemberId: AGENT });
  });

  it("해제 완료된 연결은 새 연결을 권한다", () => {
    const rows = rowsOf({
      members: [grok()],
      connections: [connection({ status: "disconnected" })],
    });
    expect(row("grok", rows).action?.kind).toBe("connect");
  });

  it("dots와 Muse는 「곧」이고 행동이 없다", () => {
    const rows = rowsOf({ members: [], connections: [] });
    for (const id of ["dots", "muse"]) {
      expect(row(id, rows).badge.text).toBe("곧");
      expect(row(id, rows).action).toBeNull();
    }
    expect(soonPersonalAssistants().map((entry) => entry.id)).toEqual(["dots", "muse"]);
  });

  it("연결 목록을 못 읽었으면 연결 안 됨으로 단정하지 않고 행동도 세우지 않는다", () => {
    const rows = rowsOf({ members: [], connections: null });
    expect(row("grok", rows).action).toBeNull();
    expect(row("grok", rows).badge.text).toBe("");
  });
});
