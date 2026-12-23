import type { Ref } from "react";
import { cohostedModelReady, modelsLoadErrorMessage, type CohostedModels } from "@momo/core/features/settings/cohostedModels";
import type { HostPlatform } from "@momo/core/features/settings/cohostedAgent";
import { Button } from "@/design/ui/button";
import { Dialog, DialogBody, DialogContent, DialogHeader } from "@/design/ui/dialog";
import { SetupStep } from "@/features/aiHub/SetupStep";
import { lazyScreen } from "@/features/common/lazyScreen";
import { useExpressions } from "@/features/expressions/context";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CohostedModelSection, loggedInFrom, useCohostedModels } from "./CohostedModelSection";
import { ModelLoginPanel } from "./ModelLoginPanel";

// Reading this as: AI hub overview, first steps of the same-server agent (instance operator only) for internal team
// users on web+Tauri, density 6/10, motion 1/10.

/** 이모티콘 양식은 누를 때 받는다: AI 화면을 여는 사람 대부분에게는 필요 없다. */
const ExpressionMakeForm = lazyScreen(() =>
  import("@/features/expressions/ExpressionMakeForm").then((m) => m.ExpressionMakeForm)
);

/** Hermes의 그림 도구는 ChatGPT 구독으로만 돈다(ADR-0203 I1, `infra/hermes/lockgate.py`). */
const PICTURE_PROVIDER = "openai-codex";

/** 이 Hermes에게 이모티콘을 부탁할 수 있는가. 보관함이 없는 화면과 그림을 못 만드는 로그인에서는 권하지 않는다. */
export function useCanMakeExpressions(models: CohostedModels | null): boolean {
  const { store } = useExpressions();
  return store !== null && models !== null && models.providers.some((entry) => entry.provider === PICTURE_PROVIDER);
}

/** 첫 걸음이 남았는가: 로그인한 구독이 없거나, 정한 모델로 답할 수 없다. */
export function cohostedStepsLeft(models: CohostedModels | null): boolean {
  return models !== null && !cohostedModelReady(models);
}

/**
 * 연결한 Hermes의 첫 걸음 (#8153): 구독으로 로그인 → 모델 고르기 → 말 걸기 → 이모티콘 만들기. 로그인을 이 자리에서 바로 하고,
 * 끝난 걸음은 체크로 남아 다음 할 일이 늘 한눈에 보인다. 언제 서고 걷히는지는 머리 카드가 정한다: 한 번 서면 화면을 떠날 때까지
 * 남는다(로그인이 끝나는 순간 사라져 결과와 초점을 잃지 않게).
 */
