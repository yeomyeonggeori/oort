import { describe, expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import type { HostedAgentConnection } from "./model";
import {
  GROK_HOSTED_AGENT_ID,
  HOSTED_AGENT_SIGNATURES,
  INSTALL_ONLY_TOOL_IDS,
  LOCAL_HARNESS_IDS,
  LOCAL_TOOL_IDS,
  LOCAL_TOOL_NAME,
  hostedAgentDetected,
  hostedAgentFound,
  hostedAgentSignature,
  hostedPresetIdForMember,
  isAuthCheckedToolId,
  matchHostedAgentMember,
  normalizeLocalHarnessProbes,
  normalizeLocalToolProbes,
  planHostedInvite,
  type HostedAgentProbe,
} from "./detect";

const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const WS = "00000000-0000-7000-8000-000000000001";

function probe(
  overrides: Partial<HostedAgentProbe> = {}
): HostedAgentProbe {
  return {
    id: GROK_HOSTED_AGENT_ID,
    bundlePresent: true,
    processRunning: false,
    ...overrides,
  };
}

function connection(
  overrides: Partial<HostedAgentConnection> = {}
): HostedAgentConnection {
  return {
    id: CONNECTION,
    agentMemberId: AGENT,
    status: "pairing_pending",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function member(overrides: Partial<RosterMember> = {}): RosterMember {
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
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("이 맥에서 찾는 비서는 뮤즈 · 닷츠 · 그록봇 셋이다", () => {
  it("차례와 시그니처, 핸들과 회사를 고정한다", () => {
    expect(
      HOSTED_AGENT_SIGNATURES.map(({ id, identity, company, bundlePaths, bundleIds, processNames }) => ({
        id, handle: identity.handle, company, bundlePaths, bundleIds, processNames,
      }))
    ).toEqual([
      { id: "muse", handle: "muse", company: "Meta", bundlePaths: [], bundleIds: ["com.meta.endo"], processNames: ["Muse"] },
      { id: "dots", handle: "dots", company: "OpenAI", bundlePaths: [], bundleIds: ["com.openai.codex"], processNames: ["ChatGPT"] },
      {
        id: "grok",
        handle: "grokbot",
        company: undefined,
        bundlePaths: ["/Applications/Grok Bot.app"],
        bundleIds: ["com.anysphere.sand"],
        processNames: ["Grok Bot"],
      },
    ]);
    for (const row of HOSTED_AGENT_SIGNATURES) expect(row.identity.handle).toMatch(/^[a-z0-9_-]+$/);
    expect(hostedAgentSignature(GROK_HOSTED_AGENT_ID)?.identity.displayName).toBe("그록봇");
  });

  it("목록 행 정체성에서 grok preset 을 고른다", () => {
    expect(hostedPresetIdForMember({ handle: "grokbot", displayName: "그록봇" })).toBe(
      "grok"
    );
    expect(hostedPresetIdForMember({ handle: "intern", displayName: "김인턴" })).toBe(
      "generic"
    );
    expect(hostedPresetIdForMember(null)).toBe("generic");
  });

  it("초대 문장은 패킷의 원클릭 질문이고 엠대시·과장어가 없다", () => {
    const grok = hostedAgentSignature(GROK_HOSTED_AGENT_ID);
    expect(grok?.invite?.prompt).toBe("그록봇을 팀에 초대할까요?");
    expect(grok?.invite?.actionLabel).toBe("팀에 초대하기");
    const copy = HOSTED_AGENT_SIGNATURES.flatMap((row) => [
      ...Object.values(row.invite ?? {}),
      row.identity.displayName,
    ]).join("\n");
    expect(copy).not.toMatch(/[—–]/);
    expect(copy).not.toMatch(/seamless|effortless|unleash|elevate|원활한|손쉽게|매끄러운/);
  });
});

describe("감지는 수동적 시그니처만 본다", () => {
  it("번들 또는 프로세스 중 하나면 감지다", () => {
    expect(
      hostedAgentDetected(probe({ bundlePresent: true, processRunning: false }))
    ).toBe(true);
    expect(
      hostedAgentDetected(probe({ bundlePresent: false, processRunning: true }))
    ).toBe(true);
    expect(
      hostedAgentDetected(probe({ bundlePresent: false, processRunning: false }))
    ).toBe(false);
  });

  it("찾았는지는 그 비서의 줄로만 답한다: 다른 비서를 찾은 것은 답이 아니다", () => {
    const muse = probe({ id: "muse" });
    expect(hostedAgentFound([muse], "muse")).toBe(true);
    expect(hostedAgentFound([muse], "grok")).toBe(false);
    expect(hostedAgentFound([muse, probe({ bundlePresent: false })], "grok")).toBe(false);
    expect(hostedAgentFound([muse, probe()], "grok")).toBe(true);
    expect(hostedAgentFound([], "grok")).toBe(false);
  });

  it("시그니처 표는 경로·번들 id·프로세스 이름만 들고 포트를 들지 않는다", () => {
    for (const row of HOSTED_AGENT_SIGNATURES) {
      const blob = JSON.stringify(row);
      expect(blob).not.toMatch(/9222|chrome-debugging|\/json\/version/i);
      expect(row.bundlePaths.join("\n")).not.toMatch(/localhost/);
    }
  });
});

describe("명부 매칭", () => {
  it("핸들이 이름보다 앞선다", () => {
    const rows = [
      member({ id: "a1", displayName: "그록봇", handle: "other" }),
      member({ id: "a2", displayName: "다른 이름", handle: "grokbot" }),
    ];
    expect(matchHostedAgentMember(rows, { displayName: "그록봇", handle: "grokbot" })?.id).toBe(
      "a2"
    );
  });

  it("삭제·정지 멤버와 사람은 고르지 않는다", () => {
    expect(
      matchHostedAgentMember(
        [member({ status: "deleted" })],
        { displayName: "그록봇", handle: "grokbot" }
      )
    ).toBeNull();
    expect(
      matchHostedAgentMember(
        [member({ kind: "human" })],
        { displayName: "그록봇", handle: "grokbot" }
      )
    ).toBeNull();
  });
});

describe("초대 계획은 미설치에서 침묵하고 활성 연결을 다시 만들지 않는다", () => {
  it("프로브가 없거나 둘 다 거짓이면 그리지 않는다", () => {
    expect(
      planHostedInvite({ probes: [], members: [], connections: [] })
    ).toBeNull();
    expect(
      planHostedInvite({
        probes: [probe({ bundlePresent: false, processRunning: false })],
        members: [],
        connections: [],
      })
    ).toBeNull();
  });

  it("뮤즈나 닷츠만 찾은 맥에는 그록봇도, 그 둘도 이 자리에서 권하지 않는다", () => {
    for (const id of ["muse", "dots"]) {
      const probes = [probe({ id }), probe({ bundlePresent: false })];
      expect(planHostedInvite({ probes, members: [], connections: [] })).toBeNull();
      expect(planHostedInvite({ probes, members: [], connections: [], signatureId: id })).toBeNull();
    }
  });

  it("감지됐고 연결이 없으면 원클릭 초대다", () => {
    const plan = planHostedInvite({
      probes: [probe()],
      members: [],
      connections: [],
    });
    expect(plan).toMatchObject({
      kind: "invite",
      autoAdvance: "create",
      handle: "grokbot",
      prompt: "그록봇을 팀에 초대할까요?",
    });
    expect(plan?.connectionId).toBeUndefined();
  });

  it("핸들이 이미 쓰이면 만들기를 자동으로 밟지 않는다", () => {
    const asExistingAgent = planHostedInvite({
      probes: [probe()],
      members: [member()],
      connections: [],
    });
    expect(asExistingAgent).toMatchObject({ kind: "invite" });
    expect(asExistingAgent?.autoAdvance).toBeUndefined();

    const asHumanHandle = planHostedInvite({
      probes: [probe()],
      members: [
        member({
          id: "human-1",
          kind: "human",
          displayName: "사람",
          handle: "grokbot",
        }),
      ],
      connections: [],
    });
    expect(asHumanHandle).toMatchObject({ kind: "invite" });
    expect(asHumanHandle?.autoAdvance).toBeUndefined();
  });

  it("재발급 가능한 연결이면 복구 경로다", () => {
    for (const status of ["pairing_pending", "detected", "expired"] as const) {
      const plan = planHostedInvite({
        probes: [probe()],
        members: [member()],
        connections: [connection({ status })],
      });
      expect(plan).toMatchObject({
        kind: "recover",
        autoAdvance: "regenerate",
        connectionId: CONNECTION,
        actionLabel: "연결 값 다시 발급",
      });
    }
  });

  it("활성·해제 계열은 초대 UI 를 그리지 않는다", () => {
    for (const status of ["active", "cleanup_pending", "disconnected"] as const) {
      expect(
        planHostedInvite({
          probes: [probe()],
          members: [member()],
          connections: [connection({ status })],
        })
      ).toBeNull();
    }
  });
});

describe("로컬 하네스 감지 (#2813)", () => {
  it("id 는 셸 STATUS_COMMANDS 와 같은 claude·codex 둘이다", () => {
    expect(LOCAL_HARNESS_IDS).toEqual(["claude", "codex"]);
  });

  it("셸 응답을 허용목록 순서로 옮긴다", () => {
    expect(
      normalizeLocalHarnessProbes([
        { id: "codex", installed: true, auth: "needs_login" },
        { id: "claude", installed: true, auth: "logged_in" },
      ])
    ).toEqual([
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "needs_login" },
    ]);
  });

  it("브라우저·실패는 둘 다 미설치·unknown 이다", () => {
    const none = [
      { id: "claude", installed: false, auth: "unknown" },
      { id: "codex", installed: false, auth: "unknown" },
    ];
    expect(normalizeLocalHarnessProbes([])).toEqual(none);
    expect(normalizeLocalHarnessProbes(null)).toEqual(none);
    expect(normalizeLocalHarnessProbes("oops")).toEqual(none);
  });

  it("모르는 id·필드·auth 는 통과하지 않는다", () => {
    const out = normalizeLocalHarnessProbes([
      { id: "grok", installed: true, auth: "logged_in" },
      {
        id: "claude",
        installed: true,
        auth: "expired",
        path: "/opt/homebrew/bin/claude",
        detail: "sk-ant-oat01-FAKE",
      },
      { id: "codex", installed: false, auth: "logged_in" },
    ]);
    expect(out).toEqual([
      { id: "claude", installed: true, auth: "unknown" },
      { id: "codex", installed: false, auth: "unknown" },
    ]);
    expect(JSON.stringify(out)).not.toContain("sk-ant");
    expect(JSON.stringify(out)).not.toContain("/opt/homebrew");
  });
});

describe("내 도구 4종 감지 (#6494)", () => {
  it("로그인 검사 2종 + 설치 전용 2종 = 정확히 4종 순서다", () => {
    expect(LOCAL_HARNESS_IDS).toEqual(["claude", "codex"]);
    expect(INSTALL_ONLY_TOOL_IDS).toEqual(["grok", "antigravity"]);
    expect(LOCAL_TOOL_IDS).toEqual(["claude", "codex", "grok", "antigravity"]);
    expect(isAuthCheckedToolId("claude")).toBe(true);
    expect(isAuthCheckedToolId("codex")).toBe(true);
    expect(isAuthCheckedToolId("grok")).toBe(false);
    expect(isAuthCheckedToolId("antigravity")).toBe(false);
  });

  it("도구 이름 한 표는 식별자 넷과 같은 순서 · 같은 글자다(ADR-0228 증보 A4)", () => {
    expect(Object.entries(LOCAL_TOOL_NAME)).toEqual([
      ["claude", "Claude Code"],
      ["codex", "Codex CLI"],
      ["grok", "Grok Build"],
      ["antigravity", "Antigravity"],
    ]);
    expect(Object.keys(LOCAL_TOOL_NAME)).toEqual([...LOCAL_TOOL_IDS]);
  });

  it("옛 식별자 gemini 줄이 와도 받지 않고 Antigravity는 설치 안 됨이다(증보 A3 · A7 옛 값)", () => {
    const out = normalizeLocalToolProbes([
      { id: "gemini", installed: true, auth: "logged_in" },
      { id: "claude", installed: true, auth: "logged_in" },
    ]);
    expect(out.map((row) => row.id)).toEqual(["claude", "codex", "grok", "antigravity"]);
    expect(out[3]).toEqual({ id: "antigravity", installed: false, auth: "unknown" });
    expect(JSON.stringify(out)).not.toContain("gemini");
    // 양성 대조: 새 식별자는 받는다.
    expect(normalizeLocalToolProbes([{ id: "antigravity", installed: true, auth: "logged_in" }])[3]).toEqual({
      id: "antigravity",
      installed: true,
      auth: "unknown",
    });
  });

  it("셸 응답을 허용목록 순서 네 줄로 고치고 설치 전용 둘은 auth를 무조건 unknown으로 고정한다", () => {
    const out = normalizeLocalToolProbes([
      { id: "antigravity", installed: true, auth: "logged_in", version: "0.9.1" },
      { id: "grok", installed: true, auth: "needs_login", path: "/opt/homebrew/bin/grok" },
      { id: "codex", installed: true, auth: "needs_login", email: "user@example.test" },
      { id: "claude", installed: true, auth: "logged_in", output: "sk-ant-FAKE" },
      { id: "opencode", installed: true, auth: "logged_in" },
    ]);
    expect(out).toEqual([
      { id: "claude", installed: true, auth: "logged_in" },
      { id: "codex", installed: true, auth: "needs_login" },
      { id: "grok", installed: true, auth: "unknown" },
      { id: "antigravity", installed: true, auth: "unknown" },
    ]);
    for (const row of out) {
      expect(Object.keys(row).sort()).toEqual(["auth", "id", "installed"]);
    }
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("/opt/homebrew");
    expect(serialized).not.toContain("0.9.1");
    expect(serialized).not.toContain("user@example.test");
    expect(serialized).not.toContain("sk-ant-FAKE");
    expect(serialized).not.toContain("opencode");
  });

  it("브라우저·실패는 네 줄 모두 미설치·unknown이다", () => {
    const none = [
      { id: "claude", installed: false, auth: "unknown" },
      { id: "codex", installed: false, auth: "unknown" },
      { id: "grok", installed: false, auth: "unknown" },
      { id: "antigravity", installed: false, auth: "unknown" },
    ];
    expect(normalizeLocalToolProbes([])).toEqual(none);
    expect(normalizeLocalToolProbes(null)).toEqual(none);
    expect(normalizeLocalToolProbes("oops")).toEqual(none);
  });
});
