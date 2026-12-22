import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// =============================================================================
// #4619 B·D·E 배선. 타임라인(`Timeline`)은 가상 목록이라 jsdom에서 그려 볼 수 없다. 그래서 **연결**을 소스로 잰다
// (`approvalWaitWiring.test`와 같은 방법): 규칙과 마크업은 각자의 시험이 재고, 여기서는 호출·마운트 한 줄이 지워지면
// 규칙은 멀쩡한데 화면에는 칩이 없는 일을 붙든다.
// =============================================================================

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

describe("트리거 칩·예외 줄 배선 (#4619)", () => {
  it("타임라인은 행에 run만 내려주고 답 메시지 지도는 더 색인하지 않는다 (#5382: 성공은 칩이 없다)", () => {
    const timeline = source("../timeline/Timeline.tsx");
    expect(timeline).not.toContain("runAnswerMap");
    expect(timeline).not.toContain("runAnswers");
    // 행에 내려주는 run은 순수 함수 하나가 고른다(누가 불렀든 사람의 메시지면 선다, planner 결정 2): 타임라인은 그 함수를 부를 뿐이다.
    expect(timeline).toContain("runStatusForMessage({ message, myMemberId: myMemberIdForFold, directory, runsByMessage })");
    expect(timeline).not.toContain("uuidEq(message.authorMemberId, myMemberIdForFold)");
  });

  it("메시지 행은 머리 줄(MESSAGE_HEAD_CLASS)의 시각 뒤에 칩을, 꼬리 줄 요약 옆에 작업 중 칩을, 아래에 예외 줄을 세운다", () => {
    const row = source("../timeline/MessageRow.tsx");
    // 칩이 있는 머리 줄은 줄바꿈이 없는 클래스를 쓰고(planner 결정 6), 칩이 없는 줄은 그대로 flex-wrap이다.
    expect(row).toContain("<div className={hasRunChip ? MESSAGE_HEAD_CHIP_CLASS : MESSAGE_HEAD_CLASS}>");
    const headStart = row.indexOf("<div className={hasRunChip ? MESSAGE_HEAD_CHIP_CLASS : MESSAGE_HEAD_CLASS}>");
    const headEnd = row.indexOf("{/* 본문 **위**", headStart);
    expect(headStart).toBeGreaterThan(0);
    expect(headEnd).toBeGreaterThan(headStart);
    const head = row.slice(headStart, headEnd);
    // 칩은 머리 줄 안에서 시각 **뒤**다(시각 옆).
    expect(head.indexOf('data-testid="row-time"')).toBeGreaterThan(0);
    expect(head.indexOf("<MessageTriggerChip")).toBeGreaterThan(head.indexOf('data-testid="row-time"'));
    // 칩이 받는 길은 요청 묶음을 여는 길(onOpenBundle)뿐이다: 답으로 가는 길(onJump)과 답 지도(runAnswers)는 없다.
    expect(head).toMatch(/<MessageTriggerChip[\s\S]*?onOpenBundle=[\s\S]*?\/>/);
    expect(head).not.toMatch(/<MessageTriggerChip[\s\S]*?(runAnswers|onJump)[\s\S]*?\/>/);
    // 스레드 요약 줄의 칩은 답글(rollup)이 있을 때만이다.
    expect(row).toMatch(/\{rollup && !hasRequestBundle && chipRuns !== undefined && chipRuns\.length > 0 && \(\s*<ThreadWorkChip/);
    // 장이 서는 자리(standingCards)에는 한 장이, 그 밖(에이전트 DM · 스레드 패널)에는 예외 줄이 선다. 둘이 함께 서지 않는다(#8075).
    expect(row).toMatch(/standingCards !== undefined \? \(\s*<RequestCards[\s\S]*?\) : \(\s*<MessageRunStatus/);
    // 머리 줄이 없는 이어지는 행의 칩은 시각이 서는 거터 칸에 선다(시각 뒤, 거터 div 안): 행 높이를 움직이지 않는 자리다.
    const gutterStart = row.indexOf('<div className={cn("relative shrink-0", MESSAGE_AVATAR_GUTTER_CLASS)}>');
    const gutterEnd = row.indexOf("data-row-body is the box", gutterStart);
    expect(gutterStart).toBeGreaterThan(0);
    const gutter = row.slice(gutterStart, gutterEnd);
    expect(gutter.indexOf("<GutterTriggerChip")).toBeGreaterThan(gutter.indexOf('data-testid="row-time"'));
    expect(gutter).toContain("{hasRunChip && <GutterTriggerChip runs={chipRuns ?? runStatus} directory={directory} />}");
  });

  it("예외 줄의 「다시 깨우기」는 폰 폭 44(tap-target)다 — 단추가 줄 안에서만 서서 단위 시험이 스텁으로 갈아 끼우는 부품이라 소스로 잰다 (design-review r1 M3)", () => {
    const wake = source("./WakeAgentButton.tsx");
    expect(wake).toMatch(/<Button[\s\S]*?className="tap-target"[\s\S]*?data-testid="wake-agent-button"/);
  });

  it("옛 문장 행의 자리(MessageRunStatus)는 예외 줄만 그리고, 평소의 진행은 core `runStatusLine`을 더 부르지 않는다", () => {
    const status = source("./MessageRunStatus.tsx");
    expect(status).toContain("useRunException(");
    expect(status).not.toContain("runStatusLine(");
    expect(status).not.toContain("keepsRunReceipt(");
    expect(status).toContain("useRerenderAt(");
  });
});
