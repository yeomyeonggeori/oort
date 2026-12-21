import { Terminal } from "lucide-react";
import type { Message } from "@momo/core/lib/api";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 꼬리의 「명령줄에서」 표식 (ADR-0216 D8 · S7, #7454).
//
// 개발자 토큰(`sentVia === "dev"`)으로 보낸 글의 본문 아래, 「수정됨」 앞에
// 터미널 아이콘(12)과 「명령줄에서」를 한 번 세운다. 앱 글·누락·모르는 값·삭제된
// 글에는 그리지 않으며, 도구 이름이나 요청자 머리 줄은 덧붙이지 않는다.
//
// `EditedMark`와 같은 읽기 전용 꼬리 표지 규칙을 따른다: `button`이 아니라
// `role="note"`이고, `data-row-action`으로 행의 키보드 로빙 그룹에 합류해
// 가리키거나 초점을 주면 공용 `Tooltip`이 설명 문구를 띄운다.
// =============================================================================

export function SentViaMark({ message }: { message: Pick<Message, "sentVia" | "state"> }) {
  const formatMessage = useFormatMessage();
  if (message.state === "deleted" || message.sentVia !== "dev") return null;
  const label = formatMessage("timeline.sentVia.dev");
  const tooltip = formatMessage("timeline.sentVia.devTooltip");
  return (
    <Tooltip label={tooltip} side="top">
      <span
        role="note"
        data-row-action=""
        data-testid="sent-via-mark"
        aria-label={tooltip}
        className="-mx-1 inline-flex items-center gap-1 rounded-md px-1 focus-visible:focus-ring"
      >
        <Terminal
          size={12}
          strokeWidth={1.8}
          aria-hidden="true"
          className="h-3 w-3 shrink-0"
        />
        <span>{label}</span>
      </span>
    </Tooltip>
  );
}
