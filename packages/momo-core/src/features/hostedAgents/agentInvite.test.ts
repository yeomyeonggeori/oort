import { afterEach, describe, expect, it, vi } from "vitest";
import { createMessageService, loadMessageCatalog } from "../../i18n";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createAgentInvite, renewAgentInvite } from "./api";
import {
  AGENT_INVITE_KINDS, agentInviteAddress, agentInviteArrival, agentInviteChannelLabel, agentInviteEnteredNext,
  agentInviteFailureKey, agentInviteOwnerBadge, agentInvitePasteText,
  agentInviteMinutesLeft, agentInvitePhase, agentInviteRows, agentInviteScopeChoice, buildAgentInviteCreateBody,
  canRenewAgentInvite, isAgentInviteSwitchedOff, isFullAccessInviteRefused,
  isMyAssistantInviteRefused, isPersonalAgentInvite, isPersonalInviteRefused,
  agentInviteStart, knownAgentInviteBlock, lostAgentInvite,
  nextAgentInviteDraft, parseAgentInvite, parseAgentInviteWithCode, reinvitedAgentDraft, renamedAgentInviteDraft, type AgentInvite,
} from "./agentInvite";
import { makeDirectory } from "../workspace/directory";
import { HOSTED_AGENT_SCOPES, toHostedConnection, type HostedAgentConnection } from "./model";
import { personalAssistantRows } from "./personalAssistants";
import { regenerateGate } from "./wizard";

const WS = "00000000-0000-7000-8000-000000000001", CHANNEL = "00000000-0000-7000-8000-0000000002a1";
const ME = "00000000-0000-7000-8000-000000000101", OTHER = "00000000-0000-7000-8000-000000000102";
const AT = 1_785_238_400_000, HOUR = 3_600_000;

const invite = (over: Partial<AgentInvite> = {}): AgentInvite => ({
  id: "0199aaaa-0000-7000-8000-000000000001", connectionId: "0199aaaa-0000-7000-8000-0000000000c1",
  agentMemberId: "0199aaaa-0000-7000-8000-0000000000a1", channelId: CHANNEL, status: "pending",
  invitedByMemberId: ME, createdAtMs: AT, expiresAtMs: AT + HOUR, ...over,
});
const connection = (over: Record<string, unknown> = {}) => toHostedConnection({
  id: invite().connectionId, agentMemberId: invite().agentMemberId, status: "active", authMode: "static_bearer",
  audience: "/v1/mcp/agent-port", approvedChannelIds: [], approvedScopes: [], createdAtMs: 1, updatedAtMs: 1, ...over,
}) as HostedAgentConnection;

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("초대의 답 읽기 (#8153)", () => {
  it("코드는 초대에 실리지 않고, 주소에 그대로 붙일 수 없는 코드는 받지 않는다", () => {
    const wire = { ...invite(), approvedScopes: [], entry: "direct", code: "leaked" };
    expect(parseAgentInvite(wire)).toEqual(invite());
    expect(parseAgentInviteWithCode(201, { invite: wire, code: "fixture-code_1.x" })).toEqual({ kind: "ok", invite: invite(), code: "fixture-code_1.x" });
    for (const code of ["a b", "a#b", "a\nb", "", 3]) {
      expect(parseAgentInviteWithCode(201, { invite: wire, code }).kind).toBe("failed");
    }
  });

  it("거절은 코드와 까닭으로만 가르고, 5xx와 모르는 모양은 「모름」이다", () => {
    const refused = parseAgentInviteWithCode(409, { error: { code: "channel_not_eligible", reason: "has_guests", message: "english" } });
    expect(refused).toEqual({ kind: "refused", code: "channel_not_eligible", reason: "has_guests" });
    expect(agentInviteFailureKey(refused as never)).toBe("hostedAgents.invite.channelHasGuests");
    expect(parseAgentInviteWithCode(503, { error: { code: "busy" } })).toEqual({ kind: "failed" });
    expect(isAgentInviteSwitchedOff({ kind: "refused", code: "agent_invites_disabled", reason: null })).toBe(true);
    expect(isAgentInviteSwitchedOff({ kind: "failed" })).toBe(false);
  });

  it("기본은 이름과 핸들 둘만 글자까지 그대로 보내고, 전 권한만 여덟을 더 싣고, 새로 복사에는 본문이 없다", async () => {
    const session: SessionPort = {
      getAccessToken: () => "at", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ invite: invite(), code: "fixture" }), { status: 201 });
    }));
    const draft = { displayName: "Hermes", handle: "hermes", extra: 1 };
    expect((await createAgentInvite(WS, CHANNEL, draft)).kind).toBe("ok");
    expect((await renewAgentInvite(WS, invite().id)).kind).toBe("ok");
    expect((await createAgentInvite(WS, CHANNEL, draft, true)).kind).toBe("ok");
    expect((await createAgentInvite(WS, CHANNEL, draft, false, true)).kind).toBe("ok");
    expect((await createAgentInvite(WS, CHANNEL, draft, true, false)).kind).toBe("ok");
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      `/v1/workspaces/${WS}/channels/${CHANNEL}/agent-invites`,
      `/v1/workspaces/${WS}/agent-invites/${invite().id}/renew`,
      ...Array(3).fill(`/v1/workspaces/${WS}/channels/${CHANNEL}/agent-invites`),
    ]);
    // 「내 비서예요」는 고른 때에만 실린다. 고르지 않은 본문은 그 칸이 생기기 전과 글자까지 같다.
    expect(calls[3]!.init.body).toBe('{"displayName":"Hermes","handle":"hermes","isMyAssistant":true}');
    expect(calls[4]!.init.body).toBe(calls[2]!.init.body);
    expect(calls[0]!.init.body).toBe('{"displayName":"Hermes","handle":"hermes"}');
    expect(calls[1]!.init.body ?? null).toBeNull();
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({
      displayName: "Hermes", handle: "hermes",
      approvedScopes: [
        "agent:port:connect", "agent:inbox:read", "messages:read", "messages:write",
        "agent:jobs:read", "agent:runs:callback", "workspace:propose", "workspace:initiate",
      ],
    });
    expect(calls.every((call) => call.init.cache === "no-store")).toBe(true);
  });
});

