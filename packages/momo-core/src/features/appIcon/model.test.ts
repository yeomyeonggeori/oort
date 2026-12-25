import { describe, expect, it } from "vitest";
import type { AgentRunSummary, Message, MessageAttachment, RosterMember } from "../../lib/api";
import { appIconPicturesOf, myAppIconPicturesOf } from "./card";
import { appIconMakersFrom, appIconMakerToAsk, appIconWords, canAskForAppIcon, readAppIconResult } from "./model";

const ME = "0a000000-0000-7000-8000-000000000001", COMETTO = "0b000000-0000-7000-8000-000000000002";
const HERMES = "0c000000-0000-7000-8000-000000000003", CLAUDE = "0d000000-0000-7000-8000-000000000004";
const RUN = "0e000000-0000-7000-8000-000000000005", ASK = "0f000000-0000-7000-8000-000000000006";

const member = (id: string, displayName: string, more: Partial<RosterMember> = {}): RosterMember =>
  ({ id, workspaceId: "w", kind: "agent", status: "active", displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [], ...more }) as RosterMember;
const members = [
  member(ME, "나", { kind: "human" }),
  member(CLAUDE, "Claude Code"),
  member(HERMES, "Hermes"),
  member(COMETTO, "코메토", { defaultIdentity: true } as Partial<RosterMember>),
];

const picture = (n: number, more: Partial<MessageAttachment> = {}): MessageAttachment =>
  ({ id: `p${n}`, name: `app-icon-${n}.png`, mime: "image/png", sizeBytes: 10, ...more }) as MessageAttachment;
const four = [picture(3), picture(1), picture(4), picture(2)];
const answer = (more: Partial<Message> = {}): Message =>
  ({
    id: "m", channelId: "c", seq: 9, type: "text", authorMemberId: COMETTO, body: "앱 아이콘 후보를 그려 왔어요.", createdAtMs: 1, attachments: four,
    props: { kind: "app_icon", appIcon: { v: 1, forMemberId: ME }, run_id: RUN, source: "team_ai" }, ...more,
  }) as unknown as Message;

describe("누구에게 부탁하나", () => {
  const body = { agents: [
    { agentMemberId: CLAUDE, makes: "no" },
    { agentMemberId: HERMES.toUpperCase(), makes: "yes" },
    { agentMemberId: COMETTO, makes: "unknown", viaAgentMemberId: HERMES },
    { agentMemberId: "0a000000-0000-7000-8000-0000000000ff", makes: "yes" },
    { agentMemberId: ME, makes: "yes" },
    "x", null, { makes: "yes" },
  ] };

  it("코메토가 맨 앞이고 그다음은 그려 준 쪽부터다. 명부에 없는 것과 사람은 뺀다", () => {
    const makers = appIconMakersFrom(body, members);
    expect(makers.map(({ agent, makes, via }) => [agent.displayName, makes, via?.displayName ?? null])).toEqual([
      ["코메토", "unknown", "Hermes"], ["Hermes", "yes", null], ["Claude Code", "no", null],
    ]);
  });

  it("기본 신원으로 앉지 않은 도우미도 맡길 상대가 있으면 맨 앞이다", () => {
    const plain = members.map((one) => (one.id === COMETTO ? member(COMETTO, "oort 도우미") : one));
    expect(appIconMakersFrom(body, plain)[0]!.agent.displayName).toBe("oort 도우미");
  });

  it("모르는 값은 모르는 것이고, 모양이 다르면 빈 목록이다", () => {
    expect(appIconMakersFrom({ agents: [{ agentMemberId: HERMES, makes: "maybe" }, { agentMemberId: CLAUDE }] }, members).map((m) => m.makes)).toEqual(["unknown", "unknown"]);
    for (const odd of [null, undefined, "x", [], {}, { agents: "x" }, { agents: {} }]) expect(appIconMakersFrom(odd, members)).toEqual([]);
  });

  it("처음에는 코메토, 다음부터는 마지막에 고른 것. 여기서 부탁할 수 없는 것은 골라 두지 않는다", () => {
    const makers = appIconMakersFrom(body, members);
    const name = (last: string | null, list = makers) => appIconMakerToAsk(list, last)?.agent.displayName ?? null;
    expect(name(null)).toBe("코메토");
    expect(name(HERMES.toUpperCase())).toBe("Hermes");
    expect(name(CLAUDE)).toBe("코메토");
    expect(name("gone")).toBe("코메토");
    const closed = makers.map((maker) => (maker.via ? { ...maker, makes: "no" as const } : maker));
    expect(name(null, closed)).toBe("Hermes");
    expect(name(null, closed.filter(({ makes }) => makes === "no"))).toBeNull();
    expect(name(null, [])).toBeNull();
  });
});

