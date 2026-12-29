import { describe, expect, it } from "vitest";
import type { Message } from "../../lib/api";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as esCatalog } from "../../i18n/generated/es-419";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as jaCatalog } from "../../i18n/generated/ja-JP";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "../../i18n/generated/zh-Hant";
import { TIMELINE_CARD_LEDGER } from "./cardLedger";
import { isSystemLine, systemLineFaceMemberId, systemLineText } from "./systemLine";

// #8126 — 서버가 방에 알리는 줄은 작성자 칸의 사람이 한 말이 아니다. props는 서버가 싣는 모양 그대로다(`dm_agents.rs` · `dm.rs`).

const CATALOGS = {
  "ko-KR": koCatalog, "en-US": enCatalog, "ja-JP": jaCatalog, "zh-Hans": zhHansCatalog, "zh-Hant": zhHantCatalog, "es-419": esCatalog, "fr-FR": frCatalog,
} as const;
type Tag = keyof typeof CATALOGS;
const TAGS = Object.keys(CATALOGS) as Tag[];

function formatOf(tag: Tag) {
  const service = createLocaleService(resolveLocaleContext(tag, { languages: [tag], timeZone: "Asia/Seoul" }));
  service.updateContext({ ...service.context, messageLocale: tag, catalog: CATALOGS[tag] });
  return service.formatMessage;
}

const ADMITTER = "00000000-0000-7000-8000-000000000101";
const COMETTO = "00000000-0000-7000-8000-000000000201";
const INTERN = "00000000-0000-7000-8000-000000000202";
const GONE = "00000000-0000-7000-8000-000000000299";
const NAMES: Record<string, string> = { [ADMITTER]: "박도윤", [COMETTO]: "코메토", [INTERN]: "김인턴" };
const nameOf = (id: string) => NAMES[id];

const line = (body: string | undefined, props: Record<string, unknown> | undefined, over: Partial<Message> = {}) => ({
  type: "system" as Message["type"], state: "sent" as Message["state"], authorMemberId: ADMITTER, body, props, ...over,
});
const say = (message: ReturnType<typeof line>, tag: Tag = "ko-KR") => systemLineText(message, formatOf(tag), nameOf);

const joined = (agent: string, body = "코메토이 들어왔어요 · 이후 대화를 봐요") =>
  line(body, { kind: "dm_agent_membership", agent_member_id: agent, event: "joined" });
const removed = (agent: string) =>
  line("코메토을 내보냈어요 · 이제 이 대화를 보지 못해요", { kind: "dm_agent_membership", agent_member_id: agent, event: "removed" });
/** 서버의 본문은 한국어로 굳어 있고 낱말도 스위치와 다르다(`dm_agent_answers.rs`). */
const answers = (agent: string, mode: unknown) =>
  line("코메토는 이제 이어 쓴 글에도 답해요", { kind: "dm_agent_membership", agent_member_id: agent, event: "answer_mode", answer_mode: mode });
const speaker = (state: unknown, agent: string = COMETTO, actor: string = ADMITTER, body = "박도윤 님이 켰어요. 이제 부르지 않아도 코메토가 답해요") =>
  line(body, { kind: "dm_agent_membership", event: "speaker", speaker: state, agent_member_id: agent, actor_member_id: actor });
const renamed = (name: string | null) =>
  line("박도윤님이 이름을 \"옛 이름\"로 바꿨어요", { kind: "renamed", actor_member_id: ADMITTER, old_name: null, new_name: name });

const FIVE: [string, ReturnType<typeof line>, string][] = [
  ["들어옴", joined(COMETTO), "코메토가 들어왔어요"],
  ["내보냄", removed(COMETTO), "코메토를 내보냈어요"],
  ["태그 없이도 답하기 켬", answers(COMETTO, "follow_up"), "코메토가 이제 태그 없이도 답해요"],
  ["태그 없이도 답하기 끔", answers(COMETTO, "called_only"), "코메토는 이제 부를 때만 답해요"],
  ["부르지 않아도 답하기 켬", speaker("on"), "박도윤 님이 켰어요. 이제 부르지 않아도 코메토가 답해요"],
  ["부르지 않아도 답하기 끔", speaker("off", COMETTO, ADMITTER, "박도윤 님이 껐어요. 이제 부를 때만 답해요"), "박도윤 님이 껐어요. 이제 부를 때만 답해요"],
  ["부름", line("박도윤님이 코메토를 이 대화에 부르고 싶어 해요", { kind: "agent_invited", actor_member_id: ADMITTER, agent_member_id: COMETTO }), "박도윤 님이 코메토를 불렀어요"],
  ["만듦", line("박도윤님이 이 대화를 만들었어요", { kind: "group_created", actor_member_id: ADMITTER }), "박도윤 님이 이 대화를 만들었어요"],
  ["이름 바꿈", renamed("출시방"), "박도윤 님이 대화 이름을 「출시방」으로 바꿨어요"],
  ["이름 지움", renamed(null), "박도윤 님이 대화 이름을 지웠어요"],
  ["나감", line("박도윤님이 나갔어요", { kind: "member_left", actor_member_id: ADMITTER }), "박도윤 님이 나갔어요"],
];

