import { useImperativeHandle, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { ABSENT_STATUSES } from "@momo/core/features/capabilities/serverSurfaces";
import { isOperatorDenied } from "@momo/core/features/settings/model";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  restoreDialogOpenerFocus,
  useRestoreFocusOnClose,
} from "@/design/ui/dialog";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { fetchGithubOverview, subscribeGithub, unsubscribeGithub } from "@momo/core/features/github/api";
import {
  CHANNEL_GITHUB_LABEL,
  GITHUB_PANE_PATH,
  githubFailureMessage,
  reconfirmInput,
  type GithubSubscription,
  type GithubWorkspaceOverview,
} from "@momo/core/features/github/model";
import type { Channel } from "@momo/core/lib/api";
import { GithubLoadFailure } from "./GithubStates";
import {
  GithubSubscribeDone,
  GithubSubscribeFields,
  GithubSubscribeSession,
  type GithubSubscribeFlow,
} from "./GithubSubscribeForm";
import { GithubSubscriptionList } from "./GithubSubscriptionList";
import { githubOverviewKey, githubOverviewPrefix } from "./githubQueries";

// =============================================================================
// 채널 ⋮ › GitHub 알림 (ADR-0205 D10, #3955). 이 채널의 구독을 보고, 저장소를 더하고, 해제한다.
//
// 열린 동안만 질의한다(부모가 열릴 때만 세운다). 읽기는 소유자·관리자만 된다: 403 이면 누가 하는지
// 말하고 폼은 세우지 않는다. 앱도 연결도 없으면 이 채널에서 할 수 있는 일이 없으므로 허브 화면으로
// 가는 길 하나만 둔다(연결은 워크스페이스 단위의 일이다).
// =============================================================================

interface DialogProps {
  workspaceId: string;
  channel: Channel;
  channelTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: RefObject<HTMLElement | null>;
}

export function ChannelGithubDialog(props: DialogProps) {
  useRestoreFocusOnClose(props.open, props.opener);
  if (!props.open) return null;
  const scope = githubOverviewKey(props.workspaceId, props.channel.id);
  return <ChannelGithubSession key={JSON.stringify(scope)} {...props} />;
}

// A missing endpoint or an unconfigured integration also invalidates consent.
const GITHUB_DENIALS = [401, 403, ...ABSENT_STATUSES, 503];

function ChannelGithubSession(props: DialogProps) {
  const deny = useRef<((error: unknown) => void) | null>(null);
  return (
    <GithubSubscribeSession
      workspaceId={props.workspaceId}
      channelId={props.channel.id}
      onDenied={error => deny.current?.(error)}
    >
      {subscribe => <ChannelGithubContent {...props} subscribe={subscribe} denyRef={deny} />}
    </GithubSubscribeSession>
  );
}

