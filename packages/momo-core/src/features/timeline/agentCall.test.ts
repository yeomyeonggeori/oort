import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, supportedLocales, type LocaleService } from "../../i18n";
import { ApiError, type Message, type RosterMember } from "../../lib/api";
import { makeDirectory } from "../workspace/directory";
import { agentCallAbove, agentCallAgainFailure, agentCallView, foldAgentCalls, isAgentCallMessage, type AgentCallView } from "./agentCall";

// 에이전트를 부르는 요청은 상자가 아니라 가운데의 작은 줄 하나다 (#8126, ADR-0217).

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const [CALLER, ASKED, THIRD, COM, DOTS] = [1, 2, 3, 11, 12].map(id) as [string, string, string, string, string];
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

const member = (memberId: string, displayName: string, handle: string, kind: "human" | "agent" = "human"): RosterMember => ({
  id: memberId, workspaceId: "w", kind, status: "active", displayName, handle, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const PEOPLE = [member(CALLER, "정하윤", "hayun"), member(ASKED, "윤서", "yunseo"), member(THIRD, "문태경", "taekyung"), member(COM, "코메토", "cometto", "agent"), member(DOTS, "닷츠", "dots", "agent")];
const directory = makeDirectory(PEOPLE);

let seq = 0;
const message = (over: Partial<Message>): Message => {
  seq += 1;
  return { id: id(1000 + seq), channelId: "c", seq, hlcTs: seq, hlcCount: 0, authorMemberId: CALLER, type: "text", body: "글", createdAtMs: NOW + seq, ...over };
};
/** 새 서버의 카드. `old`면 옛 서버의 모양(묶는 열쇠도 에이전트의 id도 없다). */
function card(over: { target?: string; status?: string; agent?: string; admission?: string; expires?: number; superseded?: string; old?: boolean } = {}): Message {
  const { target = ASKED, status = "pending", agent = COM, admission = "adm-1", expires = NOW + DAY, superseded, old = false } = over;
  const name = agent === COM ? "코메토 (@cometto)" : "닷츠 (@dots)";
  return message({
    type: "approval_request", body: "들이기 허락을 기다려요",
    props: {
      approval_id: id(5000 + seq), run_id: `run-${admission}`, status, expires_at_ms: expires, origin: "dm_agent_admission", target_member_id: target,
      ...(old ? {} : { dm_admission_id: admission, agent_member_id: agent, requested_by: CALLER, waiting_member_ids: [target], ...(superseded ? { superseded_by: superseded } : {}) }),
      action: { id: "dm.agent.admit", required_role: "dm_participant", target_member_id: target, rows: [{ label: "에이전트", value: name }] },
    },
  });
}
const membership = (event: string, agent = COM) =>
  message({ type: "system", body: "코메토가 들어왔어요 · 이후 대화를 봐요", props: { kind: "dm_agent_membership", event, agent_member_id: agent } });
const rows = (...messages: Message[]) => messages.map((m) => ({ kind: "message", key: m.id, message: m }));

let ko: LocaleService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});

type Options = { nowMs?: number; people?: RosterMember[]; decided?: (approvalId: string) => "approved" | "rejected" | undefined; format?: LocaleService["formatMessage"] };
function views(viewer: string, messages: Message[], { nowMs = NOW, people, decided, format = ko }: Options = {}): AgentCallView[] {
  const names = people ? makeDirectory(people) : directory;
  const { items, calls } = foldAgentCalls(rows(...messages), names, viewer);
  return items.flatMap(({ message: m }) => {
    const call = calls.get(m.id.toLowerCase());
    return call ? [agentCallView(call, { formatMessage: format, directory: names, viewerId: viewer, nowMs, decided })] : [];
  });
}
const plain = (view: AgentCallView | undefined) => view?.text.map(({ text }) => text).join("");
const says = (viewer: string, messages: Message[], options?: Options) => views(viewer, messages, options).map(plain);

