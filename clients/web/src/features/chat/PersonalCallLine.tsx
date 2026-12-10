import { Link } from "react-router-dom";
import { CALL_NOT_DELIVERED_KEY } from "@momo/core/features/auth/personalAgentCall";
import { CALL_READINESS_SETTINGS_STEPS } from "@momo/core/features/auth/callReadiness";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { failureMessageText } from "@momo/core/features/auth/failureMessage";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { previewFor, type PersonalCallSpec } from "@/features/work/personalAgentCalling";
import type { CallNotice } from "@/features/chat/usePersonalCall";

// 보내기 전 한 줄(도착지)과 보낸 뒤 한 줄(결과). 입력창 바로 위, 다른 안내 줄과 같은 폭·글자다.
// 도착지를 모르는 채 일을 시키지 않게 하는 줄이고(ADR-0198 D7), 보낸 뒤에는 서버가 아닌
// 이 기기가 아는 사실(맥 꺼짐·서명 키 없음)을 사람 말로 한 번 말한다.

export const CALL_SENT_KEY = "chat.personalCall.sent" as const;
export const CALL_REPLAYED_KEY = "chat.personalCall.replayed" as const;
export const CALL_MESSAGE_ONLY_KEY = "chat.personalCall.messageOnly" as const;
export const CALL_RETRYING_KEY = "chat.personalCall.retrying" as const;

const ROW = "flex min-h-8 flex-wrap items-center gap-x-2 px-4 py-1 text-meta";

/** 걸음이 설정 › 기기에서 끝나면 그 자리로 가는 길(#6739). */
const DEVICE_SETTINGS_HREF = "/settings?section=devices";

export function PersonalCallPreview({
  spec,
}: {
  spec: Pick<PersonalCallSpec, "agent" | "host" | "signer" | "audience" | "readiness">;
}) {
  const formatMessage = useFormatMessage();
  const preview = previewFor(spec);
  const settingsStep = preview.step !== null && CALL_READINESS_SETTINGS_STEPS.has(preview.step);
  const readers = preview.audience === "channel"
    ? formatMessage("chat.personalCall.channelAudience")
    : formatMessage("chat.personalCall.dmAudience");
  return (
    <p
      role="status"
      className={cn(ROW, preview.blocked === null ? "text-ink-muted" : "text-warn")}
      data-testid="composer-call-preview"
    >
      {preview.destination !== null ? (
        <>
          <span className="font-medium text-ink" data-testid="composer-call-destination">
            {formatMessage("chat.personalCall.destination", preview.destination)}
          </span>
          <span>{readers}</span>
        </>
      ) : (
        <>
          <span data-testid="composer-call-blocked" data-call-step={preview.step ?? undefined}>
            {preview.blocked === null ? null : failureMessageText(formatMessage, preview.blocked)}
          </span>
          {settingsStep && (
            <Link
              to={DEVICE_SETTINGS_HREF}
              onClick={(event) => rememberSettingsOpener(event.currentTarget)}
              className="press text-ink underline underline-offset-2 focus-visible:focus-ring"
              data-testid="composer-call-settings"
            >
              {formatMessage("chat.personalCall.openDeviceSettings")}
            </Link>
          )}
        </>
      )}
    </p>
  );
}

export function PersonalCallNotice({
  notice,
  onRetry,
  onDismiss,
}: {
  notice: CallNotice;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const formatMessage = useFormatMessage();
  const { call } = notice;
  let text: string;
  let tone: "ok" | "warn";
  if (notice.retrying) {
    text = formatMessage(CALL_RETRYING_KEY);
    tone = "ok";
  } else if (call.state === "called") {
    text = formatMessage(call.replayed ? CALL_REPLAYED_KEY : CALL_SENT_KEY);
    tone = "ok";
  } else {
    text = failureMessageText(formatMessage, call.message);
    tone = "warn";
  }
  const canRetry = !notice.retrying && call.state === "not_delivered" && call.signed !== null;
  return (
    <div
      role="status"
      className={cn(ROW, tone === "warn" ? "text-warn" : "text-ink-muted")}
      data-testid="composer-call-notice"
      data-state={notice.retrying ? "retrying" : call.state}
    >
      {call.state === "message_only" && (
        <span className="font-medium" data-testid="composer-call-label">
          {formatMessage(CALL_MESSAGE_ONLY_KEY)}
        </span>
      )}
      {call.state === "not_delivered" && !notice.retrying && (
        <span className="font-medium" data-testid="composer-call-label">
          {formatMessage(CALL_NOT_DELIVERED_KEY)}
        </span>
      )}
      <span data-testid="composer-call-text">{text}</span>
      {canRetry && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={onRetry}
          data-testid="composer-call-retry"
        >
          {formatMessage("chat.personalCall.retry")}
        </Button>
      )}
      {!notice.retrying && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="font-normal text-ink-muted"
          onClick={onDismiss}
          aria-label={formatMessage("chat.personalCall.dismiss")}
          data-testid="composer-call-dismiss"
        >
          {formatMessage("common.action.close")}
        </Button>
      )}
    </div>
  );
}
