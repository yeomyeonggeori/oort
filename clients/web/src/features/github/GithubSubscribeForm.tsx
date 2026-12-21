import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { Button } from "@/design/ui/button";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { Input } from "@/design/ui/input";
import { cn } from "@/design/lib/cn";
import { isOperatorDenied } from "@momo/core/features/settings/model";
import { subscribeGithub } from "@momo/core/features/github/api";
import {
  GITHUB_FEATURES,
  REPOSITORY_NAME_HINT,
  githubFailureMessage,
  installationSelectionSentence,
  isPrivateConfirmationRequired,
  needsPrivateConfirmation,
  normalizeRepositoryName,
  privateConfirmationSentence,
  repositoryInputMode,
  type GithubFeatureId,
  type GithubRepository,
  type GithubSubscription,
  type GithubWorkspaceOverview,
} from "@momo/core/features/github/model";
import { Field, SelectField } from "@/features/settings/SettingsFields";
import { githubOverviewPrefix } from "./githubQueries";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 채널에 저장소를 구독하는 폼 (ADR-0205 D5·D6, 수용 11, #3955).
//
// 지키는 것 셋:
//   1. 비공개 확인 없이는 구독 요청 자체를 보내지 않는다. 판정은 코어의 `needsPrivateConfirmation`
//      이고, 서버가 마지막 말을 한다(같은 식이다). 확인 단계는 폼 아래 한 장면으로 서고,
//      그 장면에서만 `confirmPrivate: true` 가 나간다. 서버가 먼저 409 로 막으면(우리 눈에는
//      공개로 보였는데 서버는 아니라고 한 경우) 같은 확인 장면으로 간다.
//   2. 「모든 저장소」 설치에서는 저장소 목록을 믿지 않는다. `owner/repo` 를 직접 받고, 목록에 없는
//      이름은 공개 여부를 알 수 없어 비공개로 취급한다.
//   3. 받을 알림을 하나도 안 고른 채 보내지 않는다.
// =============================================================================

interface Draft {
  installationId: number;
  account: string;
  repository: string;
  features: GithubFeatureId[];
  knownPrivate: boolean;
}

type SubscribeState =
  | { kind: "idle" }
  | { kind: "confirm"; frozen: Draft }
  | { kind: "pending"; frozen: Draft | null; detached: boolean }
  | { kind: "error"; frozen: Draft | null; message: string }
  | { kind: "done"; repository: string };

const idle = { kind: "idle" } as const;

// 창이 소유한다. 권한을 잃어 입력 폼이 교체돼도 미결 요청은 하나이고 결과도 한 곳에서만 읽는다.
function useGithubSubscribe(
  workspaceId: string,
  channelId: string,
  onSubscribed?: (subscription: GithubSubscription) => void,
  onDenied?: (error: unknown) => void
) {
  const client = useQueryClient();
  const formatMessage = useFormatMessage();
  const [state, setState] = useState<SubscribeState>(idle);
  // 같은 이벤트 안에서 들어오는 두 번째 확정과 닫기도 렌더를 기다리지 않고 차단한다.
  const inFlight = useRef(false);
  const mutation = useMutation({
    mutationFn: ({ draft, confirmed }: { draft: Draft; confirmed: boolean }) =>
      subscribeGithub(workspaceId, {
        channelId,
        installationId: draft.installationId,
        repository: draft.repository,
        features: draft.features,
        ...(confirmed ? { confirmPrivate: true } : {}),
      }),
    onSuccess: (subscription) => {
      inFlight.current = false;
      setState({ kind: "done", repository: subscription.repository });
      void client.invalidateQueries({ queryKey: githubOverviewPrefix(workspaceId) });
      onSubscribed?.(subscription);
    },
    onError: (error, { draft, confirmed }) => {
      inFlight.current = false;
      if (isOperatorDenied(error)) onDenied?.(error);
      const message = githubFailureMessage(formatMessage, "subscribe", error);
      setState((current) => {
        if (current.kind !== "pending") return current;
        // 서버가 공개로 보인 저장소의 확인을 요구할 때만 최초 요청 대상을 그대로 보여 준다.
        if (!current.detached && !confirmed && isPrivateConfirmationRequired(error)) {
          return { kind: "confirm", frozen: draft };
        }
        return { kind: "error", frozen: isOperatorDenied(error) ? null : current.frozen, message };
      });
    },
  });

  const send = (draft: Draft, confirmed: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState({ kind: "pending", frozen: confirmed ? draft : null, detached: false });
    try {
      mutation.mutate({ draft, confirmed });
    } catch (error) {
      inFlight.current = false;
      setState({
        kind: "error",
        frozen: confirmed ? draft : null,
        message: githubFailureMessage(formatMessage, "subscribe", error),
      });
    }
  };
  const reset = useCallback(() => {
    if (!inFlight.current) setState(idle);
  }, []);
  const detach = useCallback(() => {
    // 잃은 권한으로 읽었던 동의 내용은 새 폼에 넘기지 않는다. 이미 보낸 요청의 결과만 남긴다.
    setState((current) => {
      if (current.kind === "pending") return { kind: "pending", frozen: null, detached: true };
      if (current.kind === "error") return { ...current, frozen: null };
      return current.kind === "confirm" ? idle : current;
    });
  }, []);
  return {
    state,
    frozen: "frozen" in state ? state.frozen : null,
    busy: state.kind === "pending",
    isBusy: () => inFlight.current,
    confirm: (draft: Draft) => {
      if (!inFlight.current) setState({ kind: "confirm", frozen: draft });
    },
    reset,
    detach,
    send,
  };
}

export type GithubSubscribeFlow = ReturnType<typeof useGithubSubscribe>;

// 채널 창 전체를 감싼다. 폼이 사라져도 이 경계는 창을 닫을 때까지 남는다.
export function GithubSubscribeSession({
  workspaceId,
  channelId,
  onDenied,
  children,
}: {
  workspaceId: string;
  channelId: string;
  onDenied: (error: unknown) => void;
  children: (flow: GithubSubscribeFlow) => ReactNode;
}) {
  const flow = useGithubSubscribe(workspaceId, channelId, undefined, onDenied);
  return children(flow);
}

export function GithubSubscribeDone({ repository }: { repository?: string }) {
  return (
    <p className="break-keep text-meta text-ink" role="status" data-testid="github-subscribe-done">
      {repository ? `${repository} ` : null}구독을 추가했어요.
    </p>
  );
}

interface FormProps {
  workspaceId: string;
  channel: { id: string; kind: string };
  channelTitle: string;
  overview: GithubWorkspaceOverview;
  offline: boolean;
  onSubscribed?: (subscription: GithubSubscription) => void;
}

export function GithubSubscribeForm(props: FormProps) {
  const flow = useGithubSubscribe(props.workspaceId, props.channel.id, props.onSubscribed);
  return <GithubSubscribeFields {...props} flow={flow} standalone />;
}

export function GithubSubscribeFields({
  channel,
  channelTitle,
  overview,
  offline,
  flow,
  standalone = false,
}: Pick<FormProps, "channel" | "channelTitle" | "overview" | "offline"> & {
  flow: GithubSubscribeFlow;
  standalone?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { state, frozen, busy, reset } = flow;
  const formId = useId();
  const usable = overview.installations.filter((installation) => !installation.suspended);
  const [installationId, setInstallationId] = useState<number | null>(usable[0]?.installationId ?? null);
  const installation =
    usable.find((candidate) => candidate.installationId === installationId) ?? usable[0];
  const mode = repositoryInputMode(installation);
  const [picked, setPicked] = useState("");
  const [typed, setTyped] = useState("");
  const [features, setFeatures] = useState<ReadonlySet<GithubFeatureId>>(
    () => new Set(overview.defaultFeatures)
  );
  const [validation, setValidation] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const message = state.kind === "error" ? state.message : validation;
  const submitRef = useRef<HTMLButtonElement | null>(null);
  const wasConfirming = useRef(false);

  useLayoutEffect(() => {
    if (state.kind === "done") {
      setPicked("");
      setTyped("");
    }
    if (wasConfirming.current && frozen === null) submitRef.current?.focus();
    wasConfirming.current = frozen !== null;
  }, [frozen, state.kind]);

  useEffect(() => {
    if (!standalone || frozen === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposingEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      reset();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [standalone, frozen, reset]);

  const repositories = installation?.repositories ?? [];
  const repositoryName =
    mode === "pick" ? (picked === "" ? null : picked) : normalizeRepositoryName(typed);
  // 목록에 있는 저장소만 공개 여부를 안다. 직접 친 이름이 목록에 있으면 그 사실을 쓴다.
  const known: GithubRepository | null =
    repositoryName === null
      ? null
      : (repositories.find((repo) => repo.fullName.toLowerCase() === repositoryName.toLowerCase()) ?? null);

  function toggle(id: GithubFeatureId, on: boolean) {
    reset();
    setValidation(null);
    setFeatures((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function submit() {
    if (flow.isBusy() || offline || installation === undefined) return;
    reset();
    setValidation(null);
    if (repositoryName === null) {
      setFieldError(mode === "pick" ? "구독할 저장소를 골라 주세요." : REPOSITORY_NAME_HINT);
      return;
    }
    setFieldError(null);
    if (features.size === 0) {
      setValidation("받을 알림을 하나 이상 골라 주세요.");
      return;
    }
    const draft = {
      installationId: installation.installationId,
      account: installation.accountLogin,
      repository: repositoryName,
      features: [...features],
      knownPrivate: known?.private === true,
    };
    if (needsPrivateConfirmation(channel.kind, known)) flow.confirm(draft);
    else flow.send(draft, false);
  }

  if (installation === undefined) return null;

  const optional = overview.features.filter((id) => GITHUB_FEATURES[id].optional);
  const regular = overview.features.filter((id) => !GITHUB_FEATURES[id].optional);

  if (frozen !== null) {
    return (
      <div className="flex min-w-0 flex-col" data-testid="github-subscribe-form">
        <ConfirmStage
          icon={<Lock aria-hidden="true" />}
          title="공개 채널에 비공개일 수 있는 저장소를 연결해요"
          description={
            <>
              {frozen.account} 계정의 저장소예요.{" "}
              {privateConfirmationSentence(channelTitle, frozen.repository, frozen.knownPrivate, frozen.features)}
            </>
          }
          tone="default"
          cancelLabel={formatMessage("common.action.cancel")}
          confirmLabel="확인했어요, 구독하기"
          busyLabel={formatMessage("common.state.saving")}
          busy={busy}
          error={message}
          lockedReason={offline ? <BlockedReason frame="subscribe" /> : undefined}
          onCancel={reset}
          onConfirm={() => {
            if (!offline) flow.send(frozen, true);
          }}
          testId="github-private-confirm"
          cancelTestId="github-private-cancel"
          confirmTestId="github-private-accept"
          errorTestId="github-subscribe-error"
        />
      </div>
    );
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      data-testid="github-subscribe-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {usable.length > 1 && (
        <SelectField
          id={`${formId}-installation`}
          label="GitHub 계정"
          value={String(installation.installationId)}
          choices={usable.map((candidate) => ({
            id: String(candidate.installationId),
            label: `${candidate.accountLogin} (${installationSelectionSentence(candidate.repositorySelection)})`,
          }))}
          onChange={(id) => {
            setInstallationId(Number(id));
            setPicked("");
            setTyped("");
            setFieldError(null);
            setValidation(null);
            reset();
          }}
          disabled={busy}
          testId="github-subscribe-installation"
        />
      )}

      {mode === "pick" ? (
        <SelectField
          id={`${formId}-repo`}
          label="저장소"
          value={picked}
          choices={[
            { id: "", label: "저장소를 골라 주세요" },
            ...repositories.map((repo) => ({
              id: repo.fullName,
              label: repo.private ? `${repo.fullName} (비공개)` : repo.fullName,
            })),
          ]}
          onChange={(id) => {
            setPicked(id);
            setFieldError(null);
            setValidation(null);
            reset();
          }}
          disabled={busy}
          hint={fieldError ?? undefined}
          hintTone={fieldError ? "danger" : "muted"}
          testId="github-subscribe-repo"
        />
      ) : (
        <Field
          label="저장소 (owner/repo)"
          htmlFor={`${formId}-repo`}
          hint={
            installation.repositorySelection === "all"
              ? "「모든 저장소」로 설치돼 있어서 목록 대신 이름을 직접 적어요. 공개인지 알 수 없어 비공개로 취급해요."
              : "이 설치가 알려 준 저장소 목록이 비어 있어요. 이름을 직접 적어 주세요."
          }
          error={fieldError}
        >
          <Input
            id={`${formId}-repo`}
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              setFieldError(null);
              setValidation(null);
              reset();
            }}
            placeholder="yeomyeonggeori/oort"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            data-testid="github-subscribe-repo-input"
          />
        </Field>
      )}

      <fieldset className="flex min-w-0 flex-col gap-2" disabled={busy}>
        <legend className="pb-1 text-meta text-ink-muted">받을 알림</legend>
        <ul className="flex min-w-0 flex-col" data-testid="github-subscribe-features">
          {[...regular, ...optional].map((id) => {
            const copy = GITHUB_FEATURES[id];
            const inputId = `${formId}-feature-${id}`;
            return (
              <li key={id} className="border-b border-line last:border-b-0">
                <label
                  htmlFor={inputId}
                  className="tap-target press flex min-w-0 cursor-pointer items-start gap-2 py-2 hover:bg-surface-hover"
                >
                  <input
                    id={inputId}
                    type="checkbox"
                    checked={features.has(id)}
                    onChange={(event) => toggle(id, event.target.checked)}
                    className="mt-1 accent-accent focus-visible:focus-ring"
                    data-testid={`github-feature-${id}`}
                  />
                  <span className="flex min-w-0 flex-col gap-px">
                    <span className="text-body text-ink">
                      {copy.label}
                      {copy.optional && (
                        <span className="ml-2 text-meta text-ink-muted">선택</span>
                      )}
                    </span>
                    <span className="break-keep text-meta text-ink-muted">{copy.detail}</span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </fieldset>

      {message !== null && (
        <p className="break-keep text-meta text-danger" role="alert" data-testid="github-subscribe-error">
          {message}
        </p>
      )}
      {state.kind === "done" && <GithubSubscribeDone repository={state.repository} />}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {offline && <p className="text-meta text-ink-muted"><BlockedReason frame="subscribe" /></p>}
        <Button
          ref={submitRef}
          type="submit"
          size="sm"
          aria-disabled={offline || busy || undefined}
          aria-busy={busy || undefined}
          className={cn(offline && "opacity-50")}
          data-testid="github-subscribe-submit"
        >
          {busy ? formatMessage("common.state.saving") : "구독하기"}
        </Button>
      </div>
    </form>
  );
}
