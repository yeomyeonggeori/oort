import { useEffect, useRef, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { isOperatorDenied } from "@momo/core/features/settings/model";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  restoreDialogOpenerFocus,
  useRestoreFocusOnClose,
} from "@/design/ui/dialog";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { subscribeGithub, unsubscribeGithub } from "@momo/core/features/github/api";
import {
  CHANNEL_GITHUB_LABEL,
  GITHUB_PANE_PATH,
  githubFailureMessage,
  isGithubUnavailable,
  reconfirmInput,
  type GithubSubscription,
  type GithubWorkspaceOverview,
} from "@momo/core/features/github/model";
import type { Channel } from "@momo/core/lib/api";
import { GithubLoadFailure } from "./GithubStates";
import {
  GithubSubscribeForm,
  type GithubSubscribeOutcome,
  type GithubSubscribeStageControl,
} from "./GithubSubscribeForm";
import { GithubSubscriptionList } from "./GithubSubscriptionList";
import { githubOverviewPrefix, useGithubOverview } from "./githubQueries";

// =============================================================================
// 채널 ⋮ › GitHub 알림 (ADR-0205 D10, #3955). 이 채널의 구독을 보고, 저장소를 더하고, 해제한다.
//
// 열린 동안만 질의한다(부모가 열릴 때만 세운다). 읽기는 소유자·관리자만 된다: 403 이면 누가 하는지
// 말하고 폼은 세우지 않는다. 앱도 연결도 없으면 이 채널에서 할 수 있는 일이 없으므로 허브 화면으로
// 가는 길 하나만 둔다(연결은 워크스페이스 단위의 일이다).
// =============================================================================