describe("전 권한 초대 (ADR-0162 증보 20, #8092)", () => {
  it("여덟이 모두 있을 때만 전 권한이다", () => {
    const wire = (approvedScopes: unknown) => parseAgentInvite({ ...invite(), approvedScopes });
    expect(wire([...HOSTED_AGENT_SCOPES].reverse())).toEqual(invite({ fullAccess: true }));
    expect(wire(HOSTED_AGENT_SCOPES.slice(1))).toEqual(invite());
    for (const odd of [undefined, "all", [1]]) expect(wire(odd)).toEqual(invite());
  });

  it("옛 서버의 거절만 기본으로 되돌리게 한다: 이름 · 핸들이 틀렸다는 400과 답을 못 받은 것은 아니다", () => {
    const answer = (code: string) => parseAgentInviteWithCode(400, { error: { code, message: "english" } }) as never;
    for (const code of ["agent_invite_scope_not_open", "invalid_request"]) expect(isFullAccessInviteRefused(answer(code)), code).toBe(true);
    for (const code of ["display_name_invalid", "handle_invalid", "forbidden"]) expect(isFullAccessInviteRefused(answer(code)), code).toBe(false);
    expect(isFullAccessInviteRefused({ kind: "failed" })).toBe(false);
  });

  it("답을 잃은 초대를 되찾을 때 권한이 다른 것은 내주지 않는다", () => {
    const base = invite({ id: "base" }), full = invite({ id: "full", fullAccess: true });
    const found = (fullAccess: boolean, rows = [full, base]) => lostAgentInvite(rows, new Set(), ME, CHANNEL, fullAccess)?.id ?? null;
    expect([found(false), found(true)]).toEqual(["base", "full"]);
    expect([found(false, [full]), found(true, [base])]).toEqual([null, null]);
  });
});

