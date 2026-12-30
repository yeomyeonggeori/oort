import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { DOORBELL_PRECHECK_ITEMS, DOORBELL_PRECHECK_NOTE } from "./doorbell";
import { EXTERNAL_PICKER_COPY, externalPresetCards, externalPresetSeed, numberedIdentitySeed } from "./externalPresets";

describe("externalPresetCards (#3523)", () => {
  it("추천은 감지가 앱을 봤을 때만 그록봇에 붙는다", () => {
    const detected = externalPresetCards("detected");
    expect(detected.filter((c) => c.recommended).map((c) => c.id)).toEqual(["grok"]);
    expect(detected[0]?.badge).toBe(EXTERNAL_PICKER_COPY.recommendedBadge);
    expect(detected[0]?.note).toContain(EXTERNAL_PICKER_COPY.detectedNote);
    for (const mode of ["not-found", "unavailable"] as const) {
      const cards = externalPresetCards(mode);
      expect(cards.some((c) => c.recommended || c.badge === EXTERNAL_PICKER_COPY.recommendedBadge)).toBe(false);
    }
  });

  it("웹(감지 없음)에서도 그록봇·일반 프리셋은 고를 수 있고 감지 문구가 없다", () => {
    const cards = externalPresetCards("unavailable");
    expect(cards.filter((c) => c.state === "available").map((c) => c.id)).toEqual(["grok", "generic"]);
    expect(cards[0]?.note).not.toContain("찾");
  });

  it("못 찾았을 때는 없다고 단정하지 않고 이 컴퓨터에서만 못 찾았다고 말한다", () => {
    const note = externalPresetCards("not-found")[0]?.note ?? "";
    expect(note).toContain("이 컴퓨터에서는 앱을 찾지 못했어요");
    expect(note).toContain("그대로 이어가도 돼요");
  });

  it("dots 는 곧 지원으로 고를 수 없고 위저드 시작 값이 없다", () => {
    const dots = externalPresetCards("detected").find((c) => c.id === "dots");
    expect(dots).toMatchObject({ state: "soon", recommended: false, badge: "곧 지원" });
    expect(externalPresetSeed("generic")).toEqual({ displayName: "", handle: "" });
  });

  it("서버가 로그인으로 붙는 문을 열면 닷츠도 고를 수 있고, 다른 줄은 그대로다 (#8092)", () => {
    const formatMessage = createMessageCopy({ messageLocale: "ko-KR", catalog });
    const open = externalPresetCards("detected", { formatMessage });
    expect(open.at(-1)).toEqual({
      id: "dots", title: "닷츠", note: "고른 채널의 지난 대화까지 · OpenAI", state: "available", recommended: false, badge: null,
    });
    expect(open.slice(0, -1)).toEqual(externalPresetCards("detected", null).slice(0, -1));
  });

  it("서버가 초대를 받으면 뮤즈가 서고 다른 줄은 그대로다. 초대할 채널이 없으면 까닭을 말하고 잠긴다 (#8092)", () => {
    const formatMessage = createMessageCopy({ messageLocale: "ko-KR", catalog });
    const without = externalPresetCards("detected");
    const cards = externalPresetCards("detected", null, { formatMessage, blocked: null });
    expect(cards.map((card) => card.id)).toEqual(["grok", "generic", "muse", "dots"]);
    expect(cards.filter((card) => card.id !== "muse")).toEqual(without);
    expect(cards[2]).toEqual({ id: "muse", title: "뮤즈", note: "부른 글과 이어진 답만 읽어요", state: "available", recommended: false, badge: null });
    expect(externalPresetCards("detected", null, { formatMessage, blocked: "hostedAgents.invite.channelHasGuests" })[2]).toMatchObject({
      note: "게스트가 있는 채널에는 초대할 수 없어요.", state: "soon",
    });
  });

  it("그록봇 시작 값은 감지 서명의 이름과 같다", () => {
    expect(externalPresetSeed("grok")).toEqual({ displayName: "그록봇", handle: "grokbot" });
  });
});

describe("초인종 사전 점검 문구 (#3523 · #7467)", () => {
  it("켜졌다고 단정하지 않고 준비물 셋과 서버는 미리 확인할 수 없다는 한 줄을 둔다", () => {
    expect(DOORBELL_PRECHECK_ITEMS).toHaveLength(3);
    expect(DOORBELL_PRECHECK_ITEMS[0]).toContain("MOMO_DOORBELL_ENABLED");
    expect(DOORBELL_PRECHECK_NOTE).toContain("초인종");
    expect(DOORBELL_PRECHECK_NOTE).toContain("미리 확인할 수 없어요");
  });
});

describe("채널에서 연 연결의 저절로 채운 이름 (#8037)", () => {
  const member = (displayName: string, handle: string) => ({ displayName, handle });

  it("겹치지 않으면 번호 없이, 종류의 핸들을 쓴다", () => {
    expect(numberedIdentitySeed("generic", "에이전트", [])).toEqual({
      displayName: "에이전트",
      handle: "agent",
      number: 1,
    });
    expect(numberedIdentitySeed("grok", "그록봇", [])).toEqual({
      displayName: "그록봇",
      handle: "grokbot",
      number: 1,
    });
  });

  it("이름이나 핸들 어느 쪽이 겹쳐도 둘에 같은 번호를 붙인다(대소문자 무시)", () => {
    expect(numberedIdentitySeed("generic", "Agent", [member("도우미", "AGENT")])).toMatchObject({
      displayName: "Agent 2",
      handle: "agent-2",
    });
    expect(
      numberedIdentitySeed("generic", "Agent", [member("agent", "helper"), member("x", "agent-2")])
    ).toMatchObject({ displayName: "Agent 3", handle: "agent-3" });
  });

  it("서버만 아는 겹침은 다음 번호부터 다시 찾는다", () => {
    expect(numberedIdentitySeed("generic", "Agent", [member("x", "agent-3")], 3)).toMatchObject({
      handle: "agent-4",
      number: 4,
    });
  });
});