describe("표의 여덟 칸", () => {
  it("기다리는 동안: 부른 사람은 한 줄뿐이고, 허락할 사람만 물음과 승인을 받는다", () => {
    const wait = card();
    const [caller] = views(CALLER, [wait]);
    expect(plain(caller)).toBe("코메토를 불렀어요 · 윤서 님의 승인을 기다려요");
    expect(caller).toMatchObject({ state: "waiting", agentName: "코메토" });
    expect(caller?.text.filter(({ strong }) => strong).map(({ text }) => text)).toEqual(["코메토"]);
    expect([caller?.approvalId, caller?.scope, caller?.question, caller?.again]).toEqual([undefined, undefined, undefined, undefined]);

    const [asked] = views(ASKED, [wait]);
    expect(plain(asked)).toBe("정하윤 님이 코메토를 부르고 싶어 해요");
    expect(asked).toMatchObject({
      state: "asking", approvalId: wait.props?.approval_id,
      scope: "들어온 뒤의 글과 부른 글 하나만 봐요. 언제든 내보낼 수 있어요.", question: "코메토를 들여도 될까요?",
    });
  });

  it("글 없이 부른 요청은 부른 글 하나 없이 들어온 뒤의 글만 본다고 말한다", () => {
    const invited = message({
      type: "system",
      body: "코메토를 불렀어요",
      props: { kind: "agent_invited", actor_member_id: CALLER, agent_member_id: COM },
    });
    const [asked] = views(ASKED, [invited, card()]);
    expect(asked?.scope).toBe("들어온 뒤의 글만 봐요. 언제든 내보낼 수 있어요.");
  });

  it("들어온 뒤에는 둘 다 같은 한 줄이다", () => {
    const done = card({ status: "approved" });
    expect([says(CALLER, [done]), says(ASKED, [done])]).toEqual([["코메토가 들어왔어요"], ["코메토가 들어왔어요"]]);
  });

  it("거부: 누가 했는지만 말하고 「다시 요청」이 없다", () => {
    const no = card({ status: "rejected" });
    expect([says(CALLER, [no]), says(ASKED, [no])]).toEqual([["윤서 님이 코메토 부르기를 거부했어요"], ["코메토 부르기를 거부했어요"]]);
    expect(views(CALLER, [no])[0]?.again).toBeUndefined();
    expect(views(ASKED, [no])[0]?.again).toBeUndefined();
  });

  it("만료: 「다시 요청」은 부른 사람에게만 있다. 서버가 아직 못 닫은 카드도 시각이 지나면 만료다", () => {
    for (const [late, nowMs] of [[card({ status: "expired" }), NOW], [card(), NOW + DAY]] as const) {
      const [caller] = views(CALLER, [late], { nowMs });
      expect([plain(caller), caller?.again]).toEqual(["코메토 부르기에 답이 없어 만료됐어요", "adm-1"]);
      const [asked] = views(ASKED, [late], { nowMs });
      expect([plain(asked), asked?.again, asked?.approvalId]).toEqual(["코메토 부르기가 시간이 지나 만료됐어요", undefined, undefined]);
    }
  });

  it("다시 요청하는 길이 없는 옛 서버에서는 만료돼도 글뿐이고, 에이전트는 핸들로 찾는다", () => {
    const [caller] = views(CALLER, [card({ status: "expired", old: true })]);
    expect([plain(caller), caller?.again]).toEqual(["코메토 부르기에 답이 없어 만료됐어요", undefined]);
    expect(views(ASKED, [card({ old: true })])[0]).toMatchObject({ state: "asking", agent: { id: COM } });
  });

  it("거둔 부름은 한 줄로 끝난다", () => {
    expect(says(CALLER, [card({ status: "cancelled" })])).toEqual(["코메토를 부르는 요청이 취소됐어요"]);
  });
});