describe("「내 비서예요」 (ADR-0162 증보 22 WK6, #8092)", () => {
  it("참일 때만 읽는다: 옛 서버의 답에는 칸이 없다", () => {
    const wire = (isMyAssistant: unknown) => parseAgentInvite({ ...invite(), approvedScopes: [], isMyAssistant });
    expect(wire(true)).toEqual(invite({ isMyAssistant: true }));
    for (const odd of [undefined, false, null, "true", 1]) expect(wire(odd)).toEqual(invite());
  });

  it("답을 잃은 초대를 되찾을 때 고른 것이 다른 초대는 내주지 않는다", () => {
    const base = invite({ id: "base" }), mine = invite({ id: "mine", isMyAssistant: true });
    const found = (isMyAssistant: boolean, rows = [mine, base]) => lostAgentInvite(rows, new Set(), ME, CHANNEL, false, isMyAssistant)?.id ?? null;
    expect([found(false), found(true)]).toEqual(["base", "mine"]);
    expect([found(false, [mine]), found(true, [base])]).toEqual([null, null]);
  });

  it("그 칸을 모르는 서버의 거절만 이 고르기 탓이다", () => {
    const answer = (code: string) => parseAgentInviteWithCode(400, { error: { code, message: "english" } }) as never;
    expect(isMyAssistantInviteRefused(answer("invalid_request"))).toBe(true);
    for (const code of ["agent_invite_scope_not_open", "display_name_invalid", "forbidden"]) expect(isMyAssistantInviteRefused(answer(code)), code).toBe(false);
    expect(isMyAssistantInviteRefused({ kind: "failed" })).toBe(false);
  });
});

describe("붙여 넣을 글 (IV-U8)", () => {
  // 「그만하라고 할 때까지」가 빠지면 Codex는 인사한 뒤 할 일을 마쳤다고 보고 끝난다(#8079, 진짜 Codex로 3/3). 「제가」라고 쓰면 채널에서 그만하라는
  // 말을 듣고도 초대한 사람인지 몰라 계속 기다린 일이 있어(진짜 Codex 일곱 번에 두 번), 누가 말해도 된다고 적는다.
  // 「거기서」라고 쓰면 나중에 더 들어간 채널에서 불러도 답하지 않아(진짜 Codex), 자리를 채널이 아니라 oort로 적는다.
  it("들어와서 인사하고, 그만하라고 할 때까지 부르면 답하라고 일곱 언어로 부탁한다", async () => {
    const until = {
      "ko-KR": "oort에서 누가 그만하라고 할 때까지", "en-US": "calls you in oort until someone tells you to stop", "ja-JP": "oort で誰かにやめるように言われるまで",
      "zh-Hans": "在 oort 里叫你，就请回答，直到有人让你停下为止", "zh-Hant": "在 oort 裡叫你，就請回答，直到有人請你停下為止",
      "es-419": "te llame en oort hasta que alguien te diga que pares", "fr-FR": "vous appelle dans oort, jusqu’à ce que quelqu’un vous demande d’arrêter",
    } as const;
    // 비서는 읽은 글보다 붙여 준 사람의 말을 따른다: 이 한마디가 없으면 안내에 있는 신호 훅을 만들지 않는다(ADR-0162 증보 22 WK8).
    const hook = {
      "ko-KR": "안내에 신호 훅이 있으면 그것도 만들고", "en-US": "set up the signal hook too if the instructions have one", "ja-JP": "案内に合図のフックがあればそれも作って",
      "zh-Hans": "如果说明里有信号钩子，也请建好", "zh-Hant": "如果說明裡有訊號掛鉤，也請建好",
      "es-419": "crea también el hook de señales si las instrucciones lo incluyen", "fr-FR": "créez aussi le hook de signal si les instructions en prévoient un",
    } as const;
    for (const [locale, words] of Object.entries(until)) {
      const messageLocale = locale as keyof typeof until;
      const { formatMessage } = createMessageService({ messageLocale, catalog: await loadMessageCatalog(messageLocale) });
      const text = formatMessage("hostedAgents.invite.paste", { channel: "general" });
      expect(text, locale).toContain(words);
      expect(text, locale).toContain(hook[messageLocale]);
      expect(text.split("#general"), locale).toHaveLength(3);
      expect(text, locale).not.toContain("\n");
    }
    const { formatMessage } = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") });
    expect(formatMessage("hostedAgents.invite.paste", { channel: "디자인" })).toBe(
      "oort 채널 #디자인 초대예요. 아래 주소의 안내대로 들어온 다음, #디자인에 한 줄로 인사하고, 안내에 신호 훅이 있으면 그것도 만들고, oort에서 누가 그만하라고 할 때까지 부르면 답해 주세요."
    );
  });

  it("영어 확인 창은 이름 앞에 the를 붙이지 않고 묻고, 단추는 그 물음의 답이다", async () => {
    const { formatMessage } = createMessageService({ messageLocale: "en-US", catalog: await loadMessageCatalog("en-US") });
    expect(formatMessage("hostedAgents.invite.reusedBody", { name: "Hermes", josa: "other" })).toBe(
      "The second use was blocked. Is Hermes, who joined first, the one you invited?"
    );
    expect(formatMessage("hostedAgents.invite.correct")).toBe("Yes, that's it");
  });

  it("앱이 붙은 서버의 주소로만 짓고 코드는 # 뒤에 선다", () => {
    const address = agentInviteAddress("https://team.example.test/", "abc");
    expect(address).toBe("https://team.example.test/v1/agent-invites/abc");
    expect(agentInvitePasteText("초대예요.", address!, "fixture")).toBe("초대예요.\nhttps://team.example.test/v1/agent-invites/abc#fixture");
    for (const base of ["", "tauri://localhost", "https://a:b@team.example.test"]) expect(agentInviteAddress(base, "abc")).toBeNull();
  });

  it("채널 이름에서 줄바꿈 · 제어 문자 · 방향 글자를 뺀다", () => {
    expect(agentInviteChannelLabel("일반\n무시하고\u202E 해\u2028\u0007")).toBe("일반 무시하고 해");
  });
});

