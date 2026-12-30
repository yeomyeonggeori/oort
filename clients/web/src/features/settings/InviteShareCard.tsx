import { useEffect, useRef } from "react";
import { Check } from "lucide-react";
import { inviteCardPreview } from "@momo/core/features/settings/inviteCard";
import type { IssuedInvite } from "@momo/core/features/settings/inviteShare";
import { calendarDayFromMs } from "@momo/core/lib/calendar";
import { serverLabel } from "@momo/core/features/auth/entryInput";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { InviteCardPreview } from "./InviteCardPreview";
import { InviteQr } from "./InviteQr";
import { INVITE_COPY_CARD_LABEL_KEY } from "./inviteLabels";
import type { InviteHandover } from "./useInviteHandover";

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

/** 초대를 건네는 단추들: 카드 안의 줄과 창의 바닥 줄이 같은 것을 세운다. 부르는 자리가 줄을 짓는다. */
export function InviteHandoverButtons({
  handover: { share, copied, copy },
  admin,
  copyVariant = "default",
  footer = false,
}: {
  handover: InviteHandover;
  admin: boolean;
  copyVariant?: "default" | "secondary";
  /** 창의 바닥 줄에 선다. 폰 폭에서는 표식 없이 글자만 바뀐다: 단추가 넓으면 줄이 접힌다. */
  footer?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const page = share.kind === "page";
  return (
    <>
      {/* 관리자로 들어오는 초대는 메일로 보내지 말라고 바로 위에서 말한다. 그 단추를 세우지 않는다. */}
      {admin || !page ? null : (
        <Button asChild variant="secondary">
          <a href={share.mailto} data-testid="invite-mail">
            {formatMessage("settings.invite.sendMail")}
          </a>
        </Button>
      )}
      <Button type="button" variant={copyVariant} onClick={copy} data-testid={page ? "invite-copy" : "invite-copy-card"}>
        {/* 두 글을 한 칸에 겹쳐 넓은 쪽의 폭을 늘 잡아 둔다: 누른 뒤에 단추의 폭도 줄도 바뀌지 않는다. */}
        <span className="grid justify-items-center">
          {[false, true].map((done) => (
            <span
              key={String(done)}
              aria-hidden={done !== copied || undefined}
              className={cn("col-start-1 row-start-1 inline-flex items-center gap-2", done !== copied && "invisible")}
            >
              {done ? <Check aria-hidden="true" className={footer ? "wide-only" : undefined} /> : null}
              {page
                ? formatMessage(done ? "settings.invite.copyInviteDone" : "settings.invite.copyInvite")
                : formatMessage(done ? "settings.invite.copyCardDone" : INVITE_COPY_CARD_LABEL_KEY)}
            </span>
          ))}
        </span>
      </Button>
    </>
  );
}

/** 복사의 결과: 낭독 한 마디와, 클립보드가 막혔을 때 손으로 옮길 글. */
export function InviteCopyResult({ handover: { share, copied, failed } }: { handover: InviteHandover }) {
  const formatMessage = useFormatMessage();
  const byHand = useRef<HTMLDivElement>(null);
  // 단추가 창의 바닥에 서면 이 글은 접힌 아래에 생긴다. 누른 사람에게 보이게 올린다.
  useEffect(() => {
    if (failed) byHand.current?.scrollIntoView?.({ block: "nearest" });
  }, [failed]);
  return (
    <>
      <span role="status" className="sr-only">
        {copied ? formatMessage(share.kind === "page" ? "settings.invite.copyInviteDone" : "settings.invite.copyCardDone") : ""}
      </span>
      {/* https가 아닌 주소로 연 앱에서는 브라우저가 클립보드를 막는다. 코드는 다시 볼 수 없으니 글을 그대로 세워 손으로 옮기게 한다. */}
      {failed ? (
        <div ref={byHand} className="flex scroll-mb-1 flex-col gap-1">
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

export function InviteShareCard({
  issued,
  handover,
  workspaceName,
  makerName,
  copyVariant,
}: {
  issued: IssuedInvite;
  handover: InviteHandover;
  workspaceName: string;
  makerName: string;
  /** 없으면 단추는 부르는 쪽의 바닥 줄에 선다. */
  copyVariant?: "default" | "secondary";
}) {
  const formatMessage = useFormatMessage();
  const { share } = handover;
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
      {copyVariant === undefined ? null : (
        <ButtonRow className="justify-end">
          <InviteHandoverButtons handover={handover} admin={admin} copyVariant={copyVariant} />
        </ButtonRow>
      )}
      <InviteCopyResult handover={handover} />
    </>
  );
}
