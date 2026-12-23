import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Check, ChevronRight, Loader2 } from "lucide-react";
import { agentMembers } from "@momo/core/features/agents/hubModel";
import {
  COHOSTED_COPY as COPY,
  COHOSTED_PROMPT_LATER_NOTE_KEY,
  cohostedHistoryNoteKey,
  cohostedToolsetNameKeys,
  connectCohosted,
  connectErrorMessage,
  probeCohosted,
  probeLine,
  type CohostedProbe,
  type CohostedStatus,
} from "@momo/core/features/settings/cohostedAgent";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { openDirectMessage, type Channel } from "@momo/core/lib/api";
import { openDmErrorMessage, upsertChannel } from "@momo/core/features/directory/model";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import { useSession } from "@/app/session";
import { AgentNameLinks } from "@/features/aiHub/AgentNameLinks";
import { activeAgentsList } from "@/features/aiHub/aiHubOverviewModel";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { InlineBanner } from "@/features/common/States";
import { IS_TAURI } from "@/lib/env";
import { openExternalUrl } from "@/lib/tauri";
import { rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import { AiLineRow, AiSection, AiSectionHead } from "./aiAccountsParts";
import { CohostedModelSection, loggedInFrom, useCohostedModels } from "./CohostedModelSection";
import { CohostedFirstSteps, CohostedMakeDialog, cohostedStepsLeft, useCanMakeExpressions } from "./CohostedFirstSteps";
import { ModelLoginPanel } from "./ModelLoginPanel";
import { cohostedStatusQuery, HermesReadFailed, useSlow, useUnread } from "./cohostedReads";
import { cohostedPromptKey, markCohostedPromptShown, wasCohostedPromptShown } from "./cohostedPrompt";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";

import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
// Reading this as: AI hub (Overview and Models and keys) card (instance operator only) for internal team users on
// web+Tauri, density 6/10, motion 1/10.

/** 배포 체크리스트(D6). 앱 안에 문서가 없어 저장소 문서로 간다(WelcomeStep 의 셀프호스트 링크와 같은 방식). */
const COHOSTED_CHECKLIST_URL =
  "https://github.com/yeomyeonggeori/oort/blob/main/docs/SELF_HOST_AGENT.ko.md";

const HEADING_ID = "ai-cohosted-title";

/** 연결 알림이 머무는 시간. */
const CONNECTED_NOTICE_MS = 6000;

/**
 * 「같은 서버의 Hermes」 (#3883 서버 / ADR-0203 D3·Q2). 인스턴스 운영자에게만, 서버가 선언을 알 때만 보인다.
 *
 * 보임의 판정은 서버 답이다(`fetchCohostedStatus`): 운영자가 아니면(403) 이 서버에 길이 없으면(404) 선언이 없으면
 * 이 카드는 아무것도 그리지 않는다. 한 번 그린 카드는 다음 읽기가 늦거나 실패해도 그대로 둔다(#8182). 읽는 동안에도 그리지 않는다(대부분의 보는 사람은 운영자가 아니다).
 *
 * 세 단계다. 잠금 선언 전에는 체크리스트 링크뿐이다: 「연결할 수 있다」는 암시를 하지 않는다. 선언 뒤에야 서버에
 * 한 번 찾아 보고(고정 요청 둘, 주의 신호로 하나 더), 닿으면 「같은 서버의 Hermes를 찾았어요, 연결할까요?」와 한 번
 * 클릭이다. 연결되면 한 줄로 바뀐다. 도구 잠금은 운영자 본인의 선언이고 oort가 확인한 값이 아니라는 문장이 늘 붙는다.
 */
export function CohostedAgentCard({
  offline,
  workspaceId,
  variant = "default",
  surface = "plain",
}: {
  offline: boolean;
  workspaceId: string;
  /** `default`: 「모델과 키」 구획의 기존 카드. `overview`: AI 개요 머리 카드(시안 10 H2, #6625). */
  variant?: "default" | "overview";
  /**
   * `default` 판의 면. `plain`(기본): 설정 › AI의 절 그대로. `card`: 「모델과 키」 탭의 셋째 구획 카드(시안 10 H4, #6741) —
   * 속은 그대로 두고 공용 카드 면만 두른다. 그리지 않는 때(읽는 중 · 운영자 아님 · 선언 없음)에는 빈 카드도 없다.
   */
  surface?: "plain" | "card";
}) {
  const formatMessage = useFormatMessage();
  const status = useQuery(cohostedStatusQuery(workspaceId));
  const unread = useUnread(status);
  // 답이 없었으면(늦음 · 끊김) 이 사람이 운영자인지도 모른다. 다른 길로 운영자임을 알 때만 까닭과 「다시 시도」를 세운다(#8182).
  const silent = unread instanceof HermesReadFailed && unread.kind === "unreachable";
  const operator = useGuardedCachedQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
    enabled: silent,
  });
  if (silent && !operator.isSuccess) return null;
  if (unread === null && status.isPending) return null;
  if (unread !== null) {
    if (variant === "overview") {
      return (
        <Card
          role="group"
          aria-labelledby={HEADING_ID}
          data-testid="ai-cohosted"
          className="flex min-w-0 flex-col gap-admin-card-gap p-card"
        >
          <CardHead
            icon={<Bot aria-hidden="true" />}
            title={COPY.title}
            titleId={HEADING_ID}
            trailing={<PermissionIndicator scope="operator" />}
          />
          <LoadFailureNote
            titleKey={CONNECTION_KEYS.loadHermesStatusTitle}
            cause={null}
            onRetry={() => void status.refetch()}
            separator={false}
            className="px-0 py-0"
            testId="ai-cohosted-error"
          />
        </Card>
      );
    }
    return withSurface(
      surface,
      <AiSection labelledBy={HEADING_ID} testId="ai-cohosted">
        <AiSectionHead
          id={HEADING_ID}
          title={COPY.title}
          scope={formatMessage("settings.workHost.thisServer")}
          locked
        />
        <LoadFailureNote
          titleKey={CONNECTION_KEYS.loadHermesStatusTitle}
          cause={null}
          onRetry={() => void status.refetch()}
          testId="ai-cohosted-error"
        />
      </AiSection>
    );
  }
  if (status.data?.kind !== "ready") return null;
  if (variant === "overview") {
    return <OverviewHeroBody status={status.data.status} offline={offline} workspaceId={workspaceId} />;
  }
  return withSurface(surface, <CardBody status={status.data.status} offline={offline} workspaceId={workspaceId} />);
}