export function ChannelGithubDialog({
  workspaceId,
  channel,
  channelTitle,
  open,
  onOpenChange,
  opener,
}: {
  workspaceId: string;
  channel: Channel;
  channelTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: RefObject<HTMLElement | null>;
}) {
  useRestoreFocusOnClose(open, opener);
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const client = useQueryClient();
  const overview = useGithubOverview(workspaceId, open, channel.id);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [subscribeOutcome, setSubscribeOutcome] = useState<GithubSubscribeOutcome>(null);
  const [subscribeBusy, setSubscribeBusy] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [reconfirmingId, setReconfirmingId] = useState<string | null>(null);
  const removeInFlightRef = useRef(false);
  const reconfirmInFlightRef = useRef(false);
  const lastUsableOverviewRef = useRef<GithubWorkspaceOverview | undefined>(undefined);
  const subscribeStageRef = useRef<GithubSubscribeStageControl>({
    confirming: false,
    busy: false,
    cancelConfirm: () => undefined,
  });

  const releaseRemove = () => {
    if (!removeInFlightRef.current) return;
    removeInFlightRef.current = false;
    setRemovingId(null);
  };
  const releaseReconfirm = () => {
    if (!reconfirmInFlightRef.current) return;
    reconfirmInFlightRef.current = false;
    setReconfirmingId(null);
  };

  const remove = useMutation({
    mutationFn: (subscriptionId: string) => unsubscribeGithub(workspaceId, subscriptionId),
    onSuccess: () => {
      releaseRemove();
      setRemoveError(null);
      void client.invalidateQueries({ queryKey: githubOverviewPrefix(workspaceId) });
    },
    onError: (error) => {
      releaseRemove();
      setRemoveError(githubFailureMessage(formatMessage, "unsubscribe", error));
    },
    onSettled: () => {
      releaseRemove();
    },
  });

  const reconfirm = useMutation({
    mutationFn: (subscription: GithubSubscription) =>
      subscribeGithub(workspaceId, reconfirmInput(subscription)),
    onSuccess: () => {
      releaseReconfirm();
      setRemoveError(null);
      void client.invalidateQueries({ queryKey: githubOverviewPrefix(workspaceId) });
    },
    onError: (error) => {
      releaseReconfirm();
      setRemoveError(githubFailureMessage(formatMessage, "subscribe", error));
    },
    onSettled: () => {
      releaseReconfirm();
    },
  });

  const startRemove = (subscriptionId: string) => {
    if (removeInFlightRef.current || offline) return;
    removeInFlightRef.current = true;
    setRemovingId(subscriptionId);
    try {
      remove.mutate(subscriptionId);
    } catch (error) {
      releaseRemove();
      throw error;
    }
  };

  const startReconfirm = (subscription: GithubSubscription) => {
    if (reconfirmInFlightRef.current || offline) return;
    reconfirmInFlightRef.current = true;
    setReconfirmingId(subscription.id);
    try {
      reconfirm.mutate(subscription);
    } catch (error) {
      releaseReconfirm();
      throw error;
    }
  };

  const data = overview.data;
  const hideManagementView =
    overview.isError &&
    (isOperatorDenied(overview.error) ||
      serverSaysAbsent(overview.error) ||
      isGithubUnavailable(overview.error));
  // 서버가 `?channelId=` 로 거르지 못하는 옛 응답에도 이 채널 것만 보인다.
  const mine = (data?.subscriptions ?? []).filter(
    (subscription) => subscription.channelId.toLowerCase() === channel.id.toLowerCase()
  );
  const hasUsableInstallation = (data?.installations ?? []).some((installation) => !installation.suspended);
  const hasLiveUsableOverview =
    !hideManagementView && data !== undefined && data.appRegistered && hasUsableInstallation;
  if (hideManagementView) {
    lastUsableOverviewRef.current = undefined;
  } else if (hasLiveUsableOverview) {
    lastUsableOverviewRef.current = data;
  }
  const usableOverview = hideManagementView
    ? undefined
    : hasLiveUsableOverview
      ? data
      : subscribeBusy || subscribeStageRef.current.busy
        ? lastUsableOverviewRef.current
        : undefined;
  const showingManagementView = !hideManagementView && data !== undefined && usableOverview !== undefined;

  useEffect(() => {
    if (!hideManagementView) return;
    // 권한 거부 등 비일시적 오류로 관리 화면을 숨길 때, 이미 끝난 옛 결과 문구가 남지 않게 비운다.
    // 진행 중인 요청이 끝나며 들어오는 결과는 이후 콜백에서 새 상태로 설정된다.
    if (!subscribeStageRef.current.busy) {
      setSubscribeOutcome(null);
    }
    if (!removeInFlightRef.current && !reconfirmInFlightRef.current) {
      setRemoveError(null);
    }
  }, [hideManagementView]);

  useEffect(() => {
    if (
      !open &&
      !subscribeStageRef.current.busy &&
      !removeInFlightRef.current &&
      !reconfirmInFlightRef.current
    ) {
      setSubscribeOutcome(null);
      setRemoveError(null);
      lastUsableOverviewRef.current = undefined;
    }
  }, [open]);
  const dialogBusy = subscribeBusy || removingId !== null || reconfirmingId !== null;
  const isBusy = () =>
    subscribeStageRef.current.busy || removeInFlightRef.current || reconfirmInFlightRef.current;

  // 닫는 길(Esc · 바깥 누름 · 닫기 단추 · 외부 진입 해제)을 한곳에서 관리한다:
  // 요청 중에는 창을 유지해 결과를 놓치거나 중복 요청하지 않게 한다(#7487).
  const requestClose = (next: boolean) => {
    if (!next && isBusy()) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent
        opener={opener.current}
        className="max-h-pane-lg gap-4 overflow-y-auto p-4"
        data-testid="channel-github-dialog"
        onEscapeKeyDown={(event) => {
          if (isComposingEvent(event)) {
            if (subscribeStageRef.current.confirming || isBusy()) event.preventDefault();
            return;
          }
          if (subscribeStageRef.current.confirming) {
            event.preventDefault();
            subscribeStageRef.current.cancelConfirm();
            return;
          }
          if (isBusy()) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isBusy()) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreDialogOpenerFocus(opener.current);
        }}
      >
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle>{CHANNEL_GITHUB_LABEL}</DialogTitle>
          <DialogDescription className="break-keep">
            {channelTitle} 채널에 저장소 소식이 「GitHub」 이름으로 와요. 사람이 쓴 글이 아니라 GitHub가 보낸 알림이에요.
          </DialogDescription>
        </div>

        {overview.isPending && data === undefined ? (
          <Skeleton ready={false} rows={3} />
        ) : hideManagementView || data === undefined ? (
          <GithubLoadFailure
            error={overview.error}
            onRetry={() => void overview.refetch()}
            testId="channel-github-load"
          />
        ) : (
          <>
            {overview.isError && (
              <GithubLoadFailure
                error={overview.error}
                onRetry={() => void overview.refetch()}
                testId="channel-github-load"
              />
            )}
            {usableOverview !== undefined ? (
              <div className="flex min-w-0 flex-col gap-4">
                <section className="flex min-w-0 flex-col gap-1" aria-label="이 채널의 구독">
                  <h3 className="text-body font-semibold text-ink">이 채널의 구독</h3>
                  {mine.length === 0 ? (
                    <p className="break-keep text-meta text-ink-muted" data-testid="channel-github-empty">
                      아직 구독한 저장소가 없어요. 아래에서 저장소를 골라 더해요.
                    </p>
                  ) : (
                    <GithubSubscriptionList
                      subscriptions={mine}
                      onRemove={(subscription) => startRemove(subscription.id)}
                      onReconfirm={(subscription) => startReconfirm(subscription)}
                      reconfirmingId={reconfirmingId}
                      removingId={removingId}
                      offline={offline}
                    />
                  )}
                  {removeError !== null && (
                    <InlineBanner message={removeError} testId="channel-github-remove-error" />
                  )}
                </section>
                <section className="flex min-w-0 flex-col gap-2" aria-label="저장소 더하기">
                  <h3 className="text-body font-semibold text-ink">저장소 더하기</h3>
                  <GithubSubscribeForm
                    workspaceId={workspaceId}
                    channel={channel}
                    channelTitle={channelTitle}
                    overview={usableOverview}
                    offline={offline}
                    stageControlRef={subscribeStageRef}
                    onBusyChange={setSubscribeBusy}
                    onOutcomeChange={setSubscribeOutcome}
                    canRetainConfirm={hasLiveUsableOverview}
                  />
                </section>
              </div>
            ) : !data.appRegistered ? (
              <EmptyInvite
                className="px-0"
                headline="이 서버에는 아직 GitHub 앱이 없어요"
                detail="서버를 관리하는 분이 먼저 앱을 만들어야 해요."
                actions={
                  <Button asChild variant="secondary" size="sm">
                    <Link
                      to={GITHUB_PANE_PATH}
                      aria-disabled={dialogBusy || undefined}
                      className={cn(dialogBusy && "opacity-50 hover:opacity-50")}
                      onClick={(event) => {
                        if (isBusy()) {
                          event.preventDefault();
                          return;
                        }
                        requestClose(false);
                      }}
                    >
                      GitHub 설정 열기
                    </Link>
                  </Button>
                }
                testId="channel-github-no-app"
              />
            ) : (
              <EmptyInvite
                className="px-0"
                headline="연결된 GitHub 계정이 없어요"
                detail="먼저 이 워크스페이스에 GitHub 계정을 연결해야 저장소를 고를 수 있어요."
                actions={
                  <Button asChild variant="secondary" size="sm">
                    <Link
                      to={GITHUB_PANE_PATH}
                      aria-disabled={dialogBusy || undefined}
                      className={cn(dialogBusy && "opacity-50 hover:opacity-50")}
                      onClick={(event) => {
                        if (isBusy()) {
                          event.preventDefault();
                          return;
                        }
                        requestClose(false);
                      }}
                    >
                      GitHub 연결하러 가기
                    </Link>
                  </Button>
                }
                testId="channel-github-no-installation"
              />
            )}
          </>
        )}

        {!showingManagementView && subscribeBusy && (
          <p
            className="break-keep text-meta text-ink-muted"
            role="status"
            data-testid="channel-github-subscribe-pending"
          >
            {formatMessage("common.state.saving")}
          </p>
        )}
        {!showingManagementView && subscribeOutcome !== null && (
          subscribeOutcome.kind === "error" ? (
            <InlineBanner message={subscribeOutcome.message} testId="github-subscribe-error" />
          ) : (
            <p
              className="break-keep text-meta text-ink"
              role="status"
              data-testid="github-subscribe-done"
            >
              {subscribeOutcome.message}
            </p>
          )
        )}
        {!showingManagementView && removeError !== null && (
          <InlineBanner message={removeError} testId="channel-github-remove-error" />
        )}

        <div className="flex justify-end">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-disabled={dialogBusy || undefined}
            className={cn(dialogBusy && "opacity-50 hover:opacity-50")}
            onClick={() => requestClose(false)}
            data-testid="channel-github-close"
          >
            닫기
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
