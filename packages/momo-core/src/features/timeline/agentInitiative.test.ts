import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import { approvalHeadTitle, rationaleTag } from "./agentInitiative";

// 문장은 사전(`timeline.json`)에 있다(#6044). 시험은 제품과 같은 한국어 생성물로 키를 풀어 한국어 그대로 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US" });

describe("먼저 제안 꼬리표와 사유 이름표", () => {
  it("먼저 제안 카드만 제목 끝에 꼬리표가 붙고, 서버 제목은 그대로다", () => {
    const title = "승인 요청: 메시지 고정";
    expect(approvalHeadTitle(ko, { title })).toBe(title);
    expect(approvalHeadTitle(ko, { title, agentInitiated: true })).toBe(
      `${title} · 먼저 제안`
    );
  });

  it("사유 이름표는 팀 AI 카드, 먼저 제안, 그 밖의 순서로 고른다", () => {
    const proposedVia = { kind: "team_ai", requesterId: null, requesterName: null } as const;
    const team = rationaleTag(ko, { proposedVia }, "코메토");
    expect(team.label).toBe("코메토가 쓴 사유");
    expect(team.note).not.toBeNull();
    // 먼저 제안은 이름표만이다: 아래 줄을 더 세우지 않는다.
    expect(rationaleTag(ko, { agentInitiated: true }, "라봇")).toEqual({ label: "에이전트가 쓴 글", note: null });
    // 둘 다 서면 팀 AI 쪽이 이긴다(먼저 제안은 호스티드 에이전트만 올린다).
    expect(rationaleTag(ko, { proposedVia, agentInitiated: true }, "코메토")).toEqual(team);
    expect(rationaleTag(ko, {}, "코메토")).toEqual({ label: "사유", note: null });
  });

  it("팀이 지은 이름으로 부르고 조사는 받침을 따른다 (#8097)", () => {
    const proposedVia = { kind: "team_ai", requesterId: null, requesterName: null } as const;
    expect(rationaleTag(ko, { proposedVia }, "라봇").label).toBe("라봇이 쓴 사유");
    expect(rationaleTag(en, { proposedVia }, "라봇").label).toBe("Reason written by 라봇");
  });
});
