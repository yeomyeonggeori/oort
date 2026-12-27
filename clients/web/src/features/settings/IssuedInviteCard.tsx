import type { RefObject } from "react";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { formatDay } from "@momo/core/features/settings/model";
import type { IssuedInvite } from "@momo/core/features/settings/inviteShare";
import { InlineBanner } from "@/features/common/States";
import { INVITE_COPY_CARD_LABEL_KEY } from "./inviteLabels";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { InviteQr } from "./InviteQr";
import { AdminInviteNote, InviteCopyResult, InviteShareCard } from "./InviteShareCard";
import { CopyButton, KeyValueRows } from "./SettingsFields";
import { useInviteHandover, type InviteHandover } from "./useInviteHandover";

// =============================================================================
// One-time issued-code card. Shared by settings › 멤버와 초대, the member tab's
// 멤버 추가 and onboarding S2 so the copy, the link assembly, and the copy/mail
// actions cannot drift. The raw code is a prop; nothing here logs it.
//
// What is handed over is the core's to say (`inviteShare`, ADR-0243 D11): an
// address to press, shown as the card it turns into (`InviteShareCard`), or, where
// this server draws no such page or its address opens only nearby, the six-line
// text below with its `oort://join` link. Either way the QR holds the very
// address the text does, and it is gone with this card.
// =============================================================================

export function IssuedInviteCard({
  issued,
  workspaceName,
  makerName,
  issuedRef,
  copyMode = "full",
  copyVariant = "default",
  footnote,
  place = "box",
  handover: footer,
}: {
  issued: IssuedInvite;
  workspaceName: string;
  /** 이 초대를 만든 사람의 표시 이름: 받는 사람의 카드에 실린다. */
  makerName: string;
  issuedRef: RefObject<HTMLDivElement>;
  copyMode?: "full" | "single";
  /** 이 화면의 주 단추가 따로 있으면 「초대 복사」는 보조다. */
  copyVariant?: "default" | "secondary";
  /** 카드 맨 아래 작은 글씨 한 줄. 온보딩 S2만 준다(#2811 「해시만 보관」). */
  footnote?: string;
  /** 어디에 서는가: 스스로 두른 상자 · 이미 카드인 `SettingsSection` 안(#3578) · 대화 상자(옛 글만 바탕을 한 겹 깐다). */
  place?: "box" | "section" | "dialog";
  /** 건네는 단추를 창의 바닥 줄에 세우는 자리가 준다(`InviteHandoverButtons`). 카드는 단추 없이 복사의 결과만 말한다. */
  handover?: InviteHandover;
}) {
  const formatMessage = useFormatMessage();
  const own = useInviteHandover(issued, workspaceName);
  const handover = footer ?? own;
  const { share } = handover;
  const admin = issued.invite.role === "admin";
  const box = {
    ref: issuedRef,
    tabIndex: -1,
    className: cn(
      "flex flex-col gap-3 focus-visible:focus-ring",
      place === "box" && "rounded-md border border-ok bg-surface-raised p-4",
      place === "section" && "rounded-2xl p-4",
      // 창 안의 새 초대에는 상자가 없다. 초점 고리만 내용에서 한 걸음 떨어져 선다.
      place === "dialog" && (share.kind === "app" ? "rounded-lg bg-sheet p-4" : "-mx-2 rounded-lg px-2 py-1")
    ),
    "data-testid": "invite-issued",
    "data-share": share.kind,
  };
  const note = footnote ? (
    <p
      className="break-keep text-meta text-ink-muted"
      data-testid="invite-issued-footnote"
    >
      {footnote}
    </p>
  ) : null;

  if (share.kind === "page") {
    return (
      <div {...box} role="group" aria-label={formatMessage("settings.invite.issuedLead")}>
        <InviteShareCard
          issued={issued}
          handover={handover}
          workspaceName={workspaceName}
          makerName={makerName}
          copyVariant={footer ? undefined : copyVariant}
        />
        {note}
      </div>
    );
  }

  return (
    <div {...box} role="status">
      <p className="break-keep text-body text-ink">
        {formatMessage("settings.invite.issuedLead")}
      </p>
      {share.nearbyOnly ? (
        <InlineBanner
          variant="band"
          tone="neutral"
          message={formatMessage("settings.invite.nearbyOnly")}
          testId="invite-nearby-only"
        />
      ) : null}

      <KeyValueRows
        rows={[
          {
            key: formatMessage("settings.invite.deepLink"),
            value: share.link,
            numeric: true,
          },
          { key: formatMessage("settings.invite.serverAddress"), value: share.serverBaseUrl, numeric: true },
          { key: formatMessage("settings.invite.inviteCode"), value: issued.code, numeric: true },
          {
            key: formatMessage("settings.invite.expires"),
            value: formatMessage("settings.invite.expiresValue", {
              date: formatDay(issued.invite.expiresAtMs),
              max: issued.invite.maxUses,
            }),
            numeric: true,
          },
        ]}
      />

      {admin ? <AdminInviteNote /> : null}

      {footer ? (
        <InviteCopyResult handover={footer} />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {copyMode === "single" ? (
            <CopyButton
              value={share.text}
              words={{
                label: formatMessage(INVITE_COPY_CARD_LABEL_KEY),
                copiedLabel: formatMessage("settings.invite.copyCardDone"),
                name: formatMessage(INVITE_COPY_CARD_LABEL_KEY),
                copiedName: formatMessage("settings.invite.copyCardDone"),
                failed: formatMessage("settings.copy.failed"),
              }}
              testId="invite-copy-card"
              size="default"
            />
          ) : (
            <>
              <CopyButton
                value={share.link}
                words={{
                  label: formatMessage("settings.invite.copyDeepLink"),
                  copiedLabel: formatMessage("settings.invite.copyDeepLinkDone"),
                  name: formatMessage("settings.invite.copyDeepLink"),
                  copiedName: formatMessage("settings.invite.copyDeepLinkDone"),
                  failed: formatMessage("settings.copy.failed"),
                }}
                testId="invite-copy-link"
              />
              <CopyButton
                value={share.text}
                words={{
                label: formatMessage(INVITE_COPY_CARD_LABEL_KEY),
                copiedLabel: formatMessage("settings.invite.copyCardDone"),
                name: formatMessage(INVITE_COPY_CARD_LABEL_KEY),
                copiedName: formatMessage("settings.invite.copyCardDone"),
                failed: formatMessage("settings.copy.failed"),
              }}
                testId="invite-copy-card"
              />
              {admin ? null : (
                <Button asChild variant="secondary" size="sm">
                  <a href={share.mailto}>{formatMessage("settings.invite.openMailDraft")}</a>
                </Button>
              )}
            </>
          )}
        </div>
      )}

      <p className="break-keep text-meta text-ink-muted">
        {formatMessage("settings.invite.issuedHelp")}
      </p>
      {note}
      <InviteQr link={share.link} />
    </div>
  );
}
