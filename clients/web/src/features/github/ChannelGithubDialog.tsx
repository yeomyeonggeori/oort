import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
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
  GithubSubscribeDone,
  GithubSubscribeFields,
  GithubSubscribeSession,
  type GithubSubscribeFlow,
} from "./GithubSubscribeForm";
import { GithubSubscriptionList } from "./GithubSubscriptionList";
import { githubOverviewKey, githubOverviewPrefix, useGithubOverview } from "./githubQueries";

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

type Access =
  | { kind: "checking"; revision: number }
  | { kind: "granted"; revision: number }
  | { kind: "denied"; revision: number; error: unknown };

function ChannelGithubSession(props: DialogProps) {
  const { workspaceId, channel } = props;
  const [access, setAccess] = useState<Access>({ kind: "checking", revision: 0 });
  const deny = useCallback((error: unknown) => {
    // 거부 직후 성공까지 한 렌더로 합쳐져도 이전 입력·동의는 폐기한다.
    setAccess(({ revision }) => ({ kind: "denied", error, revision: revision + 1 }));
  }, []);

  const grant = useCallback(() => {
    setAccess(({ revision }) => ({ kind: "granted", revision }));
  }, []);

  return (
    <GithubSubscribeSession workspaceId={workspaceId} channelId={channel.id} onDenied={deny}>
      {(subscribe) => (
        <ChannelGithubContent
          {...props}
          access={access}
          onGranted={grant}
          onDenied={deny}
          subscribe={subscribe}
        />
      )}
    </GithubSubscribeSession>
  );
}

function ChannelGithubContent({
  workspaceId,
  channel,
  channelTitle,
  open,
  onOpenChange,
  opener,
  access,
  onGranted,
  onDenied,
  subscribe,
}: DialogProps & {
  access: Access;
  onGranted: () => void;
  onDenied: (error: unknown) => void;
  subscribe: GithubSubscribeFlow;
}) {
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const client = useQueryClient();
  const [removeError, setRemoveError] = useState<string | null>(null);
  const { state: subscription, detach } = subscribe;
  const closeRef = useRef<HTMLButtonElement>(null);
  const overview = useGithubOverview(workspaceId, open, channel.id);
  const { revision } = access;
  const data = access.kind === "granted" ? overview.data : undefined;
  const loadError = overview.error ?? (access.kind === "denied" ? access.error : null);

  // React Query의 렌더 알림은 합쳐질 수 있다. 403과 500이 한 틱에 와도 거부를 놓치지 않게
  // 이 채널의 각 응답을 순서대로 읽는다. 캐시 쓰기나 다른 채널의 성공은 권한 확인이 아니다.
  useLayoutEffect(() => {
    const cache = client.getQueryCache();
    const query = cache.find({ queryKey: githubOverviewKey(workspaceId, channel.id) });
    return cache.subscribe((event) => {
      if (event.query !== query || event.type !== "updated") return;
      const { action } = event;
      if (action.type === "success" && !action.manual) {
        onGranted();
      } else if (action.type === "error") {
        const error = action.error;
        if (isOperatorDenied(error) || serverSaysAbsent(error) || isGithubUnavailable(error)) {
          detach();
          onDenied(error);
        }
      }
    });
  }, [client, workspaceId, channel.id, detach, onGranted, onDenied]);

  // 재열기 직전 조회가 아직 유효한 캐시로 남아 있어도 다시 확인한다.
  const { isFetchedAfterMount, fetchStatus, refetch } = overview;
  useEffect(() => {
    if (!isFetchedAfterMount && fetchStatus === "idle") void refetch();
  }, [isFetchedAfterMount, fetchStatus, refetch]);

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
        detach();
        onDenied(error);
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
        detach();
        onDenied(error);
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
      if (access.kind === "granted" && !usableOverview) detach();
      closeRef.current?.focus();
    }
    previous.current = { data: usableOverview, revision };
  }, [usableOverview, revision, access.kind, detach]);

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
        className="max-h-pane-lg gap-4 overflow-y-auto p-4"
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
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle>{CHANNEL_GITHUB_LABEL}</DialogTitle>
          <DialogDescription className="break-keep">
            {channelTitle} 채널에 저장소 소식이 「GitHub」 이름으로 와요. 사람이 쓴 글이 아니라 GitHub가 보낸 알림이에요.
          </DialogDescription>
        </div>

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

        <div className="flex justify-end">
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
        </div>
      </DialogContent>
    </Dialog>
  );
}
