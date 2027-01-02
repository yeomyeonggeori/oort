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
  type MuseDoor,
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
const rowsOf = (input: Pick<Parameters<typeof personalAssistantRows>[0], "members" | "connections" | "dots" | "muse">) =>
  personalAssistantRows({ viewerId: ME, grokSeed: { displayName: "이서연의 그록봇", handle: "seoyeon-grokbot", number: 1 }, ...input });

const row = (id: string, rows: ReturnType<typeof personalAssistantRows>) => {
  const found = rows.find((item) => item.entry.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

describe("개인 비서 목록 행 모델", () => {
  it("카탈로그 순서는 부르면 깨어나는 dots, 그록봇이 먼저이고 Muse가 끝이며(#8092) 이름은 이니셜 마크만 쓴다", () => {
    expect(PERSONAL_ASSISTANTS.map((entry) => entry.id)).toEqual(["dots", "grok", "muse"]);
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

  it("문이 닫혔으면 지금 줄 그대로이고, 연결을 아직 못 읽었으면 잠그지 않고 행동만 비운다", () => {
    const closed = { members: [bot(1)], connections: [login(1)] };
    expect(row("dots", rowsOf({ ...closed, dots: null }))).toEqual(row("dots", rowsOf({ members: [], connections: [] })));
    expect(dotsOf(null).action).toBeNull();
    expect(dotsOf(null).entry.state).toBe("available");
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

// 초대를 받는 서버의 뮤즈 줄(#8092, ADR-0162 증보 18 · 20).
describe("뮤즈 줄", () => {
  let formatMessage: LocaleService["formatMessage"];
  beforeAll(async () => {
    formatMessage = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
  });
  const MIN = 60_000;
  const NOW = 100 * MIN;
  const GENERAL = { id: "00000000-0000-7000-8000-0000000002a1", name: "general" };
  const id = (n: number) => `00000000-0000-7000-8000-0000000000e${n}`;
  const muse = (n: number, over: Partial<RosterMember> = {}) =>
    grok({ id: id(n), displayName: "이서연의 뮤즈", handle: n === 1 ? "seoyeon-muse" : `seoyeon-muse-${n}`, ownerHumanId: ME, ...over });
  const invited = (n: number, over: Partial<HostedAgentConnection> = {}) =>
    connection({ id: `c${n}`, agentMemberId: id(n), inviteId: `i${n}`, createdAtMs: NOW - n, updatedAtMs: NOW - n, ...over });
  const museOf = (
    connections: HostedAgentConnection[] | null,
    { members = [muse(1), muse(2)], start = { channel: GENERAL } }: { members?: RosterMember[]; start?: MuseDoor["start"] } = {}
  ) => row("muse", rowsOf({ members, connections, muse: { formatMessage, nowMs: NOW, start } }));

  it("초대를 받지 않거나 아직 모르면 지금 줄 그대로다", () => {
    const now = row("muse", rowsOf({ members: [], connections: [] }));
    expect([now.badge.text, now.action, now.entry.name]).toEqual(["곧", null, "Muse"]);
    expect(row("muse", rowsOf({ members: [muse(1)], connections: [invited(1)], muse: null }))).toEqual(now);
  });

  it("처음에는 「데려오기」 하나이고, 언제 답하는지만 말한다", () => {
    const first = museOf([], { members: [] });
    expect(first.entry).toMatchObject({ state: "available", name: "뮤즈", provider: "Meta", note: "열어 둔 동안에만 답해요" });
    expect(first.action).toEqual({ kind: "connect", label: "데려오기", invite: { channel: GENERAL, again: null } });
    expect([first.badge.text, first.says]).toEqual(["", undefined]);
  });

  it("초대할 수 있는 채널이 없으면 단추 대신 까닭 한 줄이고, 채널을 아직 모르면 아무 말도 하지 않는다", () => {
    for (const [reason, note] of [
      ["not_listed", "둘러보기에 보이는 공개 채널에만 초대할 수 있어요."],
      ["has_guests", "게스트가 있는 채널에는 초대할 수 없어요."],
    ] as const) {
      const none = museOf([], { start: { reason } });
      expect([none.entry.note, none.action, none.says]).toEqual([note, null, true]);
    }
    const unknown = museOf([], { start: null });
    expect([unknown.entry.note, unknown.action, unknown.entry.state]).toEqual(["열어 둔 동안에만 답해요", null, "available"]);
  });

  it("안 들어온 초대는 새로 만들지 않고 그 초대를 다시 연다. 채널을 몰라도 열린다", () => {
    const cases: [HostedAgentConnection, string, string, string][] = [
      [invited(1), "아직 안 들어왔어요", "resume", "보기"],
      [invited(1, { status: "detected" }), "아직 안 들어왔어요", "resume", "보기"],
      // 서버는 지난 초대를 다음 일이 있을 때에야 닫는다.
      [invited(1, { updatedAtMs: NOW - 60 * MIN }), "시간이 지났어요", "reconnect", "다시 연결"],
      [invited(1, { status: "detected", updatedAtMs: NOW - 10 * MIN }), "시간이 지났어요", "reconnect", "다시 연결"],
      // 취소도 두 번 쓰임도 여기로 온다: 시간 탓으로 돌리지 않는다.
      [invited(1, { status: "expired" }), "초대가 닫혔어요", "reconnect", "다시 연결"],
    ];
    for (const [one, says, kind, label] of cases) {
      const now = museOf([one], { start: null });
      expect([now.entry.note, now.action], one.status).toEqual([says, { kind, label, invite: { inviteId: "i1" } }]);
    }
  });

  it("들어오면 「관리」이고 받은 권한을 말한다. 끊기면 그 이름으로 새 초대다", () => {
    const base = museOf([invited(1, { status: "active" })]);
    expect([base.action, base.badge, base.entry.note]).toEqual([
      { kind: "manage", label: "관리" },
      { kind: "liveness", text: "연결됨", tone: "ok", agentMemberId: id(1) },
      "부른 글과 이어진 답만 읽어요",
    ]);
    expect(museOf([invited(1, { status: "active", approvedScopes: ["messages:read"] })]).entry.note).toBe("지난 대화까지 읽어요");
    const cut = museOf([invited(1, { status: "cleanup_pending" })]);
    expect([cut.entry.note, cut.action]).toEqual([
      "연결이 끊겼어요",
      { kind: "reconnect", label: "다시 연결", invite: { channel: GENERAL, again: muse(1) } },
    ]);
    expect(museOf([invited(1, { status: "disconnected" })]).action?.kind).toBe("connect");
  });

  it("다시 데려온 뒤에는 옛 초대가 새것을 가리지 않는다", () => {
    const old = invited(1, { status: "cleanup_pending", createdAtMs: NOW + 5 });
    expect(museOf([old, invited(2)]).action?.invite).toEqual({ inviteId: "i2" });
    expect(museOf([old, invited(2, { status: "active" })]).action?.kind).toBe("manage");
  });

  it("남의 뮤즈와 초대가 아닌 길로 붙이던 것은 내 줄을 없애지 않는다", () => {
    expect(museOf([invited(1, { status: "active" })], { members: [muse(1, { ownerHumanId: OTHER })] }).action?.kind).toBe("connect");
    expect(museOf([invited(1, { inviteId: undefined })]).action?.kind).toBe("connect");
  });

  it("연결 목록을 못 읽었으면 단추를 세우지 않지만 「곧」이라고도 하지 않는다", () => {
    for (const members of [[], [muse(1)]]) {
      const unread = museOf(null, { members });
      expect([unread.action, unread.entry.state, unread.badge.text]).toEqual([null, "available", ""]);
    }
  });
});
