import { CircleAlert } from "lucide-react";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 저장 단추 바로 위에서 말하는 한 줄 (확정 시안 3 A): 저장하지 못했어요 · 다시. 쓰던 값은 그대로 있다.
// 까닭이 정해진 거절(겹치는 이름)은 같은 것을 또 보내도 같으므로 `onRetry` 를 주지 않는다.
export function SaveFailedLine({
  message,
  messageId,
  onRetry,
  testId,
}: {
  message: string;
  messageId?: string;
  onRetry?: () => void;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-danger">
      <CircleAlert aria-hidden className="size-4 shrink-0" />
      <p role="alert" id={messageId} className="min-w-0 break-keep" data-testid={testId}>
        {message}
      </p>
      {onRetry ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onRetry}
          className="tap-target text-signal-text underline underline-offset-4"
          data-testid={`${testId}-retry`}
        >
          {formatMessage("settings.profile.saveAgain")}
        </Button>
      ) : null}
    </div>
  );
}