describe("무엇을 보내나", () => {
  it("쓴 글 그대로이고, 다시 부탁할 때는 고칠 점이 뒤에 붙는다", () => {
    expect(appIconWords("  눈 오는 밤 ")).toBe("눈 오는 밤");
    expect(appIconWords("눈 오는 밤", " 후드만 파랗게\n")).toBe("눈 오는 밤\n후드만 파랗게");
    expect(appIconWords("눈 오는 밤", "  ")).toBe("눈 오는 밤");
  });

  it("길이는 서버와 같은 셈이다: 빈칸을 접은 2 ~ 1,200자, 이모지는 한 자", () => {
    expect(["", "여", " 여 \n", "여우", "🦊", "🦊🌙"].map(canAskForAppIcon)).toEqual([false, false, false, true, false, true]);
    expect(canAskForAppIcon("가".repeat(1_200))).toBe(true);
    expect(canAskForAppIcon("가".repeat(1_201))).toBe(false);
    expect(canAskForAppIcon(`여${" ".repeat(2_000)}우`)).toBe(true);
  });
});

describe("내 카드인가", () => {
  it("내가 부탁했고 에이전트가 쓴 답이면 그림 넷을 자른 차례로 준다", () => {
    expect(myAppIconPicturesOf(answer(), "agent", ME.toUpperCase())?.map(({ id }) => id)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("남의 부탁 · 사람이 쓴 글 · 모르는 글쓴이 · 지운 글은 카드가 아니다", () => {
    expect(myAppIconPicturesOf(answer(), "agent", HERMES)).toBeNull();
    expect(myAppIconPicturesOf(answer(), "agent", null)).toBeNull();
    expect(myAppIconPicturesOf(answer(), "human", ME)).toBeNull();
    expect(myAppIconPicturesOf(answer(), null, ME)).toBeNull();
    expect(myAppIconPicturesOf(answer({ state: "deleted" }), "agent", ME)).toBeNull();
    for (const appIcon of [undefined, null, "x", {}, { v: 1 }, { v: 1, forMemberId: 7 }]) {
      expect(myAppIconPicturesOf(answer({ props: { kind: "app_icon", appIcon } }), "agent", ME)).toBeNull();
    }
  });

  it("넷이 아니거나 그림이 아닌 것이 섞였거나 모르는 판이면 보통 글이다", () => {
    for (const attachments of [undefined, [], four.slice(1), [...four, picture(5)], [...four.slice(1), picture(2, { mime: "image/svg+xml" })], [...four, picture(5, { mime: "text/plain" })]]) {
      expect(appIconPicturesOf(answer({ attachments }))).toBeNull();
    }
    expect(appIconPicturesOf(answer({ props: { kind: "app_icon", appIcon: { v: 2, forMemberId: ME } } }))).toBeNull();
    expect(appIconPicturesOf(answer({ props: { kind: "expression", appIcon: { v: 1, forMemberId: ME } } }))).toBeNull();
    expect(appIconPicturesOf(answer({ props: undefined }))).toBeNull();
  });
});

describe("답이 어떻게 됐나", () => {
  const ask = { messageId: ASK, agentId: COMETTO };
  const run = (status: AgentRunSummary["status"], id = RUN, triggerMessageId = ASK) => ({ id, status, triggerMessageId });

  it("실행이 안 보이거나 시작하지 않았으면 부탁한 것이고, 도는 동안만 그리는 중이다. 다른 글의 실행은 보지 않는다", () => {
    expect(readAppIconResult(ask, [], [answer()])).toEqual({ kind: "asked" });
    expect(readAppIconResult(ask, [run("succeeded", RUN, "other")], [answer()])).toEqual({ kind: "asked" });
    expect((["queued", "paused", "running", "awaiting_approval"] as const).map((status) => readAppIconResult(ask, [run(status)], []).kind)).toEqual([
      "asked", "asked", "drawing", "drawing",
    ]);
  });

  it("그 실행이 남긴 카드가 있으면 고른다", () => {
    const result = readAppIconResult(ask, [run("succeeded")], [answer({ props: { run_id: "other" } }), answer()]);
    expect(result.kind === "ready" && result.pictures.map(({ id }) => id)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("글로만 답했으면 그 글을, 글도 없이 끝났으면 끝난 것을 말한다", () => {
    const said = answer({ attachments: [], props: { run_id: RUN }, body: " 지금은 앱 아이콘을 더 그릴 수 없어요. " });
    expect(readAppIconResult(ask, [run("succeeded")], [said])).toEqual({ kind: "said", words: "지금은 앱 아이콘을 더 그릴 수 없어요." });
    expect(readAppIconResult(ask, [run("running")], [said])).toEqual({ kind: "drawing" });
    for (const status of ["failed", "cancelled", "timed_out", "succeeded"] as const) {
      expect(readAppIconResult(ask, [run(status)], [])).toEqual({ kind: "ended" });
    }
    expect(readAppIconResult(ask, [run("failed")], [answer({ authorMemberId: HERMES })])).toEqual({ kind: "ended" });
  });
});
