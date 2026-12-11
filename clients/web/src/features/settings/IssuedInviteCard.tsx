import type { RefObject } from "react";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import {
  buildInviteMailto,
  buildJoinLink,
  formatDay,
  inviteCardText,
  type InviteCardInput,
} from "@momo/core/features/settings/model";
import { resolveServerBaseUrl, type CreatedInvite } from "@momo/core/features/settings/api";
import { INVITE_COPY_CARD_LABEL_KEY } from "./inviteLabels";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CopyButton, KeyValueRows } from "./SettingsFields";

// =============================================================================
// One-time issued-code card. Shared by settings › 멤버와 초대 and onboarding
// S2 so the copy, the link assembly, and the copy/mail actions cannot drift.
// The raw code is a prop; nothing here logs it.
// =============================================================================

export function IssuedInviteCard({
  issued,
  workspaceName,
  issuedRef,
  copyMode = "full",
  footnote,
  bare = false,
}: {
  issued: CreatedInvite;
  workspaceName: string;
  issuedRef: RefObject<HTMLDivElement>;
  copyMode?: "full" | "single";
  /** 카드 맨 아래 작은 글씨 한 줄. 온보딩 S2만 준다(#2811 「해시만 보관」). */
  footnote?: string;
  /** 이미 카드(`SettingsSection`) 안에 있다: 상자를 한 겹 더 두르지 않는다(#3578). */
  bare?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const serverBaseUrl = resolveServerBaseUrl();
  const card: InviteCardInput = {
    workspaceName,
    serverBaseUrl,
    code: issued.code,
    expiresAtMs: issued.invite.expiresAtMs,
    maxUses: issued.invite.maxUses,
  };
  const joinLink = buildJoinLink(serverBaseUrl, issued.code);

  return (
    <div
      ref={issuedRef}
      tabIndex={-1}
      className={cn(
        "flex flex-col gap-3 p-4 focus-visible:focus-ring",
        !bare && "rounded-md border border-ok bg-surface-raised"
      )}
      role="status"
      data-testid="invite-issued"
    >
      <p className="break-keep text-body text-ink">
        {formatMessage("settings.invite.issuedLead")}
      </p>

      <KeyValueRows
        rows={[
          {
            key: formatMessage("settings.invite.deepLink"),
            value: joinLink,
            numeric: true,
          },
          { key: formatMessage("settings.invite.serverAddress"), value: serverBaseUrl, numeric: true },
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

      <div className="flex flex-wrap items-center gap-2">
        {copyMode === "single" ? (
          <CopyButton
            value={inviteCardText(card)}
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
              value={joinLink}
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
              value={inviteCardText(card)}
              words={{
              label: formatMessage(INVITE_COPY_CARD_LABEL_KEY),
              copiedLabel: formatMessage("settings.invite.copyCardDone"),
              name: formatMessage(INVITE_COPY_CARD_LABEL_KEY),
              copiedName: formatMessage("settings.invite.copyCardDone"),
              failed: formatMessage("settings.copy.failed"),
            }}
              testId="invite-copy-card"
            />
            <Button asChild variant="secondary" size="sm">
              <a href={buildInviteMailto(card)}>{formatMessage("settings.invite.openMailDraft")}</a>
            </Button>
          </>
        )}
      </div>

      <p className="break-keep text-meta text-ink-muted">
        {formatMessage("settings.invite.issuedHelp")}
      </p>
      {footnote ? (
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid="invite-issued-footnote"
        >
          {footnote}
        </p>
      ) : null}
    </div>
  );
}