describe("이름과 사람 수", () => {
  it("이름을 모르는 사람은 지어내지 않는다", () => {
    const people = PEOPLE.filter((m) => m.id !== ASKED && m.id !== CALLER).concat(member(ASKED, " ", "blank"));
    expect(says(CALLER, [card()], { people })).toEqual(["코메토를 불렀어요 · 승인을 기다려요"]);
    expect(says(ASKED, [card()], { people })).toEqual(["누군가 코메토를 부르고 싶어 해요"]);
    expect(says(CALLER, [card({ status: "rejected" })], { people })).toEqual(["코메토 부르기가 거부됐어요"]);
  });

  it("에이전트가 이름을 바꾸면 지금 이름으로, 조사도 그 이름에 맞춘다. 명부에 없으면 카드에 적힌 이름이다", () => {
    const people = PEOPLE.map((m) => (m.id === COM ? { ...m, displayName: "별똥" } : m));
    expect(says(CALLER, [card()], { people })).toEqual(["별똥을 불렀어요 · 윤서 님의 승인을 기다려요"]);
    expect(says(CALLER, [card({ status: "approved" })], { people })).toEqual(["별똥이 들어왔어요"]);
    expect(says(CALLER, [card()], { people: PEOPLE.filter((m) => m.id !== COM) })).toEqual(["코메토를 불렀어요 · 윤서 님의 승인을 기다려요"]);
  });

  it("셋 이상의 대화: 카드가 여러 장이어도 줄은 하나이고, 남은 사람만 센다", () => {
    const both = [card(), card({ target: THIRD })];
    expect(says(CALLER, both)).toEqual(["코메토를 불렀어요 · 윤서 님 외 1명의 승인을 기다려요"]);
    // 허락할 사람마다 제 카드가 남는다: 인박스와 알림이 그 글로 데려온다.
    for (const [viewer, own] of [[ASKED, both[0]!], [THIRD, both[1]!]] as const) {
      expect(views(viewer, both).map((view) => view.approvalId)).toEqual([own.props?.approval_id]);
      expect(foldAgentCalls(rows(...both), directory, viewer).items.map(({ message: m }) => m.id)).toEqual([own.id]);
    }
    const half = [card({ status: "approved" }), card({ target: THIRD })];
    expect(says(CALLER, half)).toEqual(["코메토를 불렀어요 · 문태경 님의 승인을 기다려요"]);
    expect(says(ASKED, half)).toEqual(["코메토를 부르는 중이에요 · 문태경 님의 승인을 기다려요"]);
    expect(says(THIRD, [card({ status: "rejected" }), card({ target: THIRD, status: "cancelled" })])).toEqual(["윤서 님이 코메토 부르기를 거부했어요"]);
  });

  it("에이전트 둘을 부르면 줄도 둘이다", () => {
    expect(says(CALLER, [card(), card({ agent: DOTS, admission: "adm-2" })])).toEqual([
      "코메토를 불렀어요 · 윤서 님의 승인을 기다려요", "닷츠를 불렀어요 · 윤서 님의 승인을 기다려요",
    ]);
  });
});

