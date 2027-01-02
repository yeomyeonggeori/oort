import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useInRouterContext, type NavigateFunction } from "react-router-dom";
import { Check, CircleAlert, Clock, Copy, Info, KeyRound, Link2 } from "lucide-react";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { BlockedReason } from "@/features/common/BlockedReason";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { Field } from "@/features/settings/SettingsFields";
import {
  agentDisplayNameIssue,
  agentDisplayNameIssueMessage,
  agentHandleIssue,
  agentHandleIssueMessage,
  normalizeAgentHandle,
} from "@/features/agentHub/createModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { absoluteApiBase } from "@/lib/serverBase";
import { ApiError } from "@momo/core/lib/api";
import { renamedAgentInviteDraft, type AgentInviteClassification } from "@momo/core/features/hostedAgents/agentInvite";
import type { NumberedIdentity } from "@momo/core/features/hostedAgents/externalPresets";
import {
  createHostedOauthConnection,
  personalExternalRegistrationQueryKey,
} from "@momo/core/features/hostedAgents/api";
import { hostedFailureMessage, type HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import { hostedOauthWizard } from "@momo/core/features/hostedAgents/oauthWizard";
import { agentPortEndpoint } from "@momo/core/features/hostedAgents/presets";
import { rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { useAgentPhoto } from "./agentPhoto";
import { chatgptHref, openChatgpt } from "./chatgptApp";
import { ChoiceList } from "./ChoiceList";
import { DotsInvitePage } from "./DotsInvitePage";
import { hostedListQueryKey, writeHostedListRow } from "./hostedCredentialScope";
import {
  InviteScopeRow,
  RouterNavigateCapture,
  useInviteScopeChoice,
  useSendableProduct,
  WORKSPACE_REGISTRATION_SETTINGS_PATH,
} from "./InviteScopeRow";
import { OauthWaitPage, useOauthWatch, type OauthDoorNext } from "./OauthWaitPages";

// =============================================================================
// 주소 연결(OAuth) 만들기의 앞 두 걸음 (ADR-0162 증보 11 OA1, 시안 12-11 2판 X-0 ㉮ · X-1 · X-2).
//
// 서버가 목록 응답에 `oauthAvailable: true`를 실을 때만 부르는 쪽(CreateAgentFlow)이 이 창을 연다.
// 걸음 · 주 단추 · 뒤로 가기는 코어 `hostedOauthWizard` 한 곳이 정하고, 이 파일은 그 답을 그린다.
// 「연결 값」을 고르면 `onCredential`로 지금의 흐름에 넘긴다. 기다림 · 연결됨 · 기한 지남(X-3 ~ X-5)은
// `OauthWaitPages`가 그리고, 목록에서 연 연결(`resume`)은 그 연결의 지금 걸음에서 이어 간다.
//
// 닷츠를 데려올 때(`dots`, #8092)는 이 창이 상태만 들고, 이름과 주소를 한 장(`DotsInvitePage`)에 그린다: 단추 하나가 주소를 복사하고 연결을 만들고
// ChatGPT를 연다. 그 장이 곧 기다리는 장이라 상대가 들어오면 스스로 넘어간다.
// =============================================================================

const STEP_KEYS = [
  "hostedAgents.oauthSteps.method",
  "hostedAgents.oauthSteps.name",
  "hostedAgents.oauthSteps.address",
  "hostedAgents.oauthSteps.wait",
  "hostedAgents.oauthSteps.connected",
] as const;

/** 저절로 채운 이름이 서버에서 겹쳤을 때 번호를 올려 다시 묻는 횟수. */
const SEED_RETRIES = 5;

/** 닷츠를 데려오는 창의 재료. 이름은 주인의 것으로 채워 온다. */
export interface DotsBring {
  seed: NumberedIdentity;
  /** 겹치거나, 옛 연결에 묶인 이름 다음의 것. */
  next: (seed: NumberedIdentity) => NumberedIdentity;
  /** 끊겼거나 시간이 지나 다시 잇는다: 주소는 상대가 이미 들고 있을 수 있다. */
  again?: boolean;
}

const PAGE = {
  method: { n: 1, title: "hostedAgents.oauthMethod.title", lead: "hostedAgents.oauthMethod.lead" },
  name: { n: 2, title: "hostedAgents.oauthName.title", lead: "hostedAgents.oauthName.lead" },
  address: { n: 3, title: "hostedAgents.oauthAddress.title", lead: "hostedAgents.oauthAddress.lead" },
} as const;

const METHOD = {
  address: { title: "hostedAgents.oauthMethod.addressTitle", detail: "hostedAgents.oauthMethod.addressDetail", icon: Link2 },
  credential: { title: "hostedAgents.oauthMethod.credentialTitle", detail: "hostedAgents.oauthMethod.credentialDetail", icon: KeyRound },
} as const;

type Method = keyof typeof METHOD;

export function OauthConnectDialog({ open, onOpenChange, onCredential, opener, resume = null, check, onRecheck, rechecking = false, lead = null, next = null, dots = null }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 「연결 값」을 골랐다. 지금의 흐름(프리셋 고르기 → 연결 값 마법사)이 이어받는다. 방법을 묻지 않는 닷츠의 창에는 없다. */
  onCredential?: () => void;
  opener?: DialogFocusTarget | null;
  /** 목록에서 연 주소 연결. 주어지면 그 연결의 지금 걸음(기다림 · 연결됨 · 기한 지남)에서 시작한다. */
  resume?: HostedAgentConnection | null;
  /** 서버의 「쓸 수 있음」 값을 읽는 중(X-1b) · 읽지 못함(X-1d). 없으면 쓸 수 있다고 읽은 뒤다. */
  check?: "reading" | "failed";
  /** X-1d의 「다시 확인」. */
  onRecheck?: () => void;
  /** 「다시 확인」이 도는 중. */
  rechecking?: boolean;
  /** 대화 위에서 연 문(`ExternalAgentDoor`)이 건네는 「끝나면 …로 이어져요」 한 줄(시안 E-1a2). 없으면 그리지 않는다. */
  lead?: string | null;
  /** 같은 문이 건네는 「연결됨」 뒤의 갈래(시안 E-1a3 · E-3a2). 없으면 「연결됨」 장은 승인한 채널을 말한다. */
  next?: OauthDoorNext | null;
  /** 닷츠를 데려온다(#8092). */
  dots?: DotsBring | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <Body
          onClose={() => onOpenChange(false)}
          onCredential={onCredential}
          opener={opener ?? null}
          resume={resume}
          check={check}
          onRecheck={onRecheck}
          rechecking={rechecking}
          lead={lead}
          next={next}
          dots={dots}
        />
      )}
    </Dialog>
  );
}

