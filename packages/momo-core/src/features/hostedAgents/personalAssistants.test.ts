import { beforeAll, describe, expect, it } from "vitest";
import type { LocaleService } from "../../i18n/context";
import { createMessageService, loadMessageCatalog } from "../../i18n";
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
const rowsOf = (input: Pick<Parameters<typeof personalAssistantRows>[0], "members" | "connections" | "dots">) =>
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

// 로그인으로 붙는 문이 열린 서버의 닷츠 줄(#8092, ADR-0162 증보 21).
describe("닷츠 줄", () => {
  let formatMessage: LocaleService["formatMessage"];
  beforeAll(async () => {
    formatMessage = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
  });
  const MIN = 60_000;
  const NOW = 100 * MIN;
  const id = (n: number) => `00000000-0000-7000-8000-0000000000d${n}`;
  const bot = (n: number, over: Partial<RosterMember> = {}) =>
    grok({ id: id(n), displayName: n === 1 ? "이서연의 닷츠" : `이서연의 닷츠 ${n}`, handle: n === 1 ? "seoyeon-dots" : `seoyeon-dots-${n}`, ownerHumanId: ME, ...over });
  const login = (n: number, over: Partial<HostedAgentConnection> = {}) =>
    connection({ id: `c${n}`, agentMemberId: id(n), authMode: "oauth", createdAtMs: NOW - n, updatedAtMs: NOW - n, ...over });
  const dotsOf = (connections: HostedAgentConnection[] | null, members = [bot(1), bot(2)]) =>
    row("dots", rowsOf({ members, connections, dots: { formatMessage, nowMs: NOW } }));

  it("문이 닫혔거나 아직 모르면 지금 줄 그대로다", () => {
    const closed = { members: [bot(1)], connections: [login(1)] };
    expect(row("dots", rowsOf({ ...closed, dots: null }))).toEqual(row("dots", rowsOf({ members: [], connections: [] })));
    expect(dotsOf(null).action).toBeNull();
    expect(dotsOf(null).entry.state).toBe("soon");
  });

  it("문이 열리면 「데려오기」 하나이고, 무엇까지 읽는지와 만든 곳을 말한다", () => {
    const open = dotsOf([], []);
    expect(open.entry).toMatchObject({ state: "available", name: "닷츠", provider: "ChatGPT 앱", note: "고른 채널의 지난 대화까지 · OpenAI" });
    expect(open.badge.text).toBe("");
    expect(open.action).toEqual({ kind: "connect", label: "데려오기", dots: { resume: null } });
    expect(open.says).toBeUndefined();
  });

  it("상태마다 할 말 하나와 누를 것 하나다", () => {
    const pending = login(1);
    const waiting = dotsOf([pending]);
    expect([waiting.entry.note, waiting.action?.kind, waiting.action?.dots?.resume, waiting.says]).toEqual(["아직 안 들어왔어요", "resume", pending, true]);
    const approved = login(1, { status: "detected" });
    expect(dotsOf([approved]).action?.dots?.resume).toBe(approved);
    for (const late of [
      login(1, { createdAtMs: NOW - 15 * MIN }),
      login(1, { status: "expired" }),
      // 승인은 받았지만 10분 안에 상대가 코드를 바꾸지 않았다. 서버는 상태를 그대로 둔다.
      login(1, { status: "detected", updatedAtMs: NOW - 10 * MIN }),
    ]) {
      expect([dotsOf([late]).entry.note, dotsOf([late]).action?.kind, dotsOf([late]).action?.dots?.resume]).toEqual(["시간이 지났어요", "reconnect", null]);
    }
    const cut = dotsOf([login(1, { status: "cleanup_pending" })]);
    expect([cut.entry.note, cut.action?.label, cut.action?.kind]).toEqual(["연결이 끊겼어요", "다시 연결", "reconnect"]);
    const entered = dotsOf([login(1, { status: "active" })]);
    expect([entered.action?.kind, entered.badge]).toEqual(["manage", { kind: "liveness", text: "연결됨", tone: "ok", agentMemberId: id(1) }]);
    expect(dotsOf([login(1, { status: "disconnected" })]).action?.kind).toBe("connect");
  });

  it("다시 연결한 뒤에는 옛 연결이 새것을 가리지 않는다", () => {
    const old = login(1, { status: "cleanup_pending", createdAtMs: NOW + 5 });
    expect(dotsOf([old, login(2)]).action?.kind).toBe("resume");
    expect(dotsOf([old, login(2, { status: "active" })]).action?.kind).toBe("manage");
    // 둘 다 끝났으면 나중 것이 말한다.
    expect(dotsOf([login(1, { status: "cleanup_pending" }), login(2, { status: "expired" })]).entry.note).toBe("연결이 끊겼어요");
  });

  it("남의 닷츠와 다른 방법으로 붙이던 것은 이 줄의 상태가 아니다", () => {
    expect(dotsOf([login(1, { status: "active" })], [bot(1, { ownerHumanId: OTHER })]).action?.kind).toBe("connect");
    expect(dotsOf([login(1, { authMode: "static_bearer" })]).action?.kind).toBe("connect");
  });
});