describe("같은 말은 한 번만", () => {
  const ids = (messages: Message[], viewer = CALLER) => foldAgentCalls(rows(...messages), directory, viewer).items.map(({ message: m }) => m.id);

  it("카드가 있으면 들어왔다는 줄은 접히고, 카드가 옛 모습이어도 들어왔다고 말한다", () => {
    const list = [card(), membership("joined")];
    expect(ids(list)).toEqual([list[0]!.id]);
    expect(says(CALLER, list)).toEqual(["코메토가 들어왔어요"]);
  });

  it("카드가 안 읽힌 옛 글이면 들어왔다는 줄이 그대로 서고, 다른 에이전트의 줄은 가져가지 않는다", () => {
    const alone = [membership("joined")];
    expect(ids(alone)).toEqual([alone[0]!.id]);
    const other = [card({ status: "approved" }), membership("joined", DOTS)];
    expect(ids(other)).toEqual(other.map((m) => m.id));
  });

  it("내보낸 뒤 다시 들어온 줄은 남는다", () => {
    const list = [card({ status: "approved" }), membership("joined"), membership("removed"), membership("joined")];
    expect(ids(list)).toEqual([list[0]!.id, list[2]!.id, list[3]!.id]);
    // 거부된 부름은 나중에 다른 길로 들어온 줄을 가져가지 않는다.
    const no = [card({ status: "rejected" }), membership("joined")];
    expect(ids(no)).toEqual(no.map((m) => m.id));
  });

  it("다시 요청한 지난 부름은 보이지 않고 새 부름만 선다", () => {
    const list = [card({ status: "expired", superseded: "adm-2" }), message({}), card({ admission: "adm-2" })];
    expect(ids(list)).toEqual([list[1]!.id, list[2]!.id]);
    expect(says(CALLER, list)).toEqual(["코메토를 불렀어요 · 윤서 님의 승인을 기다려요"]);
  });

  it("부름이 없는 대화는 받은 배열 그대로이고, 다른 승인 카드 · 지워진 카드 · 흉내 낸 글은 줄이 아니다", () => {
    const list = rows(message({}), message({ type: "approval_request", props: { approval_id: "a", action: { id: "channel.create", rows: [] } } }));
    expect(foldAgentCalls(list, directory, CALLER).items).toBe(list);
    expect(isAgentCallMessage(card())).toBe(true);
    expect([list[1]!.message, { ...card(), state: "deleted" as const }, { ...card(), type: "text" as const }].map(isAgentCallMessage)).toEqual([false, false, false]);
  });

  it("가린 글은 접지 않는다", () => {
    const [mine, theirs] = [card(), card({ target: THIRD })];
    const list = [{ kind: "message", message: mine, hidden: { open: false } }, { kind: "message", message: theirs }];
    expect(foldAgentCalls(list, directory, CALLER).items).toEqual(list);
  });
});

describe("한 부름은 한 줄이다: 글 없이 불렀다는 줄", () => {
  const called = (agent = COM, by = CALLER) =>
    message({ type: "system", body: "정하윤님이 코메토를 이 대화에 부르고 싶어 해요", props: { kind: "agent_invited", actor_member_id: by, agent_member_id: agent } });
  const ids = (messages: Message[], viewer = CALLER) => foldAgentCalls(rows(...messages), directory, viewer).items.map(({ message: m }) => m.id);

  it("바로 뒤의 카드와 짝이라 카드의 줄만 남는다. 들어온 뒤에도, 셋이 있는 대화에서도 하나다", () => {
    const list = [called(), card()];
    for (const viewer of [CALLER, ASKED]) expect(ids(list, viewer)).toEqual([list[1]!.id]);
    const done = [called(), card({ status: "approved" }), membership("joined")];
    expect(ids(done)).toEqual([done[1]!.id]);
    const group = [called(), card(), card({ target: THIRD })];
    expect(ids(group)).toEqual([group[1]!.id]);
  });

  it("다시 요청해서 빠진 카드도 짝이고, 새 줄은 여전히 들어온 뒤의 글만 본다고 말한다", () => {
    const again = [called(), card({ status: "expired", superseded: "adm-2" }), message({}), card({ admission: "adm-2" })];
    expect(ids(again)).toEqual([again[2]!.id, again[3]!.id]);
    expect(views(ASKED, again)[0]?.scope).toBe("들어온 뒤의 글만 봐요. 언제든 내보낼 수 있어요.");
    // 새 카드가 아직 안 읽혔어도 빠진 카드가 처음 줄을 가져간다.
    expect(ids([called(), card({ status: "expired", superseded: "adm-2" })])).toEqual([]);
  });

  it("카드가 없으면(허락을 묻지 않고 들어왔거나 카드가 안 읽혔다) 줄이 그대로 선다", () => {
    const alone = [called(), membership("joined")];
    expect(ids(alone)).toEqual(alone.map((m) => m.id));
  });

  it("부른 사람이나 에이전트가 다르면 짝이 아니다. 부른 사람을 적지 않은 옛 카드는 아무 줄도 가져가지 않는다", () => {
    for (const list of [[called(DOTS), card()], [called(COM, THIRD), card()], [called(), card({ old: true })]]) expect(ids(list)).toEqual(list.map((m) => m.id));
  });

  it("한 부름은 한 줄만 가져간다: 두 번 불렀으면 두 줄이 제 카드와 짝이고, 카드 없는 줄은 남는다", () => {
    const twice = [called(), card({ status: "rejected" }), called(), card({ admission: "adm-2" })];
    expect(ids(twice)).toEqual([twice[1]!.id, twice[3]!.id]);
    const extra = [called(), called(), card(), card({ target: THIRD })];
    expect(ids(extra)).toEqual([extra[0]!.id, extra[2]!.id]);
  });
});

