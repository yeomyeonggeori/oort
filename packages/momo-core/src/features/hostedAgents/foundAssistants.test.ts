import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, type LocaleService } from "../../i18n";
import type { RosterMember } from "../../lib/api";
import type { HostedAgentId, HostedAgentProbe } from "./detect";
import { foundAssistants, type AssistantSpace } from "./foundAssistants";
import type { HostedAgentConnection } from "./model";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";

let ko: LocaleService["formatMessage"];
let en: LocaleService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
  en = createMessageService({ messageLocale: "en-US", catalog: await loadMessageCatalog("en-US") }).formatMessage;
});

/** 셸은 늘 세 줄을 준다. 이름을 적은 것만 찾은 것이다. 차례는 일부러 거꾸로. */
function mac(...found: HostedAgentId[]): HostedAgentProbe[] {
  return (["grok", "dots", "muse"] as const).map((id) => ({ id, bundlePresent: found.includes(id), processRunning: false }));
}

function member(over: Partial<RosterMember> = {}): RosterMember {
  return {
    id: AGENT, workspaceId: "w", kind: "agent", status: "active", displayName: "뮤즈", handle: "muse",
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
  };
}

function connection(over: Partial<HostedAgentConnection> = {}): HostedAgentConnection {
  return {
    id: "c1", agentMemberId: AGENT.toUpperCase(), status: "active", authMode: "static_bearer", audience: "/v1/mcp/agent-port",
    approvedChannelIds: [], approvedScopes: [], createdAtMs: NOW - 90 * MINUTE, updatedAtMs: NOW - MINUTE, ...over,
  };
}

const found = (probes: HostedAgentProbe[], space?: Partial<AssistantSpace>) =>
  foundAssistants({
    probes,
    formatMessage: ko,
    ...(space ? { space: { viewerId: ME, members: [], connections: [], nowMs: NOW, ...space } } : {}),
  });
/** 지금 데려올 수 있는 것. 이미 데려온 것(「연결됨」)은 뺀다. */
const ids = (probes: HostedAgentProbe[], space?: Partial<AssistantSpace>) =>
  found(probes, space).filter((row) => row.connected === null).map((row) => row.id);

describe("찾은 비서들 (#8092)", () => {
  it.each([
    ["뮤즈만", ["muse"]],
    ["닷츠만", ["dots"]],
    ["그록봇만", ["grok"]],
    ["셋 다", ["muse", "dots", "grok"]],
    ["없음", []],
  ] as [string, HostedAgentId[]][])("%s: 찾은 것만, 뮤즈 → 닷츠 → 그록봇 차례로", (_name, seen) => {
    expect(ids(mac(...seen))).toEqual(seen);
    expect(ids(mac(...seen), {})).toEqual(seen);
  });

  it("켜져 있는 것만 보여도 찾은 것이고, 모르는 id는 버린다", () => {
    expect(ids([
      { id: "dots", bundlePresent: false, processRunning: true },
      { id: "pickle", bundlePresent: true, processRunning: true },
    ])).toEqual(["dots"]);
  });

  it("이름 · 회사 · 앱 이름은 고른 언어로 나온다", () => {
    expect(foundAssistants({ probes: mac("muse", "dots", "grok"), formatMessage: ko })).toEqual([
      { id: "muse", name: "뮤즈", company: "Meta", app: "뮤즈", connected: null },
      { id: "dots", name: "닷츠", company: "OpenAI", app: "ChatGPT 앱", connected: null },
      { id: "grok", name: "그록봇", app: "그록봇", connected: null },
    ]);
    expect(foundAssistants({ probes: mac("dots"), formatMessage: en })).toEqual([
      { id: "dots", name: "Dots", company: "OpenAI", app: "ChatGPT app", connected: null },
    ]);
  });
});

describe("저마다 제 비서를 데려온다 (#8092)", () => {
  const all = mac("muse", "dots", "grok");
  const theirs = member({ id: "theirs", ownerHumanId: OTHER, displayName: "박도윤의 뮤즈", handle: "doyun-muse" });
  const mine = member({ ownerHumanId: ME, displayName: "이서연의 뮤즈", handle: "seoyeon-muse" });
  const state = (space: Partial<AssistantSpace>) => found(all, space).map((row) => [row.id, row.connected?.handle ?? null]);

  it("남이 데려온 뮤즈가 있어도 내 뮤즈는 데려올 수 있다", () => {
    const active = connection({ agentMemberId: "theirs" });
    expect(state({ members: [theirs], connections: [active] })).toEqual([["muse", null], ["dots", null], ["grok", null]]);
    // 남의 연결은 안 보일 수도 있다.
    expect(state({ members: [theirs], connections: [] })).toEqual([["muse", null], ["dots", null], ["grok", null]]);
  });

  it("내가 데려왔으면 그 뮤즈가 「연결됨」이다", () => {
    const connections = [connection({ agentMemberId: "theirs" }), connection({ id: "c2" })];
    expect(state({ members: [theirs, mine], connections })).toEqual([["muse", "seoyeon-muse"], ["dots", null], ["grok", null]]);
  });

  it("내가 데려오는 중이면 두 말을 다 하지 않는다", () => {
    const connections = [connection({ status: "pairing_pending", inviteId: "i1" })];
    expect(state({ members: [theirs, mine], connections })).toEqual([["dots", null], ["grok", null]]);
  });
});