/** `surface="card"`일 때만 공용 카드 면을 두른다(속은 그대로). */
function withSurface(surface: "plain" | "card", body: React.ReactElement): React.ReactElement {
  if (surface === "plain") return body;
  return (
    <Card className="min-w-0 p-card" data-cohosted-surface="card">
      {body}
    </Card>
  );
}

function openChecklist(event: React.MouseEvent<HTMLAnchorElement>) {
  // Tauri 창에서 target=_blank 는 아무것도 열지 않는다(lib/tauri.ts).
  if (!IS_TAURI) return;
  event.preventDefault();
  void openExternalUrl(COHOSTED_CHECKLIST_URL);
}

function ChecklistLink() {
  return (
    <a
      href={COHOSTED_CHECKLIST_URL}
      target="_blank"
      rel="noreferrer"
      className="press rounded-sm text-ink underline underline-offset-4 focus-visible:focus-ring"
      onClick={openChecklist}
      data-testid="ai-cohosted-checklist"
    >
      {COPY.checklistLink}
    </a>
  );
}

function CardBody({
  status,
  offline,
  workspaceId,
}: {
  status: CohostedStatus;
  offline: boolean;
  workspaceId: string;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const connected = status.connectedAgentId;
  const searching = status.toolsLockAttested && connected === null;

  // 서버에 한 번 찾아 보는 것은 선언한 운영자가 이 화면을 연 때뿐이다. 창 초점 복귀로 다시 부르지 않는다.
  const probe = useQuery({
    queryKey: ["cohosted-agent-probe", workspaceId],
    queryFn: () => probeCohosted(workspaceId, true),
    enabled: searching && !offline,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  // 연결에 성공한 순간 한 번 뜨는 알림. 토스트 더미가 아니라 카드 안 제자리 한 줄이고, 잠시 뒤 스스로 걷힌다.
  const [noticeOn, setNoticeOn] = useState(false);
  useEffect(() => {
    if (!noticeOn) return;
    const timer = window.setTimeout(() => setNoticeOn(false), CONNECTED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [noticeOn]);

  // 운영자와 Hermes의 DM(#4141). 연결 멤버는 만들어졌는데 DM 채널이 없으면 사이드바에 안 보인다. POST /dms는
  // 멱등이라(`useOpenDm`과 같은 계약) 연결 직후엔 만들어 두고(이동 없이), 「대화 열기」는 같은 호출로 그 채널로 간다.
  const navigate = useNavigate();
  const [dmError, setDmError] = useState<string | null>(null);
  const openAgentDm = useCallback(
    async (agentId: string, andGo: boolean) => {
      setDmError(null);
      try {
        const opened = await openDirectMessage(workspaceId, agentId);
        client.setQueryData<Channel[]>(["channels", workspaceId], (current) =>
          current ? upsertChannel(current, opened.channel) : [opened.channel]
        );
        void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
        if (andGo) navigate(`/c/${opened.channel.id}`);
      } catch (failure) {
        setDmError(openDmErrorMessage(formatMessage, failure, "Hermes"));
      }
    },
    [workspaceId, client, navigate, formatMessage]
  );

  const connect = useMutation({
    mutationFn: () => connectCohosted(workspaceId),
    onSuccess: (result) => {
      // 카드 단추와 처음 한 번 창이 같은 mutation이라 알림도 DM도 한 곳에서 켠다(#4141).
      setNoticeOn(true);
      void openAgentDm(result.agentId, false);
      void client.invalidateQueries({ queryKey: ["cohosted-agent", workspaceId] });
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    },
  });

  // 처음 한 번만 묻는 창(#4113). 서버가 켜진 위험 도구를 알렸으면(dangerous_listed) 창으로 한 번에 연결시키지 않고,
  // 경고가 단추 옆에 있는 카드에서 고르게 한다. 운영자에게(카드가 이미 운영자만 그린다) 찾았고 연결할 수 있고 아직 연결 전일 때만,
  // 이 운영자·서버·Hermes 주소로 처음일 때만 뜬다. 뜨는 순간 기억해서, 나중에·닫기·새로고침 모두 다시 묻지 않는다.
  const { session } = useSession();
  const promptKey = cohostedPromptKey({ memberId: session.member.id, workspaceId, endpointLabel: status.endpointLabel });
  const promptable = !offline && connected === null && probe.data?.state === "ok" && probe.data.connectable && probe.data.toolsets !== "dangerous_listed";
  const [promptOpen, setPromptOpen] = useState(false);
  useEffect(() => {
    if (!promptable || wasCohostedPromptShown(promptKey)) return;
    markCohostedPromptShown(promptKey);
    setPromptOpen(true);
  }, [promptable, promptKey]);

  // 연결이 끝나면 초점이 사라진 단추에서 <body> 로 떨어지지 않게 옮긴다. 다음 일은 모델을 고르는 것이라
  // 「모델」 구획으로 초점과 스크롤을 옮기고(#4145), 그 구획이 보이지 않는 서버(운영자 아님 등)에서는 연결됨 줄로 옮긴다.
  const doneRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<HTMLDivElement>(null);
  const focusedModel = useRef(false);
  const wasConnected = useRef(connected !== null);
  useEffect(() => {
    if (connected !== null && !wasConnected.current) {
      const target = modelRef.current && modelRef.current.childElementCount > 0 ? modelRef.current : doneRef.current;
      target?.focus();
      target?.scrollIntoView?.({ block: "nearest" });
      focusedModel.current = target === modelRef.current;
    }
    wasConnected.current = connected !== null;
  }, [connected]);

  // 로그인된 제공자는 모델 목록 답에서 읽는다(Hermes가 `authenticated` 로 표시한 제공자만 온다). 로그인 구획이 접는 근거다.
  const models = useCohostedModels(workspaceId, connected !== null);
  const loggedIn = loggedInFrom(models.data);
  // 모델 구획으로 초점을 보냈는데 읽어 보니 이 서버에서 보이지 않는 구획이면(403) 초점이 갈 곳을 잃는다: 연결됨 줄로 되돌린다.
  const modelKind = models.data?.kind;
  useEffect(() => {
    if (modelKind === "hidden" && focusedModel.current) {
      focusedModel.current = false;
      if (document.activeElement === document.body || document.activeElement === null) doneRef.current?.focus();
    }
  }, [modelKind]);

  return (
    <AiSection labelledBy={HEADING_ID} testId="ai-cohosted">
      <AiSectionHead
        id={HEADING_ID}
        title={COPY.title}
        scope={formatMessage("settings.workHost.thisServer")}
        locked
      />
      {noticeOn && connected !== null && (
        <div
          role="status"
          className="mb-2 flex items-center gap-2 rounded-md bg-ok-soft px-3 py-2 text-body font-semibold text-ok"
          data-testid="ai-cohosted-connected-notice"
        >
          <Check aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">{COPY.connectedNotice}</span>
          {connect.data && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="tap-target"
              onClick={() => void openAgentDm(connect.data.agentId, true)}
              data-testid="ai-cohosted-notice-open-dm"
            >
              {COPY.openDm}
            </Button>
          )}
        </div>
      )}
      {connected !== null ? (
        <>
        <div ref={doneRef} tabIndex={-1} className="focus-visible:focus-ring" data-testid="ai-cohosted-connected">
          <AiLineRow
            last
            action={
              <span className="flex items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="tap-target"
                  onClick={() => void openAgentDm(connected, true)}
                  data-testid="ai-cohosted-open-dm"
                >
                  {COPY.openDm}
                </Button>
                {/* 밑줄 글이 아니라 조용한 단추(시안 10 H4 · H9 「밑줄 링크 0」, #6741). 가는 곳 · 글은 그대로다. */}
                <Button asChild variant="ghost" size="sm" className="tap-target">
                  <Link to={`/agents?agent=${encodeURIComponent(connected)}`} data-testid="ai-cohosted-open-agent">
                    {COPY.openAgent}
                  </Link>
                </Button>
              </span>
            }
          >
            <span className="font-semibold">{COPY.connected}</span>
            <span className="text-meta text-ink-muted">{formatMessage(cohostedHistoryNoteKey(status.environment.platform))}</span>
          </AiLineRow>
        </div>
        {/* #4145: 지금 답하는 모델과 바꾸기. 연결 직후에는 「어떤 모델로 쓸까요?」 로 묻는다. */}
        <CohostedModelSection ref={modelRef} workspaceId={workspaceId} offline={offline} invite={connect.isSuccess} />
        {/* #4080: 연결된 Hermes가 쓸 구독 로그인(운영자만, 서버 답이 보임을 정한다). 모두 로그인했으면 접는다. */}
        <ModelLoginPanel
          workspaceId={workspaceId}
          agentId={connected}
          offline={offline}
          platform={status.environment.platform}
          loggedIn={loggedIn}
        />
        </>
      ) : !status.toolsLockAttested ? (
        <AiLineRow last testId="ai-cohosted-checklist-row">
          <span>{COPY.checklistLead}</span>
          <span className="text-meta text-ink-muted">
            {COPY.checklistAfterHead}
            <code className="rounded-sm bg-muted-soft px-1 font-mono text-ink [overflow-wrap:anywhere]">{COPY.checklistEnv}</code>
            {COPY.checklistAfterTail}
          </span>
          <span>
            <ChecklistLink />
          </span>
        </AiLineRow>
      ) : offline ? (
        <InlineBanner tone="neutral" message={COPY.offline} testId="ai-cohosted-offline" />
      ) : probe.isPending ? (
        <div role="status" aria-live="polite" className="px-2 py-3 text-body text-ink-muted" data-testid="ai-cohosted-finding">
          {COPY.finding}
        </div>
      ) : probe.isError || !probe.data ? (
        <InlineBanner
          message={probeLine("unreachable", status) ?? ""}
          actionLabel={COPY.retry}
          onAction={() => void probe.refetch()}
          testId="ai-cohosted-probe-error"
        />
      ) : (
        <ProbeResult
          probe={probe.data}
          status={status}
          busy={connect.isPending}
          fetching={probe.isFetching}
          onRetry={() => void probe.refetch()}
          onConnect={() => connect.mutate()}
        />
      )}
      {dmError !== null && <InlineBanner message={dmError} testId="ai-cohosted-dm-error" />}
      {connect.isError && (
        <InlineBanner message={connectErrorMessage(connect.error)} testId="ai-cohosted-connect-error" />
      )}
      <CohostedPromptDialog
        open={promptOpen}
        onOpenChange={setPromptOpen}
        onConnect={() => connect.mutate()}
      />
    </AiSection>
  );
}

function CohostedPromptDialog({
  open,
  onOpenChange,
  onConnect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConnect: () => void;
}) {
  const formatMessage = useFormatMessage();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent data-testid="ai-cohosted-prompt">
          <DialogHeader
            title={COPY.promptTitle}
            description={
              <>
                {COPY.foundDetail} {formatMessage(COHOSTED_PROMPT_LATER_NOTE_KEY)}
              </>
            }
          />
          <DialogBody />
          <DialogFooter
            cancelLabel={COPY.promptLater}
            cancelTestId="ai-cohosted-prompt-later"
            onCancel={() => onOpenChange(false)}
            primaryLabel={COPY.promptConnect}
            primaryTestId="ai-cohosted-prompt-connect"
            onPrimary={() => {
              onOpenChange(false);
              onConnect();
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function OverviewHeroBody({
  status,
  offline,
  workspaceId,
}: {
  status: CohostedStatus;
  offline: boolean;
  workspaceId: string;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const directory = useDirectory(workspaceId);
  const connected = status.connectedAgentId;
  const searching = status.toolsLockAttested && connected === null;

  const probe = useQuery({
    queryKey: ["cohosted-agent-probe", workspaceId],
    queryFn: () => probeCohosted(workspaceId, true),
    enabled: searching && !offline,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  const [noticeOn, setNoticeOn] = useState(false);
  useEffect(() => {
    if (!noticeOn) return;
    const timer = window.setTimeout(() => setNoticeOn(false), CONNECTED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [noticeOn]);

  const navigate = useNavigate();
  const [dmError, setDmError] = useState<string | null>(null);
  const openAgentDm = useCallback(
    async (agentId: string, andGo: boolean) => {
      setDmError(null);
      try {
        const opened = await openDirectMessage(workspaceId, agentId);
        client.setQueryData<Channel[]>(["channels", workspaceId], (current) =>
          current ? upsertChannel(current, opened.channel) : [opened.channel]
        );
        void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
        if (andGo) navigate(`/c/${opened.channel.id}`);
      } catch (failure) {
        setDmError(openDmErrorMessage(formatMessage, failure, "Hermes"));
      }
    },
    [workspaceId, client, navigate, formatMessage]
  );

  const connect = useMutation({
    mutationFn: () => connectCohosted(workspaceId),
    onSuccess: (result) => {
      setNoticeOn(true);
      void openAgentDm(result.agentId, false);
      void client.invalidateQueries({ queryKey: ["cohosted-agent", workspaceId] });
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    },
  });

  const { session } = useSession();
  const promptKey = cohostedPromptKey({ memberId: session.member.id, workspaceId, endpointLabel: status.endpointLabel });
  const promptable = !offline && connected === null && probe.data?.state === "ok" && probe.data.connectable && probe.data.toolsets !== "dangerous_listed";
  const [promptOpen, setPromptOpen] = useState(false);
  useEffect(() => {
    if (!promptable || wasCohostedPromptShown(promptKey)) return;
    markCohostedPromptShown(promptKey);
    setPromptOpen(true);
  }, [promptable, promptKey]);

  const doneRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<HTMLDivElement>(null);
  const focusedModel = useRef(false);
  const wasConnected = useRef(connected !== null);
  useEffect(() => {
    if (connected !== null && !wasConnected.current) {
      const target = modelRef.current && modelRef.current.childElementCount > 0 ? modelRef.current : doneRef.current;
      target?.focus();
      target?.scrollIntoView?.({ block: "nearest" });
      focusedModel.current = target === modelRef.current;
    }
    wasConnected.current = connected !== null;
  }, [connected]);

  const models = useCohostedModels(workspaceId, connected !== null);
  const modelKind = models.data?.kind;
  useEffect(() => {
    if (modelKind === "hidden" && focusedModel.current) {
      focusedModel.current = false;
      if (document.activeElement === document.body || document.activeElement === null) doneRef.current?.focus();
    }
  }, [modelKind]);

  const agents = agentMembers(directory.directory?.members ?? []);
  const hermesMember =
    connected !== null
      ? agents.find((member) => member.id.toLowerCase() === connected.toLowerCase()) ?? null
      : null;
  const hermesName = hermesMember?.displayName ?? "Hermes";
  const otherAgents = connected !== null ? activeAgentsList(agents, connected) : [];

  // 첫 걸음(#8153). 남은 걸음이 있으면 서고, 한 번 서면 화면을 떠날 때까지 남는다: 로그인이 끝나는 순간 걷히면 결과도 다음 할 일도
  // 함께 사라진다. 방금 연결한 뒤에도 남은 걸음을 읽어 정한다(이미 로그인된 Hermes를 연결했으면 서지 않는다).
  const readyModels = models.data?.kind === "ready" ? models.data.models : null;
  const stepsLeft = connected !== null && cohostedStepsLeft(readyModels);
  const [stepsOpen, setStepsOpen] = useState(false);
  useEffect(() => {
    if (stepsLeft) setStepsOpen(true);
  }, [stepsLeft]);
  const firstSteps = stepsLeft || stepsOpen;
  // 모델 목록은 Hermes가 답해야 온다. 늦거나 못 읽었으면 목록을 기다리지 않고 로그인 길을 먼저 세운다(#8182). 로그인 상태는
  // 그 안의 로그인 화면이 따로 읽는다.
  const modelsUnread = useUnread(models) !== null;
  const modelsSlow = useSlow(connected !== null && models.isPending);
  const showSteps = firstSteps || (connected !== null && modelKind === undefined && (modelsUnread || modelsSlow));
  const [login, setLogin] = useState<boolean | null>(null);
  const onLogin = useCallback((seen: boolean) => setLogin((was) => was === true || seen), []);
  // 로그인을 시작했으면 목록이 와도 걸음을 걷지 않는다: 코드가 떠 있는 화면이 사라진다.
  const onLoginStarted = useCallback(() => setStepsOpen(true), []);
  const loginSeen = login === true;
  const listedLogin = readyModels === null ? null : readyModels.providers.length > 0;
  const loginChip: { tone: StatusChipTone; key: PlainMessageKey } =
    loginSeen || listedLogin === true || modelKind === "hidden"
      ? { tone: "ok", key: "common.state.connected" }
      : login === false || listedLogin === false
        ? { tone: "warn", key: "aiHub.hermes.loginNeeded" }
        : modelsUnread
          ? { tone: "warn", key: "aiHub.hermes.loginUnread" }
          : { tone: "neutral", key: "common.state.checking" };
  const canMake = useCanMakeExpressions(readyModels);
  const [makeOpen, setMakeOpen] = useState(false);

  return (
    <Card
      role="group"
      aria-labelledby={HEADING_ID}
      data-testid="ai-cohosted"
      className="flex min-w-0 flex-col gap-admin-card-gap p-card"
    >
      {noticeOn && connected !== null && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg bg-ok-soft px-3 py-admin-band-y text-label font-semibold text-ok"
          data-testid="ai-cohosted-connected-notice"
        >
          <Check aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">{COPY.connectedNotice}</span>
          {connect.data && !firstSteps && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0 bg-surface shadow-sm"
              onClick={() => void openAgentDm(connect.data.agentId, true)}
              data-testid="ai-cohosted-notice-open-dm"
            >
              {formatMessage("aiHub.hero.openDm")}
            </Button>
          )}
        </div>
      )}
      {connected !== null ? (
        <>
          <div
            ref={doneRef}
            tabIndex={-1}
            className="flex min-w-0 flex-wrap items-center gap-3 focus-visible:focus-ring"
            data-testid="ai-cohosted-connected"
          >
            <div className="flex min-w-0 grow basis-pane-sm items-center gap-3">
              {hermesMember ? (
                <MemberAvatar member={hermesMember} size="xl" />
              ) : (
                <span
                  aria-hidden="true"
                  data-testid="ai-cohosted-hero-avatar"
                  className="flex size-admin-hero-avatar shrink-0 items-center justify-center rounded-lg bg-agent-soft text-title font-semibold text-agent"
                >
                  {hermesName.slice(0, 1)}
                </span>
              )}
              <div
                className="flex min-w-0 flex-1 flex-col gap-px"
                data-testid="ai-cohosted-hero-identity"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h2 id={HEADING_ID} className="truncate text-title font-semibold text-ink">
                    {hermesName}
                  </h2>
                  <StatusChip tone={loginChip.tone} testId="ai-cohosted-status-chip">
                    {formatMessage(loginChip.key)}
                  </StatusChip>
                </div>
                <p
                  className="break-keep text-meta text-ink-muted"
                  data-testid="ai-cohosted-hero-subtitle"
                >
                  {formatMessage("aiHub.hero.cohostedSubtitle")}
                </p>
              </div>
            </div>
            <div
              className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2"
              data-testid="ai-cohosted-hero-actions"
            >
              {/* 첫 걸음이 서 있으면 두 단추는 그 걸음에 있다. */}
              {!firstSteps && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void openAgentDm(connected, true)}
                    data-testid="ai-cohosted-open-dm"
                  >
                    {formatMessage("aiHub.hero.openDm")}
                  </Button>
                  {canMake && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setMakeOpen(true)}
                      data-testid="ai-cohosted-make"
                    >
                      {formatMessage("aiHub.hermes.stepMake")}
                    </Button>
                  )}
                </>
              )}
              <Button
                asChild
                size="sm"
                variant="ghost"
                data-testid="ai-cohosted-open-agent"
              >
                <Link to={`/agents?agent=${encodeURIComponent(connected)}`}>
                  {formatMessage("aiHub.hero.viewAgent")}
                </Link>
              </Button>
            </div>
          </div>
          {showSteps ? (
            <CohostedFirstSteps
              workspaceId={workspaceId}
              agentId={connected}
              platform={status.environment.platform}
              offline={offline}
              modelRef={modelRef}
              loginSeen={loginSeen}
              onLogin={onLogin}
              onLoginStarted={onLoginStarted}
              onTalk={() => void openAgentDm(connected, true)}
              onMake={() => setMakeOpen(true)}
            />
          ) : (
            <CohostedModelSection
              ref={modelRef}
              workspaceId={workspaceId}
              offline={offline}
              invite={connect.isSuccess}
              variant="overview"
            />
          )}
          {otherAgents.length > 0 ? (
            <div
              className="flex min-w-0 flex-col gap-1 border-t border-line pt-3"
              data-testid="ai-cohosted-other-agents"
            >
              <h3 id="ai-cohosted-other-title" className="text-body font-semibold text-ink">
                {formatMessage("aiHub.hero.otherAgents")}
              </h3>
              <AgentNameLinks agents={otherAgents} labelledBy="ai-cohosted-other-title" testId="ai-cohosted-other-list" />
            </div>
          ) : null}
          <CohostedMakeDialog open={makeOpen} onOpenChange={setMakeOpen} agentId={connected} />
        </>
      ) : (
        <>
          <CardHead
            icon={<Bot aria-hidden="true" />}
            iconTone="agent"
            title={COPY.title}
            titleId={HEADING_ID}
            trailing={<PermissionIndicator scope="operator" />}
          />
          {!status.toolsLockAttested ? (
            <div className="flex min-w-0 flex-col gap-2 text-label text-ink" data-testid="ai-cohosted-checklist-row">
              <p className="break-keep">{COPY.checklistLead}</p>
              <p className="break-keep text-meta text-ink-muted">
                {COPY.checklistAfterHead}
                <code className="rounded-sm bg-muted-soft px-1 font-mono text-ink [overflow-wrap:anywhere]">
                  {COPY.checklistEnv}
                </code>
                {COPY.checklistAfterTail}
              </p>
              <div className="flex items-center justify-end">
                <Button asChild size="sm" variant="ghost">
                  <a
                    href={COHOSTED_CHECKLIST_URL}
                    target="_blank"
                    rel="noreferrer"
                    onClick={openChecklist}
                    data-testid="ai-cohosted-checklist"
                  >
                    {COPY.checklistLink}
                    <ChevronRight aria-hidden="true" />
                  </a>
                </Button>
              </div>
            </div>
          ) : offline ? (
            <InlineBanner variant="band" tone="neutral" message={COPY.offline} testId="ai-cohosted-offline" />
          ) : probe.isPending ? (
            <div role="status" aria-live="polite" className="text-label text-ink-muted" data-testid="ai-cohosted-finding">
              {COPY.finding}
            </div>
          ) : probe.isError || !probe.data ? (
            <InlineBanner
              variant="band"
              tone="warn"
              message={probeLine("unreachable", status) ?? ""}
              actionLabel={COPY.retry}
              onAction={() => void probe.refetch()}
              testId="ai-cohosted-probe-error"
            />
          ) : (
            <ProbeResult
              probe={probe.data}
              status={status}
              busy={connect.isPending}
              fetching={probe.isFetching}
              onRetry={() => void probe.refetch()}
              onConnect={() => connect.mutate()}
              connectVariant="secondary"
            />
          )}
        </>
      )}
      {dmError !== null && (
        <InlineBanner variant="band" tone="warn" message={dmError} testId="ai-cohosted-dm-error" />
      )}
      {connect.isError && (
        <InlineBanner
          variant="band"
          tone="warn"
          message={connectErrorMessage(connect.error)}
          testId="ai-cohosted-connect-error"
        />
      )}
      <CohostedPromptDialog
        open={promptOpen}
        onOpenChange={setPromptOpen}
        onConnect={() => connect.mutate()}
      />
    </Card>
  );
}

function ProbeResult({
  probe,
  status,
  busy,
  fetching,
  onRetry,
  onConnect,
  connectVariant = "default",
}: {
  probe: CohostedProbe;
  status: CohostedStatus;
  busy: boolean;
  fetching: boolean;
  onRetry: () => void;
  onConnect: () => void;
  connectVariant?: "default" | "secondary";
}) {
  const formatMessage = useFormatMessage();
  const listedTools = cohostedToolsetNameKeys(probe.toolsetsListed);
  if (probe.state !== "ok") {
    return (
      <AiLineRow
        last
        testId="ai-cohosted-not-found"
        action={
          <Button type="button" size="sm" variant="secondary" className="tap-target" disabled={fetching} onClick={onRetry}>
            {COPY.retry}
          </Button>
        }
      >
        <span role="status">{probeLine(probe.state, status)}</span>
      </AiLineRow>
    );
  }
  return (
    <AiLineRow
      last
      testId="ai-cohosted-found"
      action={
        <Button
          type="button"
          size="sm"
          variant={connectVariant}
          className="tap-target"
          disabled={busy || !probe.connectable}
          aria-disabled={busy || !probe.connectable}
          onClick={onConnect}
          data-testid="ai-cohosted-connect"
        >
          {busy && <Loader2 aria-hidden="true" className="spinner-busy" />}
          {busy ? COPY.connecting : COPY.connect}
        </Button>
      }
    >
      <span>{COPY.found}</span>
      {/* 도구 목록에 있다는 사실만 말한다. 켜져 있는지는 이 답으로 알 수 없다(#8153, ADR-0203 D6-5). */}
      {probe.toolsets === "dangerous_listed" && listedTools.length > 0 && (
        <span className="text-meta text-warn" role="status" data-testid="ai-cohosted-toolsets-warn">
          {formatMessage("aiHub.hermes.toolsListed", { tools: listedTools.map((key) => formatMessage(key)).join(" · ") })}
        </span>
      )}
      <details className="group text-meta text-ink-muted" data-testid="ai-cohosted-more">
        <summary className="-mx-1 flex w-full cursor-pointer list-none items-center gap-1 rounded-sm px-1 py-1 text-meta text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 transition-transform group-open:rotate-90" />
          {COPY.moreSummary}
        </summary>
        <div className="mt-1 flex flex-col gap-1">
          <span>{COPY.foundMore}</span>
          {probe.toolsets === "none_listed" && <span>{COPY.toolsetsNone}</span>}
          <span data-testid="ai-cohosted-attest-note">{COPY.attestNote}</span>
          <span>{formatMessage(cohostedHistoryNoteKey(status.environment.platform))}</span>
        </div>
      </details>
    </AiLineRow>
  );
}