export function CohostedFirstSteps({
  workspaceId,
  agentId,
  platform,
  offline,
  modelRef,
  loginSeen,
  onLogin,
  onLoginStarted,
  onTalk,
  onMake,
}: {
  workspaceId: string;
  agentId: string;
  platform: HostPlatform;
  offline: boolean;
  modelRef: Ref<HTMLDivElement>;
  /** 로그인 화면이 본 로그인. 로그인은 끝났는데 Hermes의 모델 목록에 아직 없는 때가 있다(다시 시작해야 새 로그인을 읽는다). */
  loginSeen: boolean;
  onLogin: (seen: boolean) => void;
  onLoginStarted: () => void;
  onTalk: () => void;
  onMake: () => void;
}) {
  const formatMessage = useFormatMessage();
  const query = useCohostedModels(workspaceId);
  const models = query.data?.kind === "ready" ? query.data.models : null;
  const listed = models !== null && models.providers.length > 0;
  const loggedIn = listed || loginSeen;
  const modelReady = models !== null && cohostedModelReady(models);
  const canMake = useCanMakeExpressions(models);
  const { store } = useExpressions();
  const doneLabel = formatMessage("aiHub.hermes.stepDone");

  return (
    <ol
      className="flex min-w-0 flex-col gap-4 border-t border-line pt-3"
      aria-label={formatMessage("aiHub.hermes.stepsLabel")}
      data-testid="ai-cohosted-steps"
    >
      <SetupStep
        index={1}
        done={loggedIn}
        state="now"
        doneLabel={doneLabel}
        title={formatMessage("aiHub.hermes.stepLogin")}
        testId="ai-cohosted-step-login"
      >
        <ModelLoginPanel
          embedded
          workspaceId={workspaceId}
          agentId={agentId}
          platform={platform}
          offline={offline}
          loggedIn={loggedInFrom(query.data)}
          onLogin={onLogin}
          onStarted={onLoginStarted}
        />
      </SetupStep>
      <SetupStep
        index={2}
        done={modelReady}
        state={loggedIn ? "now" : "later"}
        doneLabel={doneLabel}
        title={formatMessage("aiHub.hermes.stepModel")}
        testId="ai-cohosted-step-model"
        detail={
          loggedIn && models !== null && !listed && !query.isFetching ? (
            <span role="status">
              {query.isError ? modelsLoadErrorMessage(null) : formatMessage("aiHub.hermes.modelsMissing")}
            </span>
          ) : null
        }
        action={
          loggedIn && models !== null && !listed ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="tap-target"
              aria-busy={query.isFetching || undefined}
              disabled={offline || query.isFetching}
              onClick={() => void query.refetch()}
              data-testid="ai-cohosted-step-model-reload"
            >
              {formatMessage("aiHub.hermes.reload")}
            </Button>
          ) : null
        }
      >
        {models === null || (loggedIn && listed) ? (
          <CohostedModelSection ref={modelRef} workspaceId={workspaceId} offline={offline} invite={false} variant="step" />
        ) : null}
      </SetupStep>
      <SetupStep
        index={3}
        done={false}
        state={modelReady ? "now" : "later"}
        doneLabel={doneLabel}
        title={formatMessage("aiHub.hermes.stepTalk")}
        testId="ai-cohosted-step-talk"
        action={
          modelReady ? (
            <Button type="button" size="sm" variant="secondary" className="tap-target" onClick={onTalk} data-testid="ai-cohosted-open-dm">
              {formatMessage("aiHub.hero.openDm")}
            </Button>
          ) : null
        }
      />
      {store !== null && (
        <SetupStep
          index={4}
          done={false}
          state={modelReady && canMake ? undefined : "later"}
          doneLabel={doneLabel}
          title={formatMessage("aiHub.hermes.stepMake")}
          testId="ai-cohosted-step-make"
          // 그림은 ChatGPT 구독으로만 만든다. Claude로만 로그인했을 때 까닭을 말한다.
          detail={modelReady && !canMake ? formatMessage("aiHub.hermes.makeNeedsChatgpt") : null}
          action={
            modelReady && canMake ? (
              <Button type="button" size="sm" variant="secondary" className="tap-target" onClick={onMake} data-testid="ai-cohosted-make">
                {formatMessage("aiHub.hermes.make")}
              </Button>
            ) : null
          }
        />
      )}
    </ol>
  );
}

/** 있는 「AI와 만들기」 양식을 이 Hermes를 고른 채로 연다. 보내면 그 대화로 가고, 결과는 거기에 승인 카드로 온다. */
export function CohostedMakeDialog({
  open,
  onOpenChange,
  agentId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentId: string;
}) {
  const formatMessage = useFormatMessage();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent data-testid="ai-cohosted-make-dialog">
          <DialogHeader title={formatMessage("aiHub.hermes.stepMake")} />
          {/* 양식이 보내기 줄까지 스스로 그린다. 창의 발이 없어 아래 여백을 여기서 준다. */}
          <DialogBody className="pb-6">
            <ExpressionMakeForm
              initialAgentId={agentId}
              onImport={() => onOpenChange(false)}
              onClose={() => onOpenChange(false)}
            />
          </DialogBody>
        </DialogContent>
      )}
    </Dialog>
  );
}