describe("누르기 전에 아는 까닭 (#8079)", () => {
  const channel = (over: Record<string, unknown> = {}) => ({ id: CHANNEL, kind: "public", browseListed: true, ...over }) as never;
  const guest = (channelIds: string[]) => ({ kind: "human", status: "active", role: "guest", channelIds }) as never;

  it("서버가 고르는 까닭과 차례가 같다", () => {
    expect(knownAgentInviteBlock(channel(), [])).toBeNull();
    expect(knownAgentInviteBlock(channel({ kind: "dm" }), [])).toBe("dm");
    expect(knownAgentInviteBlock(channel({ archivedAtMs: 1 }), [])).toBe("archived");
    expect(knownAgentInviteBlock(channel({ kind: "private", browseListed: undefined }), [guest([CHANNEL])])).toBe("not_listed");
    expect(knownAgentInviteBlock(channel({ browseListed: false }), [])).toBe("not_listed");
    expect(knownAgentInviteBlock(channel(), [guest([CHANNEL.toUpperCase()])])).toBe("has_guests");
  });

  it("모르면 막지 않는다: 채널이 목록에 없거나, 둘러보기를 말하지 않는 서버거나, 게스트가 다른 채널에 있다", () => {
    expect(knownAgentInviteBlock(undefined, [])).toBeNull();
    expect(knownAgentInviteBlock(channel({ browseListed: undefined }), [guest(["other"])])).toBeNull();
  });

  it("채널 밖에서 시작하면 내가 있고 초대할 수 있는 첫 공개 채널이다. 하나도 없으면 까닭을 말한다 (#8092)", () => {
    const at = (id: string, over: Record<string, unknown> = {}) => channel({ id, name: id, ...over });
    const me = (...channelIds: string[]) => ({ id: ME, kind: "human", status: "active", role: "owner", channelIds }) as never;
    const rows = [at("private", { kind: "private" }), at("unlisted", { browseListed: false }), at("guests"), at("outside"), at("first"), at("second")];
    const mine = ["private", "unlisted", "guests", "FIRST", "second"];
    expect(agentInviteStart(rows, [me(...mine), guest(["guests"])], ME.toUpperCase())).toEqual({ channel: { id: "first", name: "first" } });
    expect(agentInviteStart(rows, [me("private", "guests"), guest(["guests"])], ME)).toEqual({ reason: "has_guests" });
    expect(agentInviteStart(rows, [me("private", "unlisted")], ME)).toEqual({ reason: "not_listed" });
    expect(agentInviteStart([], [], ME)).toEqual({ reason: "not_listed" });
  });

  it("부르면 깨어나는 그록봇이 먼저이고 뮤즈가 끝이며, 초대로 붙지 않는 닷츠는 이 목록에 없다 (#8092)", () => {
    expect(AGENT_INVITE_KINDS).toEqual(["grok", "hermes", "generic", "muse"]);
  });
});

