// #8097: 화면은 팀 AI를 「도우미」가 아니라 이름으로 부른다. 팀이 지은 이름이 먼저이고, 모르면 지금 언어의 처음 이름이다.
import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import { TEAM_AI_NOTICE_COPY, teamAiRoleNoticeKey } from "./teamAiCopyKeys";
import { teamAiNameArgs, teamAiNameOf } from "./teamAiName";
import { TEAM_AI_DEFAULT_NAME } from "./teamAiSwitch";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US" });

describe("팀 AI를 부르는 이름", () => {
  it("멤버의 지금 이름이 먼저고, 모르거나 비어 있으면 지금 언어의 처음 이름이다", () => {
    expect(teamAiNameOf(ko, { displayName: " 라봇 " })).toBe("라봇");
    expect(teamAiNameOf(en, { displayName: "라봇" })).toBe("라봇");
    for (const unknown of [null, undefined, {}, { displayName: "  " }]) {
      expect(teamAiNameOf(ko, unknown)).toBe(TEAM_AI_DEFAULT_NAME);
      expect(teamAiNameOf(en, unknown)).toBe("Cometto");
    }
  });

  it("조사는 이름의 받침을 따른다: 고지 · 켠 뒤의 말", () => {
    expect(ko(TEAM_AI_NOTICE_COPY.files, teamAiNameArgs("코메토"))).toMatch(/^파일을 켜면 코메토가 읽은 /);
    expect(ko(TEAM_AI_NOTICE_COPY.files, teamAiNameArgs("라봇"))).toMatch(/^파일을 켜면 라봇이 읽은 /);
    expect(ko(teamAiRoleNoticeKey("hermes")!, teamAiNameArgs("라봇"))).toMatch(/^Hermes 도움을 켜면 라봇이 맡기는 /);
    expect(ko("teamAi.stage.doneLine", teamAiNameArgs("라봇"))).toBe("라봇을 켰어요.");
    expect(ko("teamAi.stage.doneLine", teamAiNameArgs("코메토"))).toBe("코메토를 켰어요.");
    expect(en("teamAi.stage.doneLine", teamAiNameArgs("Cometto"))).toBe("Cometto is on.");
  });
});
