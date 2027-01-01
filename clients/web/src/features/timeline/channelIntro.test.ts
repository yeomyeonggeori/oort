import { describe, expect, it } from "vitest";
import {
  EMPTY_ADD_MEMBER_ACTION_KEY,
  EMPTY_WRITE_ACTION_KEY,
} from "@momo/core/features/timeline/model";
import {
  buildChannelIntro as buildIntro,
  shouldShowChannelIntro,
} from "./channelIntro";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { createMessageCopy } from "@momo/core/testkit";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const buildChannelIntro = (input: Omit<Parameters<typeof buildIntro>[0], "formatMessage">) =>
  buildIntro({ ...input, formatMessage: ko });
const EMPTY_ADD_MEMBER_ACTION_LABEL = ko(EMPTY_ADD_MEMBER_ACTION_KEY);
const EMPTY_WRITE_ACTION_LABEL = ko(EMPTY_WRITE_ACTION_KEY);
const CHANNEL_INTRO_STARTED = ko("timeline.channelIntro.channelStarted");
const DM_INTRO_STARTED = ko("timeline.channelIntro.dmStarted");

const DM_DETAIL = "둘만 보는 대화예요.";

describe("shouldShowChannelIntro", () => {
  it("hides while the channel is still loading", () => {
    expect(
      shouldShowChannelIntro({
        status: "loading",
        reachedStart: true,
        messageCount: 0,
      })
    ).toBe(false);
  });

  it("shows on a ready empty channel even before reachedStart is known", () => {
    expect(
      shouldShowChannelIntro({
        status: "ready",
        reachedStart: false,
        messageCount: 0,
      })
    ).toBe(true);
  });

  it("hides mid-history while older pages are still loading", () => {
    expect(
      shouldShowChannelIntro({
        status: "ready",
        reachedStart: false,
        messageCount: 20,
      })
    ).toBe(false);
  });

  it("stays at the start of history once older pages are exhausted", () => {
    expect(
      shouldShowChannelIntro({
        status: "ready",
        reachedStart: true,
        messageCount: 20,
      })
    ).toBe(true);
  });
});