describe("isSystemLine", () => {
  it.each(FIVE)("%s은 줄이다", (_name, message, text) => {
    expect(isSystemLine(message)).toBe(true);
    expect(say(message)).toBe(text);
  });

  it.each(FIVE)("%s을 사람이 흉내 낸 글은 줄이 아니다", (_name, message) => {
    expect(isSystemLine({ ...message, type: "text" })).toBe(false);
  });

  it("지금까지의 줄도 그대로 줄이다: 실행 중단 · 초대로 들어온 에이전트 · 외부 알림 안내 · 모르는 판의 허들", () => {
    const cancelled = line("사람이 실행을 중단했어요.", { kind: "agent_run_cancelled" });
    expect([isSystemLine(cancelled), say(cancelled)]).toEqual([true, "사람이 실행을 중단했어요."]);
    const arrival = line("「코메토」 에이전트가 초대를 받고 들어왔어요.", { source: "server.agent_invite.v1", agent_member_id: COMETTO, invited_by_member_id: ADMITTER });
    expect([isSystemLine(arrival), say(arrival)]).toEqual([true, "박도윤 님이 코메토를 초대했어요"]);
    const notice = line(undefined, { kind: "event_subscription_channel_notice", action: "detached" });
    expect([isSystemLine(notice), say(notice)]).toEqual([true, "박도윤 님이 이 비공개 채널의 외부 알림을 해제했어요"]);
    const huddle = line("허들을 시작했어요", { kind: "huddle", v: 99 });
    expect([isSystemLine(huddle), say(huddle)]).toEqual([true, "허들을 시작했어요"]);
  });

  it("에이전트의 말과 제 카드가 있는 글은 행으로 남는다", () => {
    for (const props of [
      { kind: "agent_paused", agent_member_id: COMETTO },
      { kind: "agent_hosted_skip", source: "server.hosted_agent.notice.v1" },
      { kind: "agent_run_timed_out" },
      { kind: "a2a_blocked" },
      { kind: "work_session_idle", session_id: "s", owner_member_id: ADMITTER },
      { kind: "work_session_notice" },
      // 실패한 턴과 종류 없는 서버 안내는 `kind` 없이 온다.
      { schema: "momo.agent_gateway.timeline.v0", source: "hermes_gateway", status: "failed" },
      { source: "server.teammate_forward.v1", agent_member_id: COMETTO },
      // 증거가 어긋난 외부 알림 안내는 안내가 아니다.
      { kind: "outbound_private_stopped", actorName: "관리자" },
      { kind: "event_subscription_channel_notice", action: "다른 것" },
    ]) {
      expect(isSystemLine(line("서버 본문", props)), JSON.stringify(props)).toBe(false);
    }
    expect(isSystemLine(line("본문", undefined))).toBe(false);
    expect(isSystemLine(line("본문", {}))).toBe(false);
    expect(isSystemLine(line("본문", { kind: ["group_created"] }))).toBe(false);
  });

  it("그릴 말이 없거나 지워진 글은 줄이 아니다", () => {
    expect(isSystemLine(line(undefined, { kind: "group_created" }))).toBe(false);
    expect(isSystemLine(line("  ", { kind: "group_created" }))).toBe(false);
    expect(isSystemLine(line("본문", { kind: "group_created" }, { state: "deleted" }))).toBe(false);
  });

  it("모르는 종류도 줄이고, 서버 본문을 그대로 말한다. 서버의 표식이 없으면 남긴 사람을 함께 말한다", () => {
    const next = line("방의 주제를 바꿨어요", { kind: "a_kind_from_a_newer_server" });
    expect(isSystemLine(next)).toBe(true);
    expect(say(next)).toBe("박도윤 · 방의 주제를 바꿨어요");
    expect(say({ ...next, authorMemberId: GONE })).toBe("나간 멤버 · 방의 주제를 바꿨어요");
    const marked = line("방의 주제를 바꿨어요", { kind: "a_kind_from_a_newer_server", source: "server.room.v1" });
    expect([isSystemLine(marked), say(marked)]).toEqual([true, "방의 주제를 바꿨어요"]);
  });

  it("서버만 쓰는 종류는 모두 줄인지 행인지 정해져 있다", () => {
    const { cards, otherServerOnlyPropsKinds } = TIMELINE_CARD_LEDGER;
    const reserved = [...otherServerOnlyPropsKinds, ...Object.values(cards).flatMap((card) => ("serverOnlyPropsKinds" in card ? card.serverOnlyPropsKinds : []))];
    expect(reserved.length).toBeGreaterThan(20);
    for (const kind of reserved) {
      const message = line("서버 본문", { kind }, { authorMemberId: GONE });
      if (isSystemLine(message)) expect(say(message), `${kind}는 모르는 종류로 떨어졌다`).toBe("서버 본문");
    }
  });
});