function Body({ onClose, onCredential, opener, resume, check, onRecheck, rechecking, lead, next: doorNext, dots }: {
  onClose: () => void;
  onCredential: (() => void) | undefined;
  opener: DialogFocusTarget | null;
  resume: HostedAgentConnection | null;
  check: "reading" | "failed" | undefined;
  onRecheck: (() => void) | undefined;
  rechecking: boolean;
  lead: string | null;
  next: OauthDoorNext | null;
  dots: DotsBring | null;
}) {
  const { workspaceId, session } = useSession();
  const client = useQueryClient();
  const offline = useOffline();
  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const formId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  // 같은 틱에 두 번 눌러도 요청은 하나다(busy 단추는 다시 그린 뒤에야 누름을 막는다).
  const inFlight = useRef(false);
  const [picked, setPicked] = useState<Method>("address");
  const [method, setMethod] = useState<Method | undefined>(dots === null ? undefined : "address");
  const [scope, setScope] = useState<AgentInviteClassification>("team");
  const [seed, setSeed] = useState(dots?.seed ?? null);
  const [again, setAgain] = useState(dots?.again ?? false);
  const [draft, setDraft] = useState({ displayName: seed?.displayName ?? "", handle: seed?.handle ?? "" });
  const [touched, setTouched] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  // 「붙여 넣었어요」를 누른 뒤(또는 목록에서 다시 연 때)는 주소 장을 건너 기다림으로 간다.
  // 닷츠는 그 단추가 없다: 목록에서 다시 열어도 주소 장이다(주소를 다시 복사할 수 있게).
  const [pasted, setPasted] = useState(resume !== null && dots === null);
  const [connection, setConnection] = useState(resume);

  const photo = useAgentPhoto(workspaceId, dots !== null);
  const roster = useDirectory(workspaceId, dots !== null).directory.members;
  const sentProduct = useSendableProduct(dots !== null ? ("dots" as const) : undefined);
  const scopeChoice = useInviteScopeChoice(dots !== null && connection === null);
  const activeScope: AgentInviteClassification =
    scopeChoice.visible && scopeChoice.personalEnabled && scope === "personal" ? "personal" : "team";

  const create = useMutation({
    mutationFn: async () => {
      let identity = { displayName: draft.displayName.trim(), handle: normalizeAgentHandle(draft.handle) };
      // 저절로 채운 이름이면 겹칠 때 다음 번호로 다시 묻는다. 명부에 안 보이는 멤버의 핸들은 서버의 답(409)으로만 안다.
      // 사람이 고친 이름은 그대로 보낸다.
      let auto = seed !== null && identity.displayName === seed.displayName && identity.handle === seed.handle ? seed : null;
      for (let retries = SEED_RETRIES; ; retries -= 1) {
        try {
          const payload = {
            ...identity,
            ...(activeScope === "personal" ? { classification: "personal" as const } : {}),
            ...(sentProduct ? { product: sentProduct } : {}),
          };
          return { ...(await createHostedOauthConnection(workspaceId, payload)), identity };
        } catch (error) {
          if (error instanceof ApiError && error.code === "personal_external_connections_disabled") {
            void client.invalidateQueries({ queryKey: personalExternalRegistrationQueryKey(workspaceId, session.member.id) });
          }
          if (!(error instanceof ApiError && error.status === 409) || dots === null || auto === null || retries <= 0) throw error;
          auto = dots.next(auto);
          identity = { displayName: auto.displayName, handle: auto.handle };
        }
      }
    },
    onSuccess: ({ connection: made, identity }) => {
      setConnection(made);
      setDraft(identity);
      void client.invalidateQueries({ queryKey: hostedListQueryKey(workspaceId) });
      if (dots !== null) {
        photo.send(made.agentMemberId);
        openChatgpt();
      }
      // 닷츠의 줄은 명부에서 내 것을 찾는다: 새 멤버가 명부에 서야 줄이 「데려오기」에서 넘어간다.
      if (dots !== null) void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  // 창이 읽은 상태를 목록 줄에도 옮겨 적는다(목록과 창이 어긋나지 않게).
  const onRead = (next: HostedAgentConnection) => {
    // 들어온 순간 채널이 정해진다. 사이드바와 @ 목록이 그 에이전트를 알게 명부를 다시 읽는다.
    if (dots !== null && next.status === "active" && connection?.status !== "active") {
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    }
    setConnection(next);
    writeHostedListRow(client, workspaceId, next);
  };
  const watch = useOauthWatch(workspaceId, connection, pasted ? undefined : copied ? "copied" : "copy", onRead, resume !== null, dots !== null);
  const view = watch.view ?? hostedOauthWizard({ oauthAvailable: check === undefined, check, method, creating: create.isPending });
  // X-1d에는 「연결 값」 줄 하나뿐이다: 먼저 골라 둔 「주소 연결」이 없으면 있는 줄을 고른 것으로 본다.
  const chosen: Method = view.step === "method" && !view.methods.some((id) => id === picked)
    ? view.methods[0] === "address" ? "address" : "credential"
    : picked;
  const page = view.step in PAGE ? PAGE[view.step as keyof typeof PAGE] : null;
  const later = view.step === "waiting" || view.step === "finishing" || view.step === "connected" || view.step === "expired" ||
    // 들어와 있던 닷츠의 연결을 상대가 풀었다. 「들어왔어요」를 남겨 두지 않고 그 사실을 말한다.
    (dots !== null && view.step === "unavailable" && connection?.status === "cleanup_pending");
  const n = page?.n ?? (view.step === "connected" ? 5 : 4);

  // 장이 넘어가면 초점은 새 장의 제목으로 간다. 그릴 장이 없는 연결(다른 방식 · 해제됨)이면 창을 닫는다.
  // 방법 장 안에서 읽는 중 · 확인 실패가 풀려 고를 것이 바뀌어도 제목으로 간다(띠의 단추가 사라질 때 초점이 body로 떨어지지 않게).
  const methodCheck = view.step === "method" ? view.check : null;
  // 기다림 장이 「불러오지 못했어요」로 바뀌거나 돌아와도 제목으로 간다(「지금 확인」 · 「다시 시도」가 사라질 때 초점이 창 밖으로 빠지지 않게).
  // 남은 시간 · 스스로 도는 확인의 갱신은 이 값을 바꾸지 않으니 초점을 옮기지 않는다.
  const waitFailed = view.step === "waiting" ? watch.failed : null;
  useEffect(() => {
    titleRef.current?.focus();
  }, [view.step, methodCheck, waitFailed]);
  useEffect(() => {
    if (page === null && !later) onClose();
  }, [page, later, onClose]);
  if (page === null && !later) return null;

  const nameIssue = agentDisplayNameIssue(draft.displayName);
  const handleIssue = agentHandleIssue(draft.handle);
  const endpoint = agentPortEndpoint(absoluteApiBase());
  const error = create.error;
  // 만들기 400은 서버의 안정 코드로 가른다(#6958). 「주소 연결을 받지 않아요」는 그 코드일 때만이고,
  // 이름 · 핸들 거절은 띠가 아니라 그 칸 옆 오류다. 코드 없는 400은 일반 거절 문장이다.
  const refusal = error instanceof ApiError && error.status === 400 ? error.code : undefined;
  const refused = refusal === "hosted_oauth_disabled";
  const personalDisabled = error instanceof ApiError && error.code === "personal_external_connections_disabled";
  const personalUnsupported = activeScope === "personal" && refusal === "invalid_request";
  const nameRefused = refusal === "display_name_invalid";
  const handleRefused = refusal === "handle_invalid";
  const retryable = error !== null && !(error instanceof ApiError && error.status < 500);
  const deadline = "deadline" in view ? view.deadline : null;

  function restart() {
    create.reset();
    setMethod("address");
    setScope("team");
    setConnection(null);
    setPasted(false);
    setCopied(false);
    // 지난 연결의 이름은 그 연결에 묶여 있다. 명부에서 비어 있는 다음 이름으로 채워 단추 하나면 이어 간다(명부가 늦었으면 서버의 409가 번호를 올린다).
    const fresh = dots?.seed ?? null;
    setSeed(fresh);
    setAgain(true);
    setDraft({ displayName: fresh?.displayName ?? "", handle: fresh?.handle ?? "" });
    setTouched(false);
  }

  function next() {
    if (view.step !== "method" || !view.canContinue) return;
    const target = hostedOauthWizard({ oauthAvailable: check === undefined, check, method: chosen });
    if (target.step === "credential") onCredential?.();
    else setMethod(chosen);
  }

  function submit() {
    setTouched(true);
    if (inFlight.current || offline || nameIssue || handleIssue) return;
    inFlight.current = true;
    create.mutate();
  }

  async function copy() {
    if (endpoint === null) return;
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      // 클립보드가 막혀도 주소 글자는 그대로 보여 고를 수 있다. 그 사실을 한 줄로 말한다.
      setCopyFailed(true);
    }
  }

  /** 닷츠: 누른 그 자리에서 주소를 복사한다(만든 뒤에는 브라우저가 클립보드를 막을 수 있다). 여는 것은 만들어진 뒤다. */
  function startDots() {
    setTouched(true);
    if (inFlight.current || offline || nameIssue || endpoint === null) return;
    void copy();
    submit();
  }

  // 닷츠의 장에는 핸들 칸이 없다: 이름이 정하는 것이라 거절도 이름 칸에서 말한다.
  const dotsNameError = touched && nameIssue
    ? agentDisplayNameIssueMessage(nameIssue)
    : nameRefused || handleRefused ? formatMessage("hostedAgents.invite.nameInvalid") : null;

  const failure = nameRefused || handleRefused
    ? null
    : personalDisabled
      ? formatMessage("hostedAgents.invite.scopePersonalDisabled")
      : personalUnsupported
        ? formatMessage("hostedAgents.invite.scopePersonalUnsupported")
        : refused
          ? formatMessage(dots === null ? "hostedAgents.oauthName.createFailed" : "hostedAgents.dots.serverClosed")
          : error !== null ? hostedFailureMessage(formatMessage, "create", error) : null;

  return (
    <DialogContent
      opener={opener}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        titleRef.current?.focus();
      }}
      data-testid="oauth-connect"
      data-step={view.step}
    >
      {inRouter && <RouterNavigateCapture navRef={navRef} />}
      {dots === null && <div className="flex min-w-0 flex-wrap items-center gap-2 px-6 pt-4">
        <div className="onboarding-dots" aria-hidden="true">
          {STEP_KEYS.map((key, index) => (
            <span key={key} className="onboarding-dot" data-state={index + 1 === n ? "current" : index + 1 < n ? "done" : "todo"} />
          ))}
        </div>
        <span className="text-meta text-ink-muted" data-numeric="" data-testid="oauth-connect-counter">
          {formatMessage("hostedAgents.oauthSteps.counter", {
            current: n,
            total: STEP_KEYS.length,
            step: formatMessage(STEP_KEYS[n - 1] ?? STEP_KEYS[0]),
          })}
        </span>
      </div>}

      {page === null && connection !== null ? (
        <OauthWaitPage watch={watch} connection={connection} names={draft} titleRef={titleRef} onClose={onClose} onRestart={restart} next={doorNext} dots={dots !== null} photo={photo} />
      ) : page !== null && dots !== null ? (
        <DotsInvitePage
          made={view.step === "address"}
          again={again}
          title={view.step === "address"
            ? formatMessage("hostedAgents.dots.pasteTitle")
            : formatMessage("hostedAgents.invite.title", { name: formatMessage("hostedAgents.quickAdd.guideDotsName") })}
          titleRef={titleRef}
          draft={draft}
          onName={(name) => {
            setDraft(seed === null ? { ...draft, displayName: name } : renamedAgentInviteDraft(seed, name, roster));
            if (error !== null) create.reset();
          }}
          nameError={dotsNameError}
          photo={photo}
          scopeRow={scopeChoice.visible && (
            <div className="divide-y divide-line overflow-hidden rounded-lg bg-sheet">
              <InviteScopeRow
                scope={activeScope}
                onChange={(next) => {
                  setScope(next);
                  if (personalDisabled || personalUnsupported) create.reset();
                }}
                choice={scopeChoice}
                busy={create.isPending}
                onOpenSettings={
                  inRouter
                    ? () => {
                        onClose();
                        navRef.current?.(WORKSPACE_REGISTRATION_SETTINGS_PATH);
                      }
                    : null
                }
              />
            </div>
          )}
          endpoint={endpoint}
          copied={copied}
          copyFailed={copyFailed}
          onCopy={() => void copy()}
          minutesLeft={deadline ? Math.max(1, Math.ceil((deadline.expiresAtMs - Date.now()) / 60_000)) : null}
          failure={failure}
          onRetry={retryable ? startDots : undefined}
          offline={offline}
          busy={create.isPending}
          opens={chatgptHref() !== null}
          onStart={startDots}
          onOpenApp={openChatgpt}
          onClose={onClose}
        />
      ) : page !== null && (<>
      <DialogHeader showClose onClose={onClose} className="pt-3">
        <DialogTitle ref={titleRef} tabIndex={-1} className="text-display font-bold focus-visible:focus-ring">
          {formatMessage(page.title)}
        </DialogTitle>
        <DialogDescription>
          {formatMessage(page.lead)}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {offline && (
          <InlineBanner variant="band" tone="neutral" message={<BlockedReason frame="keepViewIssueLater" />} testId="oauth-connect-offline" />
        )}

        {view.step === "method" && view.check === "reading" && (
          <div role="status" data-testid="oauth-method-reading">
            <span className="sr-only">{formatMessage("common.state.loading")}</span>
            <Skeleton ready={false} rows={2} className="p-0" />
          </div>
        )}
        {view.step === "method" && (
          <>
            {view.methods.length > 0 && <ChoiceList
              name="oauth-method"
              legend={formatMessage("hostedAgents.oauthSteps.method")}
              multiple={false}
              items={view.methods.filter((id): id is Method => id in METHOD).map((id) => ({
                id,
                label: formatMessage(METHOD[id].title),
                detail: formatMessage(METHOD[id].detail),
                icon: METHOD[id].icon,
                ...(id === "address" ? { tag: formatMessage("hostedAgents.oauthMethod.recommended") } : {}),
              }))}
              selected={[chosen]}
              onChange={(next) => setPicked(next[0] === "credential" ? "credential" : "address")}
              look="card"
              testId="oauth-method"
            />}
            {view.check === "failed" && (
              <InlineBanner
                variant="band"
                tone="neutral"
                message={formatMessage("hostedAgents.oauthMethod.checkFailed")}
                actionLabel={onRecheck ? formatMessage("common.action.checkAgain") : undefined}
                onAction={onRecheck}
                actionBusy={rechecking}
                testId="oauth-method-check-failed"
              />
            )}
            <DialogNote kind="scope" icon={<Info aria-hidden="true" className="size-4" />}>
              {formatMessage("hostedAgents.oauthMethod.lockedNote")}
            </DialogNote>
          </>
        )}

        {view.step === "name" && (
          <form id={formId} noValidate className="flex min-w-0 flex-col gap-4" onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}>
            {failure !== null && (
              <InlineBanner
                variant="band"
                message={failure}
                actionLabel={retryable ? formatMessage("common.action.retry") : undefined}
                onAction={retryable ? submit : undefined}
                testId="oauth-create-failed"
              />
            )}
            <Field
              label={formatMessage("hostedAgents.oauthName.nameLabel")}
              htmlFor="oauth-display-name"
              error={touched && nameIssue
                ? agentDisplayNameIssueMessage(nameIssue)
                : nameRefused ? formatMessage("myTools.personalKeyAgent.nameRequired") : null}
            >
              <Input
                id="oauth-display-name"
                value={draft.displayName}
                disabled={offline}
                onChange={(event) => {
                  setDraft({ ...draft, displayName: event.target.value });
                  if (nameRefused) create.reset();
                }}
                data-testid="oauth-display-name"
              />
            </Field>
            <Field
              label={formatMessage("hostedAgents.oauthName.handleLabel")}
              htmlFor="oauth-handle"
              hint={formatMessage("hostedAgents.oauthName.handleHint")}
              error={touched && handleIssue
                ? agentHandleIssueMessage(handleIssue)
                : handleRefused ? formatMessage("myTools.personalKeyAgent.handleInvalid") : null}
            >
              <Input
                id="oauth-handle"
                value={draft.handle}
                disabled={offline}
                onChange={(event) => {
                  setDraft({ ...draft, handle: event.target.value });
                  if (handleRefused) create.reset();
                }}
                data-testid="oauth-handle"
              />
            </Field>
            <DialogNote kind="scope" icon={<Info aria-hidden="true" className="size-4" />}>
              {formatMessage("hostedAgents.oauthName.newAgentNote")}
            </DialogNote>
          </form>
        )}

        {view.step === "address" && endpoint === null && (
          <InlineBanner
            variant="band"
            tone="neutral"
            message={formatMessage("hostedAgents.oauthAddress.serverUnknown")}
            testId="oauth-address-unknown"
          />
        )}
        {view.step === "address" && endpoint !== null && (
          <>
            <DialogGroup divided={false} wellClassName="flex min-w-0 flex-wrap items-center gap-3 p-3">
              <span className="min-w-0 flex-1 break-all font-mono text-body" data-testid="oauth-address">{endpoint}</span>
              <Button
                type="button"
                size="lg"
                variant={copied ? "secondary" : "default"}
                className={cn("ml-auto", copied && "")}
                onClick={() => void copy()}
                data-testid="oauth-copy"
              >
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {formatMessage(copied ? "hostedAgents.oauthAddress.copied" : "hostedAgents.oauthAddress.copy")}
              </Button>
            </DialogGroup>
            <div className="flex min-w-0 flex-col gap-2">
              <p className="text-meta font-semibold text-ink-muted">{formatMessage("hostedAgents.oauthAddress.todoTitle")}</p>
              <ol className="flex min-w-0 list-decimal flex-col gap-2 pl-6 text-body">
                <li>{formatMessage("hostedAgents.oauthAddress.todoOpen")}</li>
                <li>{formatMessage("hostedAgents.oauthAddress.todoPaste")}</li>
                <li>{formatMessage("hostedAgents.oauthAddress.todoApprove")}</li>
              </ol>
            </div>
            {copyFailed && (
              <div role="status">
                <DialogNote kind="unknown" icon={<CircleAlert aria-hidden="true" className="size-4" />} data-testid="oauth-copy-failed">
                  {formatMessage("hostedAgents.oauthAddress.copyFailed")}
                </DialogNote>
              </div>
            )}
            {deadline && connection && (
              <DialogNote kind="wait" icon={<Clock aria-hidden="true" className="size-4" />} data-testid="oauth-due">
                {formatMessage("hostedAgents.oauthAddress.due", {
                  endsAt: locale.formatTime(deadline.expiresAtMs),
                  minutes: Math.round((deadline.expiresAtMs - connection.createdAtMs) / 60_000),
                })}
              </DialogNote>
            )}
          </>
        )}
      </DialogBody>

      <DialogFooter
        leading={
          view.step === "method" && lead ? (
            <span className="min-w-0 grow basis-action break-keep break-words text-meta text-ink-muted" data-testid="oauth-connect-lead">
              {lead}
            </span>
          ) : undefined
        }
      >
        {view.step === "method" && (
          <Button
            type="button"
            onClick={next}
            aria-disabled={!view.canContinue || undefined}
            className={cn(!view.canContinue && "opacity-50")}
            data-testid="oauth-continue"
          >
            {formatMessage("hostedAgents.oauthMethod.continue")}
          </Button>
        )}
        {view.step === "name" && (
          <>
            <Button
              type="button"
              variant="ghost"
              aria-disabled={!view.canGoBack || undefined}
              className={cn(!view.canGoBack && "opacity-50")}
              onClick={() => {
                if (!view.canGoBack) return;
                create.reset();
                setMethod(undefined);
              }}
              data-testid="oauth-back"
            >
              {formatMessage("hostedAgents.oauthName.back")}
            </Button>
            <Button
              type="submit"
              form={formId}
              busy={create.isPending}
              aria-disabled={offline || undefined}
              className={cn(offline && "opacity-50")}
              data-testid="oauth-submit"
            >
              {formatMessage(create.isPending ? "hostedAgents.oauthName.submitting" : "hostedAgents.oauthName.submit")}
            </Button>
          </>
        )}
        {view.step === "address" && (
          <Button
            type="button"
            variant={endpoint !== null && view.primary === "pasted" ? "default" : "secondary"}
            onClick={() => (endpoint === null ? onClose() : setPasted(true))}
            data-testid="oauth-pasted"
          >
            {formatMessage(endpoint === null ? "common.action.close" : "hostedAgents.oauthAddress.pasted")}
          </Button>
        )}
      </DialogFooter>
      </>)}
    </DialogContent>
  );
}
