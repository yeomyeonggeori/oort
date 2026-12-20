import type { RefObject } from "react";
import { KeyRound } from "lucide-react";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { PERSONAL_KEY_REVOKE_KEYS as KEYS } from "@momo/core/features/ai/personalKeys";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

const OFFLINE_ID = "ai-personal-revoke-offline";

/**
 * 개인 키 회수 확인 창. 운영자 구획과 「받은 개인 키」가 같은 창을 쓴다.
 * 회수는 한 방향이다: 되살릴 수 없고, 에이전트는 팀 키로 넘어가지 않고 멈춘다.
 */
export function PersonalKeyRevokeDialog({
  open,
  onOpenChange,
  opener,
  title,
  body,
  busy,
  offline,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: RefObject<HTMLButtonElement | null> | null;
  title: string;
  body: string;
  busy: boolean;
  offline: boolean;
  error: string | null;
  onConfirm: () => void;
}) {
  const formatMessage = useFormatMessage();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      opener={opener?.current ?? null}
      icon={<KeyRound aria-hidden="true" />}
      title={title}
      description={body}
      descriptionTestId="ai-personal-revoke-body"
      tone="destructive"
      confirmLabel={formatMessage(KEYS.confirm)}
      busyLabel={formatMessage(KEYS.confirming)}
      cancelLabel={formatMessage(KEYS.cancel)}
      busy={busy}
      error={error}
      lockedReason={offline ? <BlockedReason frame="revokeKey" /> : undefined}
      lockedReasonId={OFFLINE_ID}
      onConfirm={onConfirm}
      testId="ai-personal-revoke-dialog"
      cancelTestId="ai-personal-revoke-cancel"
      confirmTestId="ai-personal-revoke-confirm"
      errorTestId="ai-personal-revoke-error"
    />
  );
}