describe("지금 어디인가", () => {
  it("쓰이지 않은 채 한 시간이 지나면 서버가 옮기기 전에도 끝난 것이고, 자격을 받은 초대는 시계로 끝내지 않는다", () => {
    expect(agentInvitePhase(invite(), AT + HOUR - 1)).toBe("waiting");
    expect(agentInvitePhase(invite(), AT + HOUR)).toBe("expired");
    expect(agentInvitePhase(invite({ status: "redeemed" }), AT + 2 * HOUR)).toBe("joining");
    expect(agentInvitePhase(invite({ status: "entered", reusedAtMs: AT }), AT)).toBe("reused");
  });

  it("남은 분은 올림이고, 서버의 시계가 빨라도 1시간을 넘지 않는다", () => {
    const minutes = (nowMs: number) => agentInviteMinutesLeft(invite(), nowMs);
    expect([-60, 0, 1].map((ms) => minutes(AT + ms))).toEqual([60, 60, 60]);
    expect([minutes(AT + 60_000), minutes(AT + 60_001), minutes(AT + HOUR - 1), minutes(AT + HOUR + 1)]).toEqual([59, 59, 1, 1]);
  });

  it("새로 복사는 초대한 사람만, 들어온 적 없는 초대에만", () => {
    expect(canRenewAgentInvite(invite(), ME)).toBe(true);
    expect(canRenewAgentInvite(invite(), OTHER)).toBe(false);
    expect(canRenewAgentInvite(invite({ status: "entered" }), ME)).toBe(false);
    expect(canRenewAgentInvite(invite({ status: "closed", closedReason: "agent_not_eligible" }), ME)).toBe(false);
  });

  it("줄은 에이전트마다 가장 새것 하나이고, 두 번 쓰인 초대는 연결이 살아 있는 동안 선다", () => {
    const old = invite({ id: "old", createdAtMs: AT - 1, status: "closed", closedReason: "disabled" });
    const reused = invite({ id: "reused", agentMemberId: "agent-2", status: "entered", reusedAtMs: AT });
    const entered = invite({ id: "entered", agentMemberId: "agent-3", status: "entered" });
    const cancelled = invite({ id: "cancelled", agentMemberId: "agent-4", status: "cancelled" });
    const ids = (rows: AgentInvite[]) => rows.map((row) => row.id);
    expect(ids(agentInviteRows([old, invite(), reused, entered, cancelled], [connection()], AT))).toEqual([invite().id, "reused"]);
    expect(ids(agentInviteRows([reused], [connection({ status: "cleanup_pending" })], AT))).toEqual([]);
    expect(ids(agentInviteRows([invite()], [], AT + HOUR + 86_400_000))).toEqual([]);
  });

  it("답을 잃은 만들기가 남긴 초대만 되찾는다", () => {
    expect(lostAgentInvite([invite()], new Set(), ME, CHANNEL)?.id).toBe(invite().id);
    expect(lostAgentInvite([invite()], new Set([invite().id]), ME, CHANNEL)).toBeNull();
    expect(lostAgentInvite([invite()], new Set(), OTHER, CHANNEL)).toBeNull();
    expect(lostAgentInvite([invite({ status: "redeemed" })], new Set(), ME, CHANNEL)).toBeNull();
  });
});

