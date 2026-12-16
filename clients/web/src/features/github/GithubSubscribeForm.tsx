import { useCallback, useEffect, useId, useRef, useState, type MutableRefObject } from "react";
import { Lock } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { Button } from "@/design/ui/button";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { Input } from "@/design/ui/input";
import { cn } from "@/design/lib/cn";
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

type Step = "form" | "confirm";

export interface GithubSubscribeStageControl {
  confirming: boolean;
  busy: boolean;
  cancelConfirm: () => void;
}

export type GithubSubscribeOutcome =
  | { kind: "done"; message: string }
  | { kind: "error"; message: string }
  | null;

export function GithubSubscribeForm({
  workspaceId,
  channel,
  channelTitle,
  overview,
  offline,
  onSubscribed,
  stageControlRef,
  onBusyChange,
  onOutcomeChange,
  canRetainConfirm = true,
}: {
  workspaceId: string;
  channel: { id: string; kind: string };
  channelTitle: string;
  overview: GithubWorkspaceOverview;
  offline: boolean;
  onSubscribed?: (subscription: GithubSubscription) => void;
  stageControlRef?: MutableRefObject<GithubSubscribeStageControl>;
  onBusyChange?: (busy: boolean) => void;
  onOutcomeChange?: (outcome: GithubSubscribeOutcome) => void;
  canRetainConfirm?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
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
  const [step, setStep] = useState<Step>("form");
  // 확인 장면에 들어가는 순간의 요청을 고정한다: 그 뒤 재조회로 설치가 바뀌어도, 사람이 읽고 확인한
  // 것과 다른 계정·저장소로 confirmPrivate 가 나가지 않는다.
  const [frozen, setFrozen] = useState<{
    installationId: number;
    account: string;
    repository: string;
    features: GithubFeatureId[];
    knownPrivate: boolean;
  } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submitRef = useRef<HTMLButtonElement | null>(null);
  // React Query의 isPending 알림은 타이머로 미뤄지므로 요청 시작 직전 동기 잠금을 먼저 세운다(#7487).
  const inFlightRef = useRef(false);
  const [inFlight, setInFlight] = useState(false);
  const confirmingRef = useRef(false);
  const mountedRef = useRef(true);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onOutcomeChangeRef = useRef(onOutcomeChange);
  onOutcomeChangeRef.current = onOutcomeChange;
  const canRetainConfirmRef = useRef(canRetainConfirm);
  canRetainConfirmRef.current = canRetainConfirm;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const releaseInFlight = useCallback(() => {
    if (!inFlightRef.current) return;
    inFlightRef.current = false;
    setInFlight(false);
    onBusyChangeRef.current?.(false);
  }, []);

  const repositories = installation?.repositories ?? [];
  const repositoryName =
    mode === "pick" ? (picked === "" ? null : picked) : normalizeRepositoryName(typed);
  // 목록에 있는 저장소만 공개 여부를 안다. 직접 친 이름이 목록에 있으면 그 사실을 쓴다.
  const known: GithubRepository | null =
    repositoryName === null
      ? null
      : (repositories.find((repo) => repo.fullName.toLowerCase() === repositoryName.toLowerCase()) ?? null);

  const subscribe = useMutation({
    mutationFn: (confirmPrivate: boolean) =>
      subscribeGithub(
        workspaceId,
        confirmPrivate && frozen !== null
          ? {
              channelId: channel.id,
              installationId: frozen.installationId,
              repository: frozen.repository,
              features: frozen.features,
              confirmPrivate: true,
            }
          : {
              channelId: channel.id,
              installationId: installation?.installationId ?? 0,
              repository: repositoryName ?? "",
              features: [...features],
            }
      ),
    onSuccess: (subscription) => {
      const doneMessage = `${subscription.repository} 구독을 추가했어요.`;
      releaseInFlight();
      void client.invalidateQueries({ queryKey: githubOverviewPrefix(workspaceId) });
      setStep("form");
      setFrozen(null);
      setMessage(null);
      setPicked("");
      setTyped("");
      setDone(doneMessage);
      onOutcomeChangeRef.current?.({ kind: "done", message: doneMessage });
      onSubscribed?.(subscription);
    },
    onError: (error) => {
      releaseInFlight();
      if (isPrivateConfirmationRequired(error) && mountedRef.current && canRetainConfirmRef.current) {
        // 서버가 먼저 막았다: 같은 확인 장면으로 간다. 오류 문장을 따로 세우지 않는다.
        freeze();
        setStep("confirm");
        setMessage(null);
        onOutcomeChangeRef.current?.(null);
        return;
      }
      const failureMessage = githubFailureMessage(formatMessage, "subscribe", error);
      setMessage(failureMessage);
      onOutcomeChangeRef.current?.({ kind: "error", message: failureMessage });
    },
    onSettled: () => {
      releaseInFlight();
    },
  });

  const busy = inFlight;
  const confirming = step === "confirm" && frozen !== null;
  confirmingRef.current = confirming;
  const restoreSubmitFocusRef = useRef(false);

  const startSubscribe = useCallback(
    (confirmPrivate: boolean) => {
      if (inFlightRef.current || offline) return;
      inFlightRef.current = true;
      setInFlight(true);
      onOutcomeChangeRef.current?.(null);
      onBusyChangeRef.current?.(true);
      try {
        subscribe.mutate(confirmPrivate);
      } catch (error) {
        releaseInFlight();
        throw error;
      }
    },
    [offline, releaseInFlight, subscribe]
  );

  const cancelConfirm = useCallback(() => {
    if (!confirmingRef.current || inFlightRef.current) return;
    restoreSubmitFocusRef.current = true;
    setStep("form");
    setFrozen(null);
    setMessage(null);
    onOutcomeChangeRef.current?.(null);
  }, []);

  useEffect(() => {
    if (step !== "form" || !restoreSubmitFocusRef.current) return;
    restoreSubmitFocusRef.current = false;
    // 확인 단계가 폼보다 짧아 스크롤이 위로 접힌 좁은 창에서도 제출 단추가 보이도록 스크롤을 막지 않는다.
    submitRef.current?.focus();
  }, [step]);

  if (stageControlRef) {
    stageControlRef.current = {
      confirming,
      get busy() {
        return inFlightRef.current;
      },
      cancelConfirm,
    };
  }

  useEffect(() => {
    return () => {
      if (inFlightRef.current) {
        if (stageControlRef) {
          stageControlRef.current = {
            confirming: false,
            get busy() {
              return inFlightRef.current;
            },
            cancelConfirm: () => undefined,
          };
        }
        return;
      }
      if (stageControlRef) {
        stageControlRef.current = { confirming: false, busy: false, cancelConfirm: () => undefined };
      }
      onBusyChangeRef.current?.(false);
    };
  }, [stageControlRef]);

  // 상위 창(ChannelGithubDialog)이 닫기 경로를 한곳에서 맡지 않는 단독 렌더에서만 Esc 폴백을 건다.
  useEffect(() => {
    if (stageControlRef !== undefined || !confirming) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposingEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      cancelConfirm();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [stageControlRef, confirming, cancelConfirm]);

  function freeze() {
    if (installation === undefined || repositoryName === null) return;
    setFrozen({
      installationId: installation.installationId,
      account: installation.accountLogin,
      repository: repositoryName,
      features: [...features],
      knownPrivate: known?.private === true,
    });
  }

  function toggle(id: GithubFeatureId, on: boolean) {
    setDone(null);
    onOutcomeChangeRef.current?.(null);
    setFeatures((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function submit() {
    if (inFlightRef.current || offline || installation === undefined) return;
    setDone(null);
    setMessage(null);
    onOutcomeChangeRef.current?.(null);
    if (repositoryName === null) {
      setFieldError(mode === "pick" ? "구독할 저장소를 골라 주세요." : REPOSITORY_NAME_HINT);
      return;
    }
    setFieldError(null);
    if (features.size === 0) {
      setMessage("받을 알림을 하나 이상 골라 주세요.");
      return;
    }
    if (needsPrivateConfirmation(channel.kind, known)) {
      // 요청을 보내지 않는다. 열린 창 안의 확인 단계로만 간다 (수용 11 · #7487).
      freeze();
      setStep("confirm");
      return;
    }
    startSubscribe(false);
  }

  if (installation === undefined) return null;

  const optional = overview.features.filter((id) => GITHUB_FEATURES[id].optional);
  const regular = overview.features.filter((id) => !GITHUB_FEATURES[id].optional);

  if (step === "confirm" && frozen !== null) {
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
          onCancel={cancelConfirm}
          onConfirm={() => {
            startSubscribe(true);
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
            setStep("form");
            onOutcomeChangeRef.current?.(null);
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
            setStep("form");
            setFieldError(null);
            setDone(null);
            onOutcomeChangeRef.current?.(null);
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
              setStep("form");
              setFieldError(null);
              setDone(null);
              onOutcomeChangeRef.current?.(null);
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
      {done !== null && (
        <p className="break-keep text-meta text-ink" role="status" data-testid="github-subscribe-done">
          {done}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {offline && <p className="text-meta text-ink-muted"><BlockedReason frame="subscribe" /></p>}
        <Button
          ref={submitRef}
          type="submit"
          size="sm"
          aria-disabled={offline || undefined}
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
