import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { DOORBELL_PRECHECK_ITEMS, DOORBELL_PRECHECK_NOTE } from "./doorbell";
import { externalPresetCards, externalPresetSeed, numberedIdentitySeed } from "./externalPresets";

describe("externalPresetCards (#3523)", () => {
  const formatMessage = createMessageCopy({ messageLocale: "ko-KR", catalog });
  const cards = (over: Partial<Parameters<typeof externalPresetCards>[0]> = {}) =>
    externalPresetCards({ detection: "unavailable", formatMessage, dots: "open", muse: { blocked: null }, ...over });

  it("부르면 깨어나는 닷츠 · 그록봇이 먼저이고, 열어 둔 동안에만 답하는 뮤즈가 끝이다 (#8092)", () => {
    expect(cards().map((card) => card.id)).toEqual(["dots", "grok", "generic", "muse"]);
    expect(cards().every((card) => card.state === "available")).toBe(true);
    expect(cards().at(-1)?.note).toBe("열어 둔 동안에만 답해요");
    expect(cards({ muse: null }).map((card) => card.id)).toEqual(["dots", "grok", "generic"]);
  });

  it("추천은 감지가 앱을 봤을 때만 그록봇에 붙고, 못 찾은 것은 말하지 않는다", () => {
    expect(cards({ detection: "detected" }).filter((card) => card.recommended).map((card) => card.id)).toEqual(["grok"]);
    for (const detection of ["not-found", "unavailable"] as const) {
      expect(cards({ detection }).some((card) => card.recommended)).toBe(false);
      expect(cards({ detection })[1]?.note).toBeNull();
    }
  });

  it("닷츠는 서버가 로그인으로 붙는 문을 열었을 때만 고를 수 있고, 모르는 동안에는 잠긴 채 읽는 중이다", () => {
    expect(cards()[0]).toEqual({ id: "dots", title: "닷츠", note: null, state: "available", recommended: false });
    expect(cards({ dots: "closed" })[0]).toMatchObject({ state: "soon", note: "이 서버는 아직 닷츠를 받지 않아요" });
    expect(cards({ dots: "checking" })[0]?.state).toBe("soon");
    expect(cards({ dots: "checking" })[0]?.note).not.toContain("받지 않아요");
  });

  it("초대할 채널이 없으면 뮤즈가 까닭을 말하고 잠긴다", () => {
    expect(cards({ muse: { blocked: "hostedAgents.invite.channelHasGuests" } }).at(-1)).toMatchObject({
      note: "게스트가 있는 채널에는 초대할 수 없어요.", state: "soon",
    });
  });

  it("그록봇 시작 값은 감지 서명의 이름과 같다", () => {
    expect(externalPresetSeed("grok")).toEqual({ displayName: "그록봇", handle: "grokbot" });
    expect(externalPresetSeed("generic")).toEqual({ displayName: "", handle: "" });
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
