import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, supportedLocales, type LocaleService } from "../../i18n";
import type { RosterMember } from "../../lib/api";
import { agentAiHeading, modelChosenOutside, outsideModelLine } from "./agentModelLine";

// 밖에서 붙은 에이전트는 모델을 oort가 고르지 않는다(#8126, ADR-0134 증보 2026-12-28): 고르는 칸 대신 한 줄이다.

let ko: LocaleService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});

function agent(displayName: string, over: Partial<RosterMember> = {}): RosterMember {
  return {
    id: "00000000-0000-7000-8000-0000000000a1", workspaceId: "w", kind: "agent", status: "active", displayName, handle: "bot",
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
  };
}

describe("outsideModelLine", () => {
  it("아는 비서는 누가 모델을 정하는지 이름으로 말한다", () => {
    expect(outsideModelLine(ko, agent("닷츠", { handle: "dots", brain: "external" }))).toBe("닷츠는 ChatGPT가 정한 모델로 답해요");
    expect(outsideModelLine(ko, agent("뮤즈", { handle: "muse", agentModel: "hosted-agent" }))).toBe("뮤즈는 Meta가 정한 모델로 답해요");
    // 처음 이름이 주인의 것이어도 같은 비서다(#8092).
    expect(outsideModelLine(ko, agent("이서연의 뮤즈", { handle: "seoyeon-muse", brain: "external" }))).toBe("이서연의 뮤즈는 Meta가 정한 모델로 답해요");
    expect(outsideModelLine(ko, agent("이서연의 닷츠", { handle: "seoyeon-dots-2", brain: "external" }))).toBe("이서연의 닷츠는 ChatGPT가 정한 모델로 답해요");
  });

  it("내 구독은 연결된 도구로 말한다", () => {
    const mine = agent("내 클로드", { brain: "subscription" });
    expect(outsideModelLine(ko, mine, "claude_code")).toBe("내 클로드는 Claude가 정한 모델로 답해요");
    expect(outsideModelLine(ko, mine, "codex")).toBe("내 클로드는 ChatGPT가 정한 모델로 답해요");
  });

  it("누가 정하는지 모르면 지어내지 않는다", () => {
    expect(outsideModelLine(ko, agent("그록봇", { handle: "grokbot", brain: "external" }))).toBe("그록봇은 연결한 쪽에서 정한 모델로 답해요");
  });

  it("우리 서버가 돌리는 에이전트와 옛 서버의 에이전트는 줄이 없고 고르는 칸이 남는다", () => {
    expect(outsideModelLine(ko, agent("코메토", { agentModel: "team-ai-default", executionPlace: "shared_runner", brain: "team_key" }))).toBeNull();
    expect(modelChosenOutside(agent("김인턴", { agentModel: "gpt-6" }))).toBe(false);
    // 같은 서버의 Hermes에는 고른 모델이 닿는다.
    expect(modelChosenOutside(agent("헤르메스", { executionPlace: "same_server", brain: "team_key" }))).toBe(false);
    // 이름이 비서와 같아도 우리 서버가 돌리면 우리가 고른다.
    expect(outsideModelLine(ko, agent("뮤즈", { handle: "muse", brain: "team_key" }))).toBeNull();
  });

  it("일곱 언어 모두 이름을 싣고 서버의 자리 이름은 싣지 않는다", async () => {
    for (const locale of supportedLocales) {
      const format = createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) }).formatMessage;
      const dots = agent("Dots", { handle: "dots", agentModel: "hosted-agent" });
      const lines = [outsideModelLine(format, dots), outsideModelLine(format, agent("Atlas", { brain: "external" })), agentAiHeading(format, dots)];
      expect(lines[0], locale).toContain("ChatGPT");
      expect(lines[1], locale).toContain("Atlas");
      for (const line of lines) expect(line, locale).not.toMatch(/hosted-agent|[{}]/);
    }
  });
});