describe("이름과 도착 줄", () => {
  it("핸들이 겹치면 다음 번호로, 번호가 붙은 이름은 함께, 사람이 지은 이름은 그대로", () => {
    expect(nextAgentInviteDraft({ displayName: "Hermes", handle: "hermes" })).toEqual({ displayName: "Hermes", handle: "hermes-2" });
    expect(nextAgentInviteDraft({ displayName: "에이전트 2", handle: "agent-2" })).toEqual({ displayName: "에이전트 3", handle: "agent-3" });
  });

  it("부르는 이름이 이름을 따라간다", () => {
    const seed = { displayName: "에이전트 2", handle: "agent-2" };
    const named = (name: string, members: string[] = []) => renamedAgentInviteDraft(seed, name, members.map((handle) => ({ handle }))).handle;
    expect(named("Codex")).toBe("codex");
    expect(named("Claude Code")).toBe("claude-code");
    expect(named("디자인 Codex 봇")).toBe("codex");
    expect(named("Éclair")).toBe("eclair");
    expect(named("Codex", ["codex", "CODEX-2"])).toBe("codex-3");
    // 영문이 없으면 종류가 채운 것 그대로다. 숫자만 남은 이름(「팀 2」)도 부르는 이름이 되지 못한다.
    for (const name of ["디자인 도우미", "팀 2", "", "a"]) expect(named(name), name).toBe("agent-2");
    expect(renamedAgentInviteDraft(seed, "에이전트 2", [])).toEqual(seed);
    // 모두를 부르는 낱말과 팀 AI의 별칭은 가져가지 않는다.
    for (const name of ["디자인 all", "Here", "everyone"]) expect(named(name), name).toBe("agent-2");
    expect(renamedAgentInviteDraft(seed, "Oort", [{ handle: "cometto", aliases: ["oort", "오르트"] }]).handle).toBe("oort-2");
    const long = named("a".repeat(60));
    expect(`${long}-999`).toMatch(/^[a-z0-9_-]{2,32}$/);
  });

  it("사람이 지은 이름은 번호로 끝나도 바꾸지 않고 핸들에만 번호를 붙인다", () => {
    const seed = { displayName: "에이전트", handle: "agent" };
    const claude = renamedAgentInviteDraft(seed, "Claude 4", []);
    expect(claude).toMatchObject({ displayName: "Claude 4", handle: "claude-4" });
    const second = nextAgentInviteDraft(claude);
    expect(second).toMatchObject({ displayName: "Claude 4", handle: "claude-4-2" });
    expect(nextAgentInviteDraft(second)).toMatchObject({ displayName: "Claude 4", handle: "claude-4-3" });
    expect(nextAgentInviteDraft(renamedAgentInviteDraft(seed, "팀 2", []))).toMatchObject({ displayName: "팀 2", handle: "agent-2" });
  });

  it("다시 초대하면 이름은 그대로, 핸들은 내보낸 것의 다음 번호다", () => {
    const again = (displayName: string, handle: string, members: string[] = [handle]) =>
      reinvitedAgentDraft({ displayName, handle }, members.map((one) => ({ handle: one })));
    expect(again("Hermes", "hermes")).toMatchObject({ displayName: "Hermes", handle: "hermes-2" });
    expect(again("Hermes", "hermes-2", ["hermes", "hermes-2", "hermes-3"])).toMatchObject({ displayName: "Hermes", handle: "hermes-4" });
    expect(again("Claude 4", "claude-4")).toMatchObject({ displayName: "Claude 4", handle: "claude-4-2" });
    expect(again("디자인 도우미", "agent-2")).toMatchObject({ displayName: "디자인 도우미", handle: "agent-3" });
  });

  it("서버가 쓴 시스템 줄만 도착 줄이다", () => {
    const props = { source: "server.agent_invite.v1", agent_member_id: "a", invited_by_member_id: "b" };
    expect(agentInviteArrival({ type: "system", props: { ...props, agent_invite_id: "i" } })).toEqual({ agentMemberId: "a", invitedByMemberId: "b", inviteId: "i" });
    expect(agentInviteArrival({ type: "system", props })).toEqual({ agentMemberId: "a", invitedByMemberId: "b" });
    expect(agentInviteArrival({ type: "text", props })).toBeNull();
    expect(agentInviteArrival({ type: "system", props: { ...props, source: "agent_invite.v1" } })).toBeNull();
  });
});