describe("systemLineText", () => {
  it("조사는 이름의 끝소리를 따른다", () => {
    expect(say(joined(INTERN))).toBe("김인턴이 들어왔어요");
    expect(say(removed(INTERN))).toBe("김인턴을 내보냈어요");
    expect(say(renamed("디자인 회의"))).toBe("박도윤 님이 대화 이름을 「디자인 회의」로 바꿨어요");
    expect([say(answers(INTERN, "follow_up")), say(answers(INTERN, "called_only"))]).toEqual(["김인턴이 이제 태그 없이도 답해요", "김인턴은 이제 부를 때만 답해요"]);
  });

  it("「태그 없이도 답하기」의 줄은 스위치의 이름과 같은 낱말을 쓰고, 나간 에이전트여도 보는 사람의 언어다 (#8097)", () => {
    const word: Record<Tag, string> = { "ko-KR": "태그 없이도", "en-US": "without a tag", "ja-JP": "タグなしでも", "zh-Hans": "不用标记也", "zh-Hant": "不用標記也", "es-419": "sin etiqueta", "fr-FR": "sans mention" };
    for (const tag of TAGS) {
      expect(formatOf(tag)("chat.dmAgents.answerAll").toLowerCase(), tag).toContain(word[tag].toLowerCase());
      expect(say(answers(COMETTO, "follow_up"), tag), tag).toContain(word[tag]);
      expect(say(answers(COMETTO, "called_only"), tag), tag).not.toContain(word[tag]);
      if (tag === "ko-KR") continue;
      for (const mode of ["follow_up", "called_only"]) expect(say(answers(GONE, mode), tag), `${tag} ${mode}`).not.toMatch(/[\uAC00-\uD7A3]/);
    }
    // 이 앱이 모르는 값이면 지어내지 않는다.
    expect(say(answers(COMETTO, "a_newer_mode"))).toBe("코메토는 이제 이어 쓴 글에도 답해요");
  });

  it("이름을 모르면 서버 본문으로 물러나고, 들어온 줄에 「이후 대화를 봐요」를 남기지 않는다", () => {
    expect(say(joined(GONE))).toBe("코메토이 들어왔어요");
    expect(say(removed(GONE))).toBe("코메토을 내보냈어요");
    expect(say(joined(GONE, "코메토가 들어왔어요"))).toBe("코메토가 들어왔어요");
    expect(say(line("누군가 나갔어요", { kind: "member_left", actor_member_id: GONE }))).toBe("누군가 나갔어요");
    expect(say(line("서버 본문", { kind: "dm_agent_membership", agent_member_id: COMETTO, event: "다른 일" }))).toBe("서버 본문");
  });

  // 되돌리면 빨개지는 줄: `systemLine.ts`의 `event === "speaker"` 켬 · 끔 · 이름 모름 분기와 `systemLineFaceMemberId`를 빼면 실패한다.
  it("부르지 않아도 답하기 줄: 켬은 이름과 조사를 맞추고, 끔은 끈 사람으로 말하며, 이름을 모르면 서버 글을 그대로 쓴다", () => {
    expect(say(speaker("on", INTERN, ADMITTER))).toBe("박도윤 님이 켰어요. 이제 부르지 않아도 김인턴이 답해요");
    expect(say(speaker("off", INTERN, ADMITTER, "서버 끔 문장"))).toBe("박도윤 님이 껐어요. 이제 부를 때만 답해요");
    expect(say(speaker("on", GONE, ADMITTER, "서버 켬 문장"))).toBe("서버 켬 문장");
    expect(say(speaker("on", COMETTO, GONE, "서버 켬 문장"))).toBe("서버 켬 문장");
    expect(say(speaker("off", COMETTO, GONE, "서버 끔 문장"))).toBe("서버 끔 문장");
    expect(say(speaker("unknown", COMETTO, ADMITTER, "서버 문장"))).toBe("서버 문장");

    expect(systemLineFaceMemberId(speaker("on", COMETTO))).toBe(COMETTO);
    expect(systemLineFaceMemberId(speaker("off", COMETTO))).toBeNull();
    expect(systemLineFaceMemberId(joined(COMETTO))).toBeNull();
    expect(systemLineFaceMemberId({ ...speaker("on", COMETTO), type: "text" })).toBeNull();
  });

  it.each(TAGS.filter((tag) => tag !== "ko-KR"))("%s: 서버의 한국어 본문이 섞이지 않는다", (tag) => {
    const names: Record<string, string> = { [ADMITTER]: "Dana", [COMETTO]: "Cometto" };
    for (const [name, message] of FIVE) {
      const over = name === "이름 바꿈" ? { ...message, props: { ...message.props, new_name: "Launch" } } : message;
      const text = systemLineText(over, formatOf(tag), (id) => names[id]);
      expect(text, name).toMatch(/Dana|Cometto/);
      expect(text, name).not.toMatch(/[\uAC00-\uD7A3]/);
    }
  });
});
