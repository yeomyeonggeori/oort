import { useState } from "react";
import { Check } from "lucide-react";
import { inviteCardPreview } from "@momo/core/features/settings/inviteCard";
import type { InviteShare, IssuedInvite } from "@momo/core/features/settings/inviteShare";
import { calendarDayFromMs } from "@momo/core/lib/calendar";
import { serverLabel } from "@momo/core/features/auth/entryInput";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { InviteCardPreview } from "./InviteCardPreview";
import { InviteQr } from "./InviteQr";

// =============================================================================
// 눌러서 여는 초대를 건네는 자리 (#4253, ADR-0243 D13, 확정 시안 3번 A 「카드 옆에」).
//
// 받는 사람에게 보일 카드가 그대로 있고 그 옆에 QR이 있다. 좁으면 카드 아래로 내려온다. 옛 글(여섯 줄)은 `IssuedInviteCard`가 그린다.
// =============================================================================

/** 관리자로 들어오는 초대의 한 줄(D13). 복사 단추와 QR 곁에 선다. */
export function AdminInviteNote() {
  const formatMessage = useFormatMessage();
  return <InlineBanner variant="band" tone="warn" message={formatMessage("settings.invite.adminLimit")} testId="invite-admin-note" />;
}

export function InviteShareCard({
  issued,
  share,
  workspaceName,
  makerName,
  copyVariant,
}: {
  issued: IssuedInvite;
  share: InviteShare;
  workspaceName: string;
  makerName: string;
  copyVariant: "default" | "secondary";
}) {
  const formatMessage = useFormatMessage();
  const { copied, copy } = useClipboardCopy(share.text);
  const [failed, setFailed] = useState(false);
  const { invite, voice } = issued;
  const { month, day } = calendarDayFromMs(invite.expiresAtMs, voice?.timeZone);
  const admin = invite.role === "admin";
  return (
    <>
      {/* 나란히 설 폭이 없으면 QR이 카드 아래로 접힌다. 남는 폭은 QR의 좌우가 나눠 갖는다. */}
      <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-4">
        <InviteCardPreview
          card={inviteCardPreview({ workspaceName, makerName, issued }, formatMessage)}
          host={serverLabel(share.serverBaseUrl)}
        />
        <div className="mx-auto">
          <InviteQr link={share.link} />
        </div>
      </div>
      {admin ? (
        <AdminInviteNote />
      ) : (
        <p className="break-keep text-label text-ink-muted" data-testid="invite-limit">
          {formatMessage("settings.invite.limit", {
            count: invite.maxUses,
            day: formatMessage("settings.invite.cardDay", { month: String(month), day: String(day) }),
          })}
        </p>
      )}
      <ButtonRow className="justify-end">
        {/* 관리자로 들어오는 초대는 메일로 보내지 말라고 바로 위에서 말한다. 그 단추를 세우지 않는다. */}
        {admin ? null : (
          <Button asChild variant="secondary">
            <a href={share.mailto} data-testid="invite-mail">
              {formatMessage("settings.invite.sendMail")}
            </a>
          </Button>
        )}
        <Button
          type="button"
          variant={copyVariant}
          onClick={() => {
            setFailed(false);
            void copy().then((ok) => setFailed(!ok));
          }}
          data-testid="invite-copy"
        >
          {copied ? <Check aria-hidden="true" /> : null}
          {formatMessage(copied ? "settings.invite.copyInviteDone" : "settings.invite.copyInvite")}
        </Button>
      </ButtonRow>
      <span role="status" className="sr-only">
        {copied ? formatMessage("settings.invite.copyInviteDone") : ""}
      </span>
      {/* https가 아닌 주소로 연 앱에서는 브라우저가 클립보드를 막는다. 코드는 다시 볼 수 없으니 글을 그대로 세워 손으로 옮기게 한다. */}
      {failed ? (
        <div className="flex flex-col gap-1">
          <p role="alert" className="text-meta text-danger">
            {formatMessage("settings.copy.failed")}
          </p>
          <p
            className="select-all whitespace-pre-wrap break-all rounded-md bg-surface-muted p-3 text-meta text-ink"
            data-testid="invite-copy-by-hand"
          >
            {share.text}
          </p>
        </div>
      ) : null}
    </>
  );
}