describe("buildChannelIntro", () => {
  it("titles a channel without a hash, quotes the topic, and offers write then add when empty", () => {
    const intro = buildChannelIntro({
      kind: "public",
      name: "엔진",
      topic: "  서버와 클라가 만나는 자리  ",
      peer: null,
      canAddMember: true,
      empty: true,
    });
    expect(intro.surface).toBe("channel");
    expect(intro.icon).toBe("hash");
    expect(intro.title).toBe("엔진");
    expect(intro.title.startsWith("#")).toBe(false);
    expect(intro.body).toBe("서버와 클라가 만나는 자리");
    expect(intro.actions.map((a) => a.kind)).toEqual(["write", "add-member"]);
    expect(intro.actions[0]?.label).toBe(EMPTY_WRITE_ACTION_LABEL);
    expect(intro.actions[1]?.label).toBe(EMPTY_ADD_MEMBER_ACTION_LABEL);
  });

  it("uses the lock glyph on a private channel and generic copy when there is no topic", () => {
    const intro = buildChannelIntro({
      kind: "private",
      name: "김인턴작업",
      peer: null,
      canAddMember: true,
      empty: true,
    });
    expect(intro.icon).toBe("lock");
    expect(intro.body).toContain("나중에 들어온");
    expect(intro.body).not.toMatch(/[—–]/);
  });

  it("보관된 빈 채널은 새 글을 권하는 문장이 없고, 주제는 그대로다 (#8126)", () => {
    const base = { kind: "public" as const, name: "옛-채널", peer: null, canAddMember: false, empty: true, archived: true };
    expect(buildChannelIntro(base).body).toBe("");
    expect(buildChannelIntro({ ...base, topic: "지난 봄 행사" }).body).toBe("지난 봄 행사");
  });

  it("adds the connect-agent action last, only on an empty channel and only when asked (#3697)", () => {
    const base = { kind: "public" as const, name: "general", peer: null, canAddMember: true };
    const on = buildChannelIntro({ ...base, canConnectAgent: true, empty: true });
    expect(on.actions.map((a) => a.kind)).toEqual(["write", "add-member", "connect-agent"]);
    expect(on.actions[2]?.label).toBe("에이전트 연결");
    expect(
      buildChannelIntro({ ...base, empty: true }).actions.map((a) => a.kind)
    ).toEqual(["write", "add-member"]);
    expect(
      buildChannelIntro({ ...base, canConnectAgent: true, empty: false }).actions
    ).toEqual([]);
    expect(
      buildChannelIntro({ ...base, kind: undefined, canConnectAgent: true, empty: true }).actions.length
    ).toBeGreaterThan(0);
  });

  it("hides the add-member card when the role cannot add", () => {
    const intro = buildChannelIntro({
      kind: "public",
      name: "general",
      peer: null,
      canAddMember: false,
      empty: true,
    });
    expect(intro.actions.map((a) => a.kind)).toEqual(["write"]);
  });

  it("drops actions and first-message copy once the channel has history", () => {
    const intro = buildChannelIntro({
      kind: "public",
      name: "general",
      peer: null,
      canAddMember: true,
      empty: false,
    });
    expect(intro.actions).toEqual([]);
    expect(intro.body).toBe(CHANNEL_INTRO_STARTED);
    expect(intro.body).not.toContain("첫");
    expect(intro.title).toBe("general");
  });

  it("keeps a topic as the known fact on a non-empty channel", () => {
    const intro = buildChannelIntro({
      kind: "public",
      name: "엔진",
      topic: "서버와 클라가 만나는 자리",
      peer: null,
      canAddMember: true,
      empty: false,
    });
    expect(intro.actions).toEqual([]);
    expect(intro.body).toBe("서버와 클라가 만나는 자리");
  });

  it("names a DM from channelName (handle included) and restores the DM contract", () => {
    const intro = buildChannelIntro({
      kind: "dm",
      name: "김인턴 @intern-kim",
      peer: { displayName: "김인턴", kind: "human" },
      canAddMember: true,
      empty: true,
    });
    expect(intro.surface).toBe("dm");
    expect(intro.icon).toBe("dm");
    expect(intro.title).toBe("김인턴 @intern-kim");
    expect(intro.title.startsWith("#")).toBe(false);
    expect(intro.isAgent).toBe(false);
    expect(intro.body).toContain("김인턴 님과의 대화를 시작하세요.");
    expect(intro.body).not.toContain(DM_DETAIL);
    expect(intro.body).toBe(intro.body.trim());
    expect(intro.actions.map((a) => a.kind)).toEqual(["write"]);
  });

  it("frames an agent DM as work handed over and marks agent identity", () => {
    const intro = buildChannelIntro({
      kind: "dm",
      name: "김인턴 @kim-intern",
      peer: { displayName: "김인턴", kind: "agent" },
      canAddMember: false,
      empty: true,
    });
    expect(intro.title).toBe("김인턴 @kim-intern");
    expect(intro.isAgent).toBe(true);
    expect(intro.body).toContain("김인턴 님에게 첫 일을 맡겨보세요.");
    expect(intro.body).not.toContain(DM_DETAIL);
    expect(intro.body).toBe(intro.body.trim());
  });

  it("답하지 않을 에이전트와의 빈 대화는 첫 일도 첫 메시지도 권하지 않는다", () => {
    const intro = buildChannelIntro({
      kind: "dm",
      name: "김인턴",
      peer: { displayName: "김인턴", kind: "agent" },
      peerSilent: true,
      canAddMember: false,
      empty: true,
    });
    expect(intro.body).toBe(DM_INTRO_STARTED);
    expect(intro.actions).toEqual([]);
  });

  it("drops first-message copy on a non-empty DM and keeps the contract", () => {
    const intro = buildChannelIntro({
      kind: "dm",
      name: "한지후",
      peer: { displayName: "한지후", kind: "human" },
      canAddMember: false,
      empty: false,
    });
    expect(intro.actions).toEqual([]);
    expect(intro.body).toContain(DM_INTRO_STARTED);
    expect(intro.body).not.toContain(DM_DETAIL);
    expect(intro.body).toBe(intro.body.trim());
    expect(intro.body).not.toContain("첫");
    expect(intro.body).not.toContain("시작하세요");
  });

  // #4912 (S3 묶음 검증 R3). 에이전트가 함께 있는 대화의 소개가 「둘만 봅니다」라고 말하던 자리다. 수는 머리와 같은 사람의 수다(#8126).
  // 비어 있든 기록이 있든 같은 사실을 말한다.
  it("does not tell a group DM that two people see it, empty or with history (#4912)", () => {
    for (const empty of [true, false]) {
      const intro = buildChannelIntro({
        kind: "dm",
        name: "정하윤",
        peer: null,
        canAddMember: false,
        dmGroup: { count: 3, agentCount: 1 },
        empty,
      });
      expect(intro.surface).toBe("dm");
      expect(intro.title).toBe("정하윤");
      expect(intro.body).not.toContain("둘만 봅니다");
      expect(intro.body).not.toContain("이 둘로 고정");
      expect(intro.body).toContain("이 대화에 있는 2명이 함께 봐요.");
      expect(intro.body).toContain("에이전트는 이 대화에 들어온 뒤에 쓴 글만 봐요.");
      expect(intro.body).toContain(empty ? "다이렉트 메시지를 시작하세요." : DM_INTRO_STARTED);
      expect(intro.actions.map((a) => a.kind)).toEqual(empty ? ["write"] : []);
    }
  });

  it("keeps the pair sentence when the group facts say two people or nothing (#4912)", () => {
    const peer = { displayName: "한지후", kind: "human" as const };
    for (const dmGroup of [undefined, null, { count: 2, agentCount: 0 }]) {
      const intro = buildChannelIntro({ kind: "dm", name: "한지후", peer, canAddMember: false, dmGroup, empty: false });
      expect(intro.body).not.toContain(DM_DETAIL);
    expect(intro.body).toBe(intro.body.trim());
    }
  });

  it("falls back to the header's unnamed-channel label, not a dead '이 채널'", () => {
    const intro = buildChannelIntro({
      kind: "public",
      name: "",
      peer: null,
      canAddMember: false,
      empty: true,
    });
    expect(intro.title).toBe("이름 없는 채널");
    expect(intro.title).not.toContain("이 채널");
  });
});
