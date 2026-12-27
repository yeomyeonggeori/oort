import type { PlainMessageKey } from "@momo/core/i18n";
import type { Ref } from "react";
import { expressionForState, type GuideState } from "@momo/core/features/onboarding/guide";
import { useBrowserOffline } from "@/features/common/useOffline";
import { InlineBanner } from "@/features/common/States";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { IssuedInviteCard } from "@/features/settings/IssuedInviteCard";
import { useIssueInvite } from "@/features/settings/useIssueInvite";
import { inviteIssueErrorCopy } from "@/features/settings/inviteIssueError";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  OWNER_INVITE_MAX_USES,
  OWNER_INVITE_ROLE,
  OWNER_INVITE_TTL_MS,
} from "@/features/auth/onboardingFlow";
import { ComettoGuide } from "./guide/ComettoGuide";
import { ONBOARDING_ACTION_CLASS } from "./guide/OnboardingFrame";
import {
  S2_CODE_NOTE_KEY,
  S2_CONTINUE_LABEL_KEY,
  S2_DETAIL_KEY,
  S2_ISSUE_ERROR_ID,
  S2_ISSUED_LINE_KEY,
  S2_OFFLINE_NOTE_ID,
  S2_PRIMARY_BUSY_KEY,
  S2_PRIMARY_LABEL_KEY,
  S2_SKIP_LABEL_KEY,
  S2_SKIP_SENTENCE_KEY,
  S2_TITLE_KEY,
  S2_TROUBLE_LINE_KEY,
} from "./s2Copy";
import { BlockedReason, useBlockedReason } from "@/features/common/BlockedReason";

// Reading this as: onboarding S2 (팀원 초대, 온보딩 2.0 D3) for internal team
// users on web+Tauri, density 5/10, motion 2/10.
//
// 코메토가 이 화면의 질문을 말한다(ADR-0193 D11). 발급 전 대기, 발급 뒤 기쁨,
// 발급 실패·오프라인은 당황. 표정이 바뀔 때 문장도 함께 바뀐다.

function handleSkipClick(onSkip: () => void): void {
  onSkip();
}

function s2Guide(state: GuideState): { lineKey: PlainMessageKey; detailKey?: PlainMessageKey } {
  switch (state) {
    case "success":
      // 「지금 전달하세요」는 발급 카드가 이미 말한다. 코메토는 한 문장만(#2811 review).
      return { lineKey: S2_ISSUED_LINE_KEY };
    case "trouble":
      return { lineKey: S2_TROUBLE_LINE_KEY };
    default:
      return { lineKey: S2_TITLE_KEY, detailKey: S2_DETAIL_KEY };
  }
}

export function InviteStage({
  workspaceId,
  workspaceName = "oort",
  makerName = "",
  onSkip,
  onContinue,
  headingRef,
}: {
  workspaceId: string;
  workspaceName?: string;
  /** 초대 카드에 실리는 내 표시 이름. */
  makerName?: string;
  onSkip: () => void;
  onContinue: () => void;
  /** 단계 착지 포커스(OwnerOnboarding). 코메토의 문장이 받는다. */
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const offline = useBrowserOffline();
  // 막은 원인을 말하는 문장(#5260). 이 단계의 게이트는 브라우저 오프라인이라 원인은 기기 오프라인이다.
  const offlineLine = useBlockedReason("waitAMoment");
  const formatMessage = useFormatMessage();
  const { issued, issuedRef, create } = useIssueInvite(workspaceId);
  const issueError = create.isError ? inviteIssueErrorCopy(create.error) : null;

  const handleIssue = () => {
    if (offline || create.isPending) return;
    create.mutate({
      role: OWNER_INVITE_ROLE,
      maxUses: OWNER_INVITE_MAX_USES,
      expiresAtMs: Date.now() + OWNER_INVITE_TTL_MS,
    });
  };

  const primaryLabel = formatMessage(create.isPending ? S2_PRIMARY_BUSY_KEY : S2_PRIMARY_LABEL_KEY);
  const state: GuideState = issued
    ? "success"
    : issueError || offline
      ? "trouble"
      : "awaiting";
  const guide = s2Guide(state);
  const guideLine = state === "trouble" && offline && !issueError
    ? offlineLine
    : formatMessage(guide.lineKey);

  return (
    <div className="flex flex-col gap-4" data-testid="onboarding-s2">
      <ComettoGuide
        as="h1"
        expression={expressionForState(state)}
        line={guideLine}
        detail={guide.detailKey === undefined ? undefined : formatMessage(guide.detailKey)}
        lineRef={headingRef}
        lineTestId="onboarding-s2-title"
      />

      {offline && (
        <InlineBanner
          tone="neutral"
          message={<BlockedReason frame="createInviteLink" />}
          messageId={S2_OFFLINE_NOTE_ID}
          testId="onboarding-s2-offline"
        />
      )}

      {issueError && (
        <div title={issueError.detail}>
          <InlineBanner
            tone="error"
            message={issueError.key ? formatMessage(issueError.key) : issueError.message}
            messageId={S2_ISSUE_ERROR_ID}
            actionLabel={formatMessage("common.action.retry")}
            onAction={handleIssue}
            testId="onboarding-s2-error"
          />
        </div>
      )}

      {issued && (
        <IssuedInviteCard
          issued={issued}
          workspaceName={workspaceName}
          makerName={makerName}
          issuedRef={issuedRef}
          copyMode="single"
          copyVariant="secondary"
          footnote={formatMessage(S2_CODE_NOTE_KEY)}
        />
      )}

      {issued ? (
        <Button
          type="button"
          className={ONBOARDING_ACTION_CLASS}
          onClick={onContinue}
          data-testid="onboarding-s2-continue"
        >
          {formatMessage(S2_CONTINUE_LABEL_KEY)}
        </Button>
      ) : (
        <Button
          type="button"
          aria-disabled={offline || undefined}
          aria-busy={create.isPending || undefined}
          aria-describedby={offline ? S2_OFFLINE_NOTE_ID : undefined}
          className={cn(ONBOARDING_ACTION_CLASS, offline && "opacity-50")}
          onClick={handleIssue}
          data-testid="onboarding-s2-issue"
        >
          {primaryLabel}
        </Button>
      )}

      <p className="onboarding-reentry" data-testid="onboarding-s2-reentry">
        {issued ? null : (
          <>
            <Button
              type="button"
              variant="ghost"
              className="onboarding-skip"
              onClick={() => handleSkipClick(onSkip)}
              data-testid="onboarding-s2-skip"
            >
              {formatMessage(S2_SKIP_LABEL_KEY)}
            </Button>
            <span className="onboarding-reentry-sep" aria-hidden="true"> · </span>
          </>
        )}
        {formatMessage(S2_SKIP_SENTENCE_KEY)}
      </p>
    </div>
  );
}