function ChannelGithubContent({
  workspaceId, channel, open, channelTitle, onOpenChange, opener, subscribe, denyRef,
}: DialogProps & {
  subscribe: GithubSubscribeFlow;
  denyRef: RefObject<((error: unknown) => void) | null>;
}) {
  const [revision, setRevision] = useState(0);
  const overview = useGuardedCachedQuery({
    queryKey: githubOverviewKey(workspaceId, channel.id),
    queryFn: () => fetchGithubOverview(workspaceId, channel.id),
    retry: false,
    refetchOnMount: "always",
    freshOnly: true,
    keepPrevious: true,
    deniedStatuses: GITHUB_DENIALS,
    onDenied: () => {
      // 403과 다음 성공이 같은 렌더에 와도 이전 입력과 동의를 넘기지 않는다.
      detach();
      setRevision(value => value + 1);
    },
  });
  const { data, refetch } = overview;
  const loadError = overview.lastError ?? overview.error ?? null;
  const { deny } = overview;
  useImperativeHandle(denyRef, () => error => deny(error, 403), [deny]);
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const client = useQueryClient();
  const [removeError, setRemoveError] = useState<string | null>(null);
  const { state: subscription, detach } = subscribe;
  const closeRef = useRef<HTMLButtonElement>(null);
  const onRetry = () => {
    closeRef.current?.focus();
    void refetch();
  };

  const [removingId, setRemovingId] = useState<string | null>(null);
  const [reconfirmingId, setReconfirmingId] = useState<string | null>(null);
  const removeInFlightRef = useRef(false);
  const reconfirmInFlightRef = useRef(false);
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
      if (isOperatorDenied(error)) {
        deny(error, 403);
      }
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
      if (isOperatorDenied(error)) {
        deny(error, 403);
      }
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

  // 연결 소실은 이미 보낸 요청의 확인까지만 유지한다. 권한 거부에는 이 예외가 없다.
  const connected = data?.appRegistered && data.installations.some((item) => !item.suspended);
  const previous = useRef<{ data?: GithubWorkspaceOverview; revision: number }>({ revision });
  const keepConfirmation = subscribe.busy && subscribe.frozen !== null && previous.current.revision === revision;
  const usableOverview = connected ? data : data && keepConfirmation ? previous.current.data : undefined;
  const showingManagementView = usableOverview !== undefined;
  useLayoutEffect(() => {
    if (previous.current.data && (!usableOverview || previous.current.revision !== revision)) {
      if (data && !usableOverview) detach();
      closeRef.current?.focus();
    }
    previous.current = { data: usableOverview, revision };
  }, [data, usableOverview, revision, detach]);

  // 서버가 `?channelId=` 로 거르지 못하는 옛 응답에도 이 채널 것만 보인다.
  const mine = (data?.subscriptions ?? []).filter(
    (item) => item.channelId.toLowerCase() === channel.id.toLowerCase()
  );
  const dialogBusy = subscribe.busy || removingId !== null || reconfirmingId !== null;
  const isBusy = () => subscribe.isBusy() || removeInFlightRef.current || reconfirmInFlightRef.current;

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
        data-testid="channel-github-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          closeRef.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (isBusy() || isComposingEvent(event)) {
            event.preventDefault();
          } else if (subscribe.frozen !== null) {
            event.preventDefault();
            subscribe.reset();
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
        <DialogHeader
          title={CHANNEL_GITHUB_LABEL}
          description={
            <>
              {channelTitle} 채널에 저장소 소식이 「GitHub」 이름으로 와요. 사람이 쓴 글이 아니라 GitHub가 보낸 알림이에요.
            </>
          }
        />

        <DialogBody>
          {loadError === null && data === undefined ? (
            <Skeleton ready={false} rows={3} />
          ) : data === undefined ? (
            <GithubLoadFailure
              error={loadError}
              onRetry={onRetry}
              testId="channel-github-load"
            />
          ) : (
            <>
              {loadError !== null && (
                <GithubLoadFailure
                  error={loadError}
                  onRetry={onRetry}
                  testId="channel-github-load"
                />
              )}
              {usableOverview !== undefined ? (
                <div key={revision} className="flex min-w-0 flex-col gap-4">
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
                    <GithubSubscribeFields
                      flow={subscribe}
                      channel={channel}
                      channelTitle={channelTitle}
                      overview={usableOverview}
                      offline={offline}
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

          {!showingManagementView && subscribe.busy && (
            <p
              className="break-keep text-meta text-ink-muted"
              role="status"
              data-testid="channel-github-subscribe-pending"
            >
              {formatMessage("common.state.saving")}
            </p>
          )}
          {!showingManagementView && subscription.kind === "error" && (
            <InlineBanner message={subscription.message} testId="github-subscribe-error" />
          )}
          {!showingManagementView && subscription.kind === "done" && <GithubSubscribeDone />}
          {!showingManagementView && removeError !== null && (
            <InlineBanner message={removeError} testId="channel-github-remove-error" />
          )}
        </DialogBody>

        <DialogFooter>
          <Button
            ref={closeRef}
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
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