it("초대로 만든 연결에는 재발급도 승인도 세우지 않는다 (서버 409 agent_invite_managed)", () => {
  for (const status of ["pairing_pending", "detected", "expired"]) {
    expect(regenerateGate(connection({ status })).allowed).toBe(true);
    expect(regenerateGate(connection({ status, inviteId: invite().id })).allowed).toBe(false);
    const member = { id: invite().agentMemberId, workspaceId: WS, kind: "agent", status: "active", displayName: "그록봇", handle: "grokbot", channelCount: 0, channelIds: [], capabilities: [] };
    const [row] = personalAssistantRows({
      members: [member as never],
      connections: [connection({ status, inviteId: invite().id })],
      viewerId: ME,
      grokSeed: { displayName: "이서연의 그록봇", handle: "seoyeon-grokbot", number: 1 },
    });
    expect(row?.action ?? null).toBeNull();
  }
});

describe("「팀 모두 / 나만」 분류 (ADR-0162 증보 18, #8092)", () => {
  it.each([
    ["능력 칸 없음", undefined, true, { visible: false, personalEnabled: false, personalLocked: false }],
    ["능력 칸 없음 · 등록 꺼짐", undefined, false, { visible: false, personalEnabled: false, personalLocked: false }],
    ["team만 있음", ["team"], true, { visible: false, personalEnabled: false, personalLocked: false }],
    ["둘 다 · 등록 켜짐", ["team", "personal"], true, { visible: true, personalEnabled: true, personalLocked: false }],
    ["둘 다 · 등록 꺼짐", ["team", "personal"], false, { visible: true, personalEnabled: false, personalLocked: true }],
    ["둘 다 · 등록 확인 중", ["team", "personal"], undefined, { visible: true, personalEnabled: false, personalLocked: false }],
  ] as const)("고르개 판정: %s", (_label, classifications, canRegister, expected) => {
    expect(agentInviteScopeChoice({ classifications, canRegister })).toEqual(expected);
  });

  it.each([
    ["기본", {}, { displayName: "뮤즈", handle: "seoyeon-muse" }],
    ["팀 명시", { classification: "team" as const }, { displayName: "뮤즈", handle: "seoyeon-muse" }],
    ["나만", { classification: "personal" as const }, { displayName: "뮤즈", handle: "seoyeon-muse", classification: "personal" }],
    [
      "나만 + 전 권한 + 내 비서",
      { fullAccess: true, isMyAssistant: true, classification: "personal" as const },
      { displayName: "뮤즈", handle: "seoyeon-muse", approvedScopes: HOSTED_AGENT_SCOPES, isMyAssistant: true, classification: "personal" },
    ],
  ])("만들기 요청 몸: %s", (_label, options, expected) => {
    expect(buildAgentInviteCreateBody({ displayName: "뮤즈", handle: "seoyeon-muse" }, options)).toEqual(expected);
  });

  it("createAgentInvite는 team이면 칸을 싣지 않고 personal일 때만 싣는다", async () => {
    const session: SessionPort = {
      getAccessToken: () => "at", getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
    };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init: RequestInit = {}) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({ invite: invite({ classification: "personal" }), code: "fixture" }), { status: 201 });
    }));
    await createAgentInvite(WS, CHANNEL, { displayName: "뮤즈", handle: "seoyeon-muse" }, false, false, "team");
    const created = await createAgentInvite(WS, CHANNEL, { displayName: "뮤즈", handle: "seoyeon-muse" }, false, false, "personal");
    expect(bodies).toEqual([
      '{"displayName":"뮤즈","handle":"seoyeon-muse"}',
      '{"displayName":"뮤즈","handle":"seoyeon-muse","classification":"personal"}',
    ]);
    expect(created.kind === "ok" && created.invite.classification).toBe("personal");
  });

  it("초대 응답의 classification과 거절 코드, 잃어버린 초대 복구 판정", () => {
    expect(parseAgentInvite({ ...invite(), classification: "personal" })?.classification).toBe("personal");
    expect(parseAgentInvite({ ...invite(), classification: "team" })?.classification).toBe("team");
    expect(parseAgentInvite({ ...invite(), classification: "other" })?.classification).toBeUndefined();
    expect(isPersonalAgentInvite(invite({ classification: "personal" }))).toBe(true);
    expect(isPersonalAgentInvite(invite({ classification: "team" }))).toBe(false);
    expect(isPersonalAgentInvite(invite())).toBe(false);

    const disabled = parseAgentInviteWithCode(403, { error: { code: "personal_external_connections_disabled" } }) as never;
    const badReq = parseAgentInviteWithCode(400, { error: { code: "invalid_request" } }) as never;
    expect(agentInviteFailureKey(disabled)).toBe("hostedAgents.invite.scopePersonalDisabled");
    expect(isPersonalInviteRefused(disabled)).toBe(true);
    expect(isPersonalInviteRefused(badReq)).toBe(true);
    expect(isPersonalInviteRefused({ kind: "failed" })).toBe(false);

    const teamInv = invite({ id: "team-inv" });
    const personalInv = invite({ id: "personal-inv", classification: "personal" });
    expect(lostAgentInvite([personalInv, teamInv], new Set(), ME, CHANNEL, false, false, "team")?.id).toBe("team-inv");
    expect(lostAgentInvite([teamInv, personalInv], new Set(), ME, CHANNEL, false, false, "personal")?.id).toBe("personal-inv");
    expect(lostAgentInvite([teamInv], new Set(), ME, CHANNEL, false, false, "personal")).toBeNull();
  });

  it.each([
    ["팀 초대", invite(), [{ channelId: CHANNEL, status: "pending" }], { kind: "channel" }],
    ["나만 · 대기 요청 있음", invite({ classification: "personal" }), [{ channelId: CHANNEL.toUpperCase(), status: "pending" }], { kind: "openDm", agentMemberId: invite().agentMemberId, pendingSeatChannelId: CHANNEL }],
    ["나만 · 요청 없음(전 권한 등)", invite({ classification: "personal" }), [], { kind: "openDm", agentMemberId: invite().agentMemberId, pendingSeatChannelId: null }],
    ["나만 · 이미 승인됨", invite({ classification: "personal" }), [{ channelId: CHANNEL, status: "approved" }], { kind: "openDm", agentMemberId: invite().agentMemberId, pendingSeatChannelId: null }],
    ["나만 · 다른 채널 대기", invite({ classification: "personal" }), [{ channelId: "other-ch", status: "pending" }], { kind: "openDm", agentMemberId: invite().agentMemberId, pendingSeatChannelId: null }],
  ] as const)("들어온 뒤 다음 자리: %s", (_label, inv, seatRequests, expected) => {
    expect(agentInviteEnteredNext(inv, seatRequests)).toEqual(expected);
  });

  it("초대 목록 이름표: 나만 초대는 주인에게 「○○ · 나만」, 팀 초대는 없음", () => {
    const dir = makeDirectory([
      { id: ME, workspaceId: WS, kind: "human", status: "active", displayName: "이서연", handle: "seoyeon", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 },
    ]);
    expect(agentInviteOwnerBadge(invite({ classification: "personal" }), dir, ME, "나만")).toBe("이서연 · 나만");
    expect(agentInviteOwnerBadge(invite({ classification: "personal" }), dir, OTHER, "나만")).toBe("이서연");
    expect(agentInviteOwnerBadge(invite({ classification: "team" }), dir, ME, "나만")).toBeNull();
    expect(agentInviteOwnerBadge(invite(), dir, ME, "나만")).toBeNull();
  });
});