it("방금 낸 결정은 서버가 카드를 고쳐 주기 전에도 줄에 보인다", () => {
  const wait = [card()];
  expect(says(ASKED, wait, { decided: () => "approved" })).toEqual(["코메토가 들어왔어요"]);
  expect(says(ASKED, wait, { decided: () => "rejected" })).toEqual(["코메토 부르기를 거부했어요"]);
  const group = [card(), card({ target: THIRD })];
  const mine = String(group[0]!.props?.approval_id);
  expect(says(ASKED, group, { decided: (approval) => (approval === mine ? "approved" : undefined) })).toEqual(["코메토를 부르는 중이에요 · 문태경 님의 승인을 기다려요"]);
});

it("다시 요청이 안 됐을 때: 이미 새 요청이 섰으면 할 말이 없고, 나머지는 까닭을 말한다", () => {
  const says_ = (code?: string) => agentCallAgainFailure(new ApiError(409, "x", code), ko);
  expect(says_("dm_agent_request_waiting")).toBeNull();
  expect(says_("dm_agent_request_not_expired")).toBeNull();
  expect(says_("dm_agent_request_limit")).toContain("횟수");
  expect(says_("dm_agent_request_declined")).toContain("거절");
  expect(says_("dm_agent_call_deleted")).toContain("부른 글이 지워져서");
  expect(says_()).toBe("다시 요청하지 못했어요. 잠시 뒤에 다시 해 주세요.");
  expect(agentCallAgainFailure(new Error("offline"), ko)).toBe("다시 요청하지 못했어요. 잠시 뒤에 다시 해 주세요.");
});

it("일곱 언어 모두 이름을 싣고 빈 자리나 자리표시가 없다", async () => {
  for (const locale of supportedLocales) {
    const format = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) }).formatMessage;
    const all = [
      views(CALLER, [card()], { format }), views(ASKED, [card()], { format }), views(CALLER, [card(), card({ target: THIRD })], { format }),
      ...["approved", "rejected", "expired", "cancelled"].map((status) => views(CALLER, [card({ status })], { format })),
    ].map(([view]) => view!);
    expect(plain(all[0]), locale).toContain("코메토");
    expect(plain(all[0]), locale).toContain("윤서");
    expect(plain(all[1]), locale).toContain("정하윤");
    expect(plain(all[2]), locale).toContain("1");
    for (const view of all) expect(`${plain(view)}${view.scope ?? ""}${view.question ?? ""}`, locale).not.toMatch(/[{}\u2068\u2069]|undefined/);
  }
});

it("내 답을 기다리는 줄이 다른 글에 밀려 올라갔을 때만 그 글로 데려간다", () => {
  const call = card();
  const above = (viewer: string, after: number, first = call, nowMs = NOW) => {
    const folded = foldAgentCalls(rows(message({}), first, ...Array.from({ length: after }, () => message({}))), directory, viewer);
    return agentCallAbove(folded.items, folded.calls, viewer, nowMs)?.id;
  };
  expect(above(ASKED, 5)).toBe(call.id);
  expect(above(ASKED, 4)).toBeUndefined(); // 바닥에서도 보인다
  expect(above(CALLER, 5)).toBeUndefined();
  expect(above(ASKED, 5, card({ status: "rejected" }))).toBeUndefined();
  expect(above(ASKED, 5, call, NOW + 2 * DAY)).toBeUndefined();
});
