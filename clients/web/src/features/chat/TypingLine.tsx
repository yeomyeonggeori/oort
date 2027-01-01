import { blockedLineSentences } from "./typingLineParts";

// 카드와 판 바닥 사이의 칸. 작성 중 표시는 목록의 다음 칸으로 옮겼고(#8126), 여기에는 보내기가 막힌 이유만 선다.
// 칸은 아무 말이 없을 때도 서 있다: 막힘 줄이 서고 질 때 칸까지 생기고 없어지면 사람이 아무것도 안 했는데 대화의 바닥이 26px 움직인다(#5575 H1).
export function TypingLine({ blocked }: { blocked: string | null }) {
  return (
    <div className="typing-line" data-testid="typing-line" data-state={blocked ? "blocked" : "off"}>
      {blocked && <p
        role="status"
        // 옷은 승인 카드의 차단 줄과 같다(`APPROVAL_NOTE_TONE_CLASS.blocked`, U4-6 M-2) — 자리만 이 칸으로 옮겼다.
        className="flex h-full min-w-0 flex-wrap gap-x-1 overflow-hidden text-meta text-warn break-keep"
        data-testid="composer-offline"
        title={blocked}
      >
        {/* 문장마다 한 덩어리: 들어가지 않는 문장은 숨은 둘째 줄로 내려간다. 첫 문장도 안 들어가는 폭에서만 말줄임이 마지막 방어선이다. */}
        {blockedLineSentences(blocked).map((sentence, index) => (
          <span key={index} className={index === 0 ? "min-w-0 truncate" : "whitespace-nowrap"}>
            {sentence}
          </span>
        ))}
      </p>}
    </div>
  );
}
