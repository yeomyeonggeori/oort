import { blockedLineSentences } from "./typingLineParts";

// 카드 밑에는 보내기가 막힌 동안에만 안내를 둔다. 작성 중 표시는 목록의 다음 칸이다.
export function TypingLine({ blocked }: { blocked: string | null }) {
  if (!blocked) return null;
  return (
    <div className="typing-line" data-testid="typing-line" data-state="blocked">
      <p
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
      </p>
    </div>
  );
}
