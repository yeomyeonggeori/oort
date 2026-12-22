import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/**
 * 「응답 필요」 (#8107). 지금 보는 사람의 답을 기다린다는 말이고, 앱에서 주황 글자는 이 뜻뿐이다. 인박스 줄 · 입력창 위 줄 · 부른 글 아래
 * 한 장이 이 부품 하나를 쓴다: 그릇 없이 글자만 선다(`needs-reply`, tokens.css).
 */
export function NeedsReply({ className, testId }: { className?: string; testId?: string }) {
  const formatMessage = useFormatMessage();
  return (
    <span className={cn("needs-reply shrink-0 whitespace-nowrap text-meta", className)} data-testid={testId}>
      {formatMessage("timeline.ask.needsReply")}
    </span>
  );
}