describe("이미 있거나 데려오는 중인 비서는 다시 권하지 않는다", () => {
  const all = mac("muse", "dots", "grok");

  it.each([
    ["들어와 있음", { status: "active" }],
    ["접속해서 승인을 기다림", { status: "detected", updatedAtMs: NOW - 600 * MINUTE }],
    ["초대한 지 59분", { status: "pairing_pending", inviteId: "i1", updatedAtMs: NOW - 59 * MINUTE }],
    ["코드를 쓴 지 9분", { status: "detected", inviteId: "i1", updatedAtMs: NOW - 9 * MINUTE }],
    ["연결 값을 낸 지 14분", { status: "pairing_pending", updatedAtMs: NOW - 14 * MINUTE }],
    ["승인 시한이 아직 남음", { status: "pairing_pending", authMode: "oauth", authorizationExpiresAtMs: NOW + 1, updatedAtMs: NOW - 60 * MINUTE }],
  ] as [string, Partial<HostedAgentConnection>][])("%s: 뺀다", (_name, over) => {
    expect(ids(all, { members: [member()], connections: [connection(over)] })).toEqual(["dots", "grok"]);
  });

  it.each([
    ["해제됨", { status: "disconnected" }],
    ["정리 중", { status: "cleanup_pending" }],
    ["만료됨", { status: "expired" }],
    // 서버는 시한이 지난 초대를 다음 일이 있을 때에야 닫는다.
    ["답 없이 1시간이 지난 초대", { status: "pairing_pending", inviteId: "i1", updatedAtMs: NOW - 60 * MINUTE }],
    ["코드만 쓰고 10분 안에 접속하지 않음", { status: "detected", inviteId: "i1", updatedAtMs: NOW - 10 * MINUTE }],
    ["답 없이 15분이 지난 연결 값", { status: "pairing_pending", updatedAtMs: NOW - 15 * MINUTE }],
    ["승인 시한이 지남", { status: "pairing_pending", authMode: "oauth", authorizationExpiresAtMs: NOW }],
  ] as [string, Partial<HostedAgentConnection>][])("%s: 다시 데려올 수 있다", (_name, over) => {
    expect(ids(all, { members: [member()], connections: [connection(over)] })).toEqual(["muse", "dots", "grok"]);
  });

  it("끊은 연결 곁에 살아 있는 연결이 있으면 뺀다", () => {
    const connections = [connection({ status: "disconnected" }), connection({ id: "c2", status: "active" })];
    expect(ids(all, { members: [member()], connections })).toEqual(["dots", "grok"]);
  });

  it("번호가 붙은 핸들, 고른 언어의 이름, 영어 이름으로도 알아본다", () => {
    for (const over of [
      { handle: "muse-2", displayName: "글동무" },
      { handle: "agent", displayName: " 뮤즈 " },
      { handle: "agent-3", displayName: "muse" },
    ]) {
      expect(ids(all, { members: [member(over)], connections: [connection()] })).toEqual(["dots", "grok"]);
    }
    expect(ids(all, { members: [member({ handle: "dots" , displayName: "닷츠" })], connections: [connection()] })).toEqual(["muse", "grok"]);
    expect(ids(all, { members: [member({ handle: "grokbot", displayName: "봇" })], connections: [connection()] })).toEqual(["muse", "dots"]);
  });

  it("같은 이름의 사람 · 꺼지거나 지운 에이전트 · 이름이 더 긴 에이전트는 그 비서가 아니다", () => {
    for (const over of [
      { kind: "human" },
      { status: "suspended" },
      { status: "deleted" },
      { handle: "muse-writer", displayName: "Muse Writer" },
    ] as Partial<RosterMember>[]) {
      expect(ids(all, { members: [member(over)], connections: [connection()] })).toEqual(["muse", "dots", "grok"]);
    }
  });

  it("연결이 안 보이는 비서는 들어와 있는 것으로 본다", () => {
    expect(ids(all, { members: [member()], connections: [] })).toEqual(["dots", "grok"]);
  });

  it("명부나 연결을 못 읽었으면 하나도 주지 않는다", () => {
    expect(ids(all, { members: null })).toEqual([]);
    expect(ids(all, { connections: null })).toEqual([]);
  });
});
