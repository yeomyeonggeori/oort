import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AtSign,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  History,
  Link2Off,
  Loader2,
  Lock,
  PenLine,
  Plus,
} from "lucide-react";
import {
  login,
  uuidEq,
  type LoginResponse,
  type RosterMember,
} from "@momo/core/lib/api";
import { directionParticle, takesFinalForm } from "@momo/core/lib/koreanParticle";
import { signInFailureCopy } from "@momo/core/features/auth/connectModel";
import { failureMessageText } from "@momo/core/features/auth/failureMessage";
import {
  approveHostedOauthConsent,
  denyHostedOauthConsent,
  previewHostedOauthConsent,
} from "@momo/core/features/hostedAgents/api";
import {
  approvableChannelIds,
  approvalChannelInputs,
  approvalChannelsRefusedKey,
  channelApprovalChoices,
  type ApprovalChannelChoice,
  type ApprovalChannelInput,
} from "@momo/core/features/hostedAgents/approval";
import {
  buildOauthApprove,
  buildOauthDeny,
  classifyOauthDecisionError,
  isOauthSessionExpired,
  normalizeOauthScopes,
  oauthCanApprove,
  oauthCanDecide,
  oauthConsentCapabilities,
  oauthConsentFactSpecs,
  oauthConsentScreen,
  oauthRedirectHost,
  oauthReturnsToChatGptApp,
  oauthScopeChoices,
  parseOauthConsentPreview,
  parseOauthDecision,
  type OauthCapabilityGroupId,
  type OauthConsentCandidate,
  type OauthDecisionTerminal,
} from "@momo/core/features/hostedAgents/oauthConsent";
import { avatarInitial } from "@momo/core/features/workspace/avatar";
import { OortMark } from "@/design/brand/OortMark";
import { OortWord } from "@/design/brand/OortWord";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Input } from "@/design/ui/input";
import { SecretInput } from "@/design/ui/secret-input";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { InlineBanner, Skeleton } from "@/features/common/States";
// useBrowserOffline, NOT useOffline: this route renders ABOVE AppShell, so there
// is no SessionProvider (useOffline reads the realtime rail via useSession and
// would crash) and no realtime rail to read. The browser's navigator.onLine is
// the only offline signal this surface has, and the right one.
import { useBrowserOffline } from "@/features/common/useOffline";
import {
  memberFor,
  rosterQueryKey,
  useChannels,
  useDirectory,
} from "@/features/workspace/useWorkspace";
import { CONFIGURED_WORKSPACE } from "@/lib/env";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { SessionRestoreStatus } from "@/app/session";
import { hostedWorkspaceQuery } from "./hostedCredentialScope";
import {
  createClickSwapGuard,
  isRepeatActivationKey,
  type ClickSwapGuard,
} from "./oauthClickGuard";
import { readOauthRequestId } from "./oauthConsentPath";
import { EntrySky } from "@/features/auth/scene/EntryScene";
import { Card } from "@/design/ui/card";
import { Switch } from "@/design/ui/switch";
import { RadioTile } from "@/design/ui/radio-tile";
import { AGENT_BRAND_SURFACE, AgentBrandFace } from "@/features/common/AgentBrandFace";

// Reading this as: OAuth external-agent consent single card (OAuthConsentRoute)
// for internal team users on web+Tauri, density 5/10, motion 2/10.
//
// =============================================================================
// MCP OAuth 2.1 resource-owner consent 한 장 카드 (#8092, owner 확정 시안 A).
//
// ## 보안 척추 (규칙 · 서버 전송값 불변)
//
//   - URL 에서 읽는 것은 서버가 서명한 opaque request id 하나뿐이다. 화면 · 저장소 ·
//     히스토리 · 로그 어디에도 남기지 않는다(`readOauthRequestId`).
//   - 첫 화면은 사람 말 셋과 확인된 앱 호스트만 보여 주고, 개별 권한 스위치와
//     운영자 등록 주소 넷 · 보안 안내는 「자세히」 안에 그대로 남긴다.
//   - 채널은 빈 채로 열리며, 하나 이상 고르기 전에는 승인 단추가 막힌다.
//   - 단추 자리에 다른 단추가 오면 0.4초 안의 두 번째 누름은 세지 않는다.
//   - 결정은 하나만 낸다(`decided` ref + 서버 409). 성공 시 `location.replace`.
// =============================================================================

const CHANNEL_FOLD_LIMIT = 8;

function josaFinalFlag(word: string): "final" | "open" {
  return takesFinalForm(word) ? "final" : "open";
}

function directionFinalFlag(word: string): "final" | "open" {
  return directionParticle(word).length > 1 ? "final" : "open";
}

function blockRepeatKey(event: KeyboardEvent<HTMLElement>) {
  if (isRepeatActivationKey(event)) {
    event.preventDefault();
  }
}

function fallbackAgentMember(
  candidate: OauthConsentCandidate,
  workspaceId: string
): RosterMember {
  return {
    id: candidate.agentMemberId,
    workspaceId,
    kind: "agent",
    status: "active",
    displayName: candidate.agentDisplayName,
    handle: "",
    createdAtMs: candidate.createdAtMs,
    updatedAtMs: candidate.createdAtMs,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
  };
}

function capabilityIcon(id: OauthCapabilityGroupId) {
  switch (id) {
    case "call":
      return <AtSign className="mt-1 size-4 shrink-0 text-ink-muted" aria-hidden="true" />;
    case "past":
      return <History className="mt-1 size-4 shrink-0 text-ink-muted" aria-hidden="true" />;
    case "make":
      return <PenLine className="mt-1 size-4 shrink-0 text-ink-muted" aria-hidden="true" />;
  }
}

export function OAuthConsentRoute({
  status,
  session,
  onLoggedIn,
}: {
  status: SessionRestoreStatus;
  session: LoginResponse | null;
  onLoggedIn: (session: LoginResponse) => void;
}) {
  // URL 에서 한 번만 읽고, 컴포넌트 수명 동안 붙든다. 어디에도 다시 쓰지 않는다.
  const [requestId] = useState(() => readOauthRequestId(window.location.search));
  const [sessionLost, setSessionLost] = useState(false);
  // Keep the envelope only for this mount, including the sign-in step.
  useLayoutEffect(() => {
    if (window.location.search) {
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
  }, []);
  const [clickGuard] = useState(() => createClickSwapGuard());

  const onSessionExpired = useCallback(() => setSessionLost(true), []);
  const formatMessage = useFormatMessage();

  if (requestId === null) {
    return (
      <ConsentShell clickGuard={clickGuard}>
        <ConsentEndCard
          testId="oauth-consent-missing"
          icon={<Link2Off className="size-6" aria-hidden="true" />}
          headline={formatMessage("hostedAgents.oauthConsent.missingHeadline")}
          detail={formatMessage("hostedAgents.oauthConsent.missingDetail")}
        />
      </ConsentShell>
    );
  }

  if (status === "restoring") {
    return (
      <ConsentShell clickGuard={clickGuard}>
        <ConsentLoading />
      </ConsentShell>
    );
  }

  if (session === null || sessionLost) {
    return (
      <ConsentShell clickGuard={clickGuard}>
        <ConsentLoginCard
          onLoggedIn={(next) => {
            setSessionLost(false);
            onLoggedIn(next);
          }}
        />
      </ConsentShell>
    );
  }

  return (
    <ConsentShell clickGuard={clickGuard}>
      <ConsentBody
        session={session}
        requestId={requestId}
        onSessionExpired={onSessionExpired}
        onSwitchAccount={onSessionExpired}
      />
    </ConsentShell>
  );
}

// Capture once across sign-in, disclosure, permission switches and decisions.
function ConsentShell({ children, clickGuard }: { children: ReactNode; clickGuard: ClickSwapGuard }) {
  const formatMessage = useFormatMessage();
  return (
    <main
      className="relative isolate flex h-dvh items-center justify-center overflow-hidden px-4 pb-3 pt-onboarding-top text-ink sm:p-onboarding-top"
      onKeyDownCapture={blockRepeatKey}
      onClickCapture={(event) => {
        const control = (event.target as Element).closest("button, input[type=radio]");
        if (!control) return;
        const action = control.getAttribute("data-testid") || control.id;
        if (!clickGuard.accept(action, {
          currentTarget: control, clientX: event.clientX, clientY: event.clientY, detail: event.detail,
        })) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div className="pointer-events-none absolute inset-0 -z-10 overflow-hidden" aria-hidden="true">
        <EntrySky />
      </div>
      <p className="absolute left-4 top-3 flex items-center gap-1 sm:left-6 sm:top-4">
        <OortMark optical="display" className="size-6" satelliteClassName="entry-lockup-satellite" />
        <OortWord className="h-4 w-auto" />
        <span className="sr-only">{formatMessage("auth.entry.brand")}</span>
      </p>
      {children}
    </main>
  );
}

const endCard = "flex max-h-full w-full max-w-pane-picker flex-col items-center gap-3 overflow-y-auto break-keep p-6 text-center wrap-anywhere shadow-lg";
const titleClass = "text-balance break-keep text-display font-bold";
const hintClass = "text-meta text-ink-muted";

function ConsentLoading() {
  const formatMessage = useFormatMessage();
  return (
    <Card
      className={endCard}
      role="status"
      data-testid="oauth-consent-loading"
    >
      <span className="sr-only">
        {formatMessage("hostedAgents.oauthConsent.loadingSr")}
      </span>
      <Skeleton ready={false} rows={4} className="w-full p-0" />
    </Card>
  );
}

function ConsentEndCard({
  testId,
  icon,
  account,
  tone,
  headline,
  detail,
  action,
  progress = false,
  outcome,
}: {
  testId: string;
  icon: ReactNode;
  account?: ReactNode;
  tone?: "warn";
  headline: string;
  detail: string;
  action?: ReactNode;
  progress?: boolean;
  outcome?: "approve" | "deny";
}) {
  return (
    <Card
      className={endCard}
      role={progress ? "status" : undefined}
      data-testid={testId}
      data-outcome={outcome}
    >
      <div aria-hidden="true" className={tone === "warn" ? "text-warn" : undefined}>
        {icon}
      </div>
      <h1 className={titleClass}>{headline}</h1>
      <p className="text-body text-ink-muted">{detail}</p>
      {progress ? <Loader2 className="spinner-busy" aria-hidden="true" /> : null}
      {action && <div className="mt-2 w-full">{action}</div>}
      {account}
    </Card>
  );
}

// ---- 로그인 전 한 장 카드 ----------------------------------------------------

function ConsentLoginCard({
  onLoggedIn,
}: {
  onLoggedIn: (session: LoginResponse) => void;
}) {
  const formatMessage = useFormatMessage();
  const offline = useBrowserOffline();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [workspace, setWorkspace] = useState(CONFIGURED_WORKSPACE);
  const [showWorkspace, setShowWorkspace] = useState(false);
  const [fieldError, setFieldError] = useState<{
    field: "email" | "password";
    text: string;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || offline) return;
    setFailure(null);
    setFieldError(null);
    const trimmedEmail = email.trim();
    if (trimmedEmail === "") {
      setFieldError({
        field: "email",
        text: formatMessage("auth.field.emailRequired"),
      });
      return;
    }
    if (password === "") {
      setFieldError({
        field: "password",
        text: formatMessage("auth.field.passwordRequired"),
      });
      return;
    }
    setBusy(true);
    try {
      const next = await login(trimmedEmail, password, workspace);
      if (!mountedRef.current) return;
      onLoggedIn(next);
    } catch (error) {
      if (!mountedRef.current) return;
      const copy = signInFailureCopy(error);
      setFailure(failureMessageText(formatMessage, copy.message));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <Card className={endCard} data-testid="oauth-consent-login-card">
      <OortMark optical="display" className="size-objet-medium" satelliteClassName="entry-lockup-satellite" />
      <h1 className={titleClass}>
        {formatMessage("hostedAgents.oauthConsent.signInHeadline")}
      </h1>
      <p className="text-body text-ink-muted" data-testid="oauth-consent-signin">
        {formatMessage("hostedAgents.oauthConsent.signInDetail")}
      </p>

      {offline ? (
        <div className="w-full">
          <InlineBanner
            variant="band"
            tone="warn"
            testId="oauth-consent-offline"
            message={formatMessage("auth.connection.offlineBanner")}
          />
        </div>
      ) : null}

      {failure !== null ? (
        <div className="w-full">
          <InlineBanner
            variant="band"
            tone="error"
            testId="oauth-consent-login-failure"
            message={failure}
          />
        </div>
      ) : null}

      <form className="flex w-full flex-col gap-3 text-left" onSubmit={submitLogin} noValidate>
        <div className="grid gap-1">
          <label htmlFor="oauth-login-email" className="text-label font-medium">
            {formatMessage("auth.field.email")}
          </label>
          <Input
            id="oauth-login-email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            aria-invalid={fieldError?.field === "email" || undefined}
          />
          {fieldError?.field === "email" ? (
            <p className="text-meta text-danger" role="alert">
              {fieldError.text}
            </p>
          ) : null}
        </div>

        <div className="grid gap-1">
          <label htmlFor="oauth-login-password" className="text-label font-medium">
            {formatMessage("auth.field.password")}
          </label>
          <SecretInput
            id="oauth-login-password"
            revealable={false}
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
            aria-invalid={fieldError?.field === "password" || undefined}
          />
          {fieldError?.field === "password" ? (
            <p className="text-meta text-danger" role="alert">
              {fieldError.text}
            </p>
          ) : null}
        </div>

        {showWorkspace ? (
          <div className="grid gap-1">
            <label htmlFor="oauth-login-workspace" className="text-label font-medium">
              {formatMessage("auth.signIn.workspaceId")}
            </label>
            <Input
              id="oauth-login-workspace"
              type="text"
              value={workspace}
              onChange={(e) => setWorkspace(e.target.value)}
              disabled={busy}
            />
          </div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            data-testid="oauth-login-other-workspace"
            onClick={() => setShowWorkspace(true)}
          >
            {formatMessage("auth.signIn.otherWorkspace")}
          </Button>
        )}

        <Button
          type="submit"
          className="w-full"
          disabled={offline}
          busy={busy}
          data-testid="oauth-login-submit"
        >
          {busy ? formatMessage("auth.signIn.submitting") : formatMessage("auth.signIn.submit")}
        </Button>
      </form>
    </Card>
  );
}

// ---- 본문 -------------------------------------------------------------------

function ConsentBody({
  session,
  requestId,
  onSessionExpired,
  onSwitchAccount,
}: {
  session: LoginResponse;
  requestId: string;
  onSessionExpired: () => void;
  onSwitchAccount: () => void;
}) {
  const workspaceId = session.member.workspaceId;
  const offline = useBrowserOffline();
  const channelsQuery = useChannels(workspaceId);
  const { groups } = channelsQuery;
  const rosterQuery = useDirectory(workspaceId);
  const { directory } = rosterQuery;
  const rosterUnread = rosterQuery.isError && rosterQuery.data === undefined;
  const client = useQueryClient();
  const formatMessage = useFormatMessage();
  const workspace = useQuery(hostedWorkspaceQuery(workspaceId));

  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [scopeSelection, setScopeSelection] = useState<string[]>([]);
  const [channelSelection, setChannelSelection] = useState<string[]>([]);
  const [channelsExpanded, setChannelsExpanded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [lockedReason, setLockedReason] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [returningOutcome, setReturningOutcome] = useState<"approve" | "deny" | null>(
    null
  );
  const [decisionTerminal, setDecisionTerminal] =
    useState<OauthDecisionTerminal | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const detailsRef = useRef<HTMLDivElement>(null);
  const decided = useRef(false);

  function handleDecisionError(action: "approve" | "deny", error: unknown) {
    const outcome = classifyOauthDecisionError(formatMessage, action, error);
    if (outcome.kind === "session-expired") {
      onSessionExpired();
      return;
    }
    if (outcome.kind === "terminal") {
      decided.current = true;
      setDecisionTerminal(outcome.terminal);
      return;
    }
    const refused = action === "approve" ? approvalChannelsRefusedKey(error) : null;
    if (refused !== null) {
      setFailure(formatMessage(refused));
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
      void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
      return;
    }
    setFailure(outcome.message);
  }

  const preview = useQuery({
    queryKey: ["oauth-consent", "preview", workspaceId, requestId],
    queryFn: async () =>
      parseOauthConsentPreview(
        await previewHostedOauthConsent(workspaceId, requestId)
      ),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const data = preview.data ?? null;

  useEffect(() => {
    if (data === null) return;
    setScopeSelection([...data.requestedScopes]);
    setChannelSelection([]);
    setLockedReason(null);
    if (data.candidates.length === 1) {
      setConnectionId(data.candidates[0]?.connectionId ?? null);
    } else {
      setConnectionId(null);
    }
  }, [data]);

  useEffect(() => {
    if (data === null) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [data]);

  const previewError = preview.isError ? preview.error : null;
  useEffect(() => {
    if (previewError !== null && isOauthSessionExpired(previewError)) {
      onSessionExpired();
    }
  }, [previewError, onSessionExpired]);

  const selectedCandidate = useMemo(
    () =>
      data?.candidates.find((candidate) =>
        uuidEq(candidate.connectionId, connectionId ?? "")
      ) ?? null,
    [data, connectionId]
  );

  const agentChannelIds =
    memberFor(directory, selectedCandidate?.agentMemberId ?? undefined)?.channelIds ??
    null;

  const channelInputs = useMemo<ApprovalChannelInput[]>(
    () =>
      approvalChannelInputs(
        [...groups.channels, ...groups.dms],
        (channel) => channel.kind === "dm"
          ? channel.name ?? formatMessage("hostedAgents.oauthConsent.dmFallback")
          : channel.name
            ? `#${channel.name}`
            : formatMessage("hostedAgents.oauthConsent.channelFallback"),
        agentChannelIds,
        rosterUnread
      ),
    [groups.channels, groups.dms, agentChannelIds, rosterUnread, formatMessage]
  );

  const channelChoices = useMemo(
    () => channelApprovalChoices(channelInputs),
    [channelInputs]
  );

  // 선택된 에이전트가 바뀌어 자격이 달라지면 승인 불가 채널을 선택에서 뺀다.
  useEffect(() => {
    setChannelSelection((prev) => {
      if (prev.length === 0) return prev;
      const valid = approvableChannelIds(channelInputs, prev);
      return valid.length === prev.length ? prev : valid;
    });
  }, [channelInputs]);

  useLayoutEffect(() => {
    if (detailsOpen) detailsRef.current?.scrollIntoView?.({ block: "start" });
  }, [detailsOpen]);

  function finishDecision(outcome: "approve" | "deny", redirectTo: string) {
    if (decided.current) return;
    decided.current = true;
    setReturningOutcome(outcome);
    window.location.replace(redirectTo);
  }

  const approve = useMutation({
    mutationFn: async () => {
      if (data === null || connectionId === null) throw new Error("no selection");
      const body = buildOauthApprove(
        requestId,
        connectionId,
        data.requestedScopes,
        scopeSelection,
        channelInputs,
        channelSelection
      );
      return parseOauthDecision(
        await approveHostedOauthConsent(workspaceId, body),
        { connectionId }
      );
    },
    onSuccess: (result) => finishDecision("approve", result.redirectTo),
    onError: (error) => handleDecisionError("approve", error),
  });

  const deny = useMutation({
    mutationFn: async () => {
      if (connectionId === null) throw new Error("no selection");
      return parseOauthDecision(
        await denyHostedOauthConsent(
          workspaceId,
          buildOauthDeny(requestId, connectionId)
        ),
        { connectionId }
      );
    },
    onSuccess: (result) => finishDecision("deny", result.redirectTo),
    onError: (error) => handleDecisionError("deny", error),
  });

  const busy = approve.isPending || deny.isPending;
  const toChatGpt = data !== null && oauthReturnsToChatGptApp(data);
  const redirectHost = data !== null ? oauthRedirectHost(data.redirectUri) : "";
  const hostJosa = redirectHost.endsWith(".com") ? "final" : directionFinalFlag(redirectHost);
  const workspaceName =
    workspace.data?.name ??
    formatMessage("hostedAgents.oauthConsent.workspaceFallback");

  const faces = selectedCandidate ? [selectedCandidate] : data?.candidates.slice(0, 2) ?? [];
  const workspaceTile = (
    <span className="grid size-objet-medium place-items-center rounded-agent-face bg-surface-muted text-title font-bold">
      {avatarInitial(workspaceName) ?? avatarInitial(formatMessage("auth.entry.brand"))}
    </span>
  );
  const identity = (
    <div className="flex items-center" aria-hidden="true">
      {faces.length > 0 && (
        <>
          <div className={cn("flex -space-x-3", (returningOutcome === "deny" || (data && nowMs >= data.expiresAtMs)) && "grayscale")}>
            {faces.map((candidate) => <span key={candidate.connectionId}>{face(candidate)}</span>)}
          </div>
          <span className={cn("w-control-lg border-t border-line-strong", returningOutcome === "deny" && "border-dashed")} />
        </>
      )}
      {workspaceTile}
    </div>
  );
  const account = (
    <span className="flex min-w-0 max-w-full items-center gap-1 text-meta text-ink-muted">
      <span className="grid size-thread-face shrink-0 place-items-center rounded-full bg-surface-muted" aria-hidden="true">
        {avatarInitial(session.member.displayName)}
      </span>
      <span className="truncate">{formatMessage("hostedAgents.oauthConsent.signedInAs", {
        name: session.member.displayName, nameJosa: directionFinalFlag(session.member.displayName),
      })}</span>
    </span>
  );

  const screen = oauthConsentScreen(formatMessage, {
    decisionTerminal,
    returning: returningOutcome !== null,
    previewPending: preview.isPending,
    previewError: preview.isError ? preview.error : null,
    data,
    nowMs,
  });

  switch (screen.kind) {
    case "loading":
      return <ConsentLoading />;

    case "returning": {
      if (returningOutcome === "deny") {
        return (
          <ConsentEndCard
            testId="oauth-consent-returning"
            outcome="deny"
            icon={identity}
            account={account}
            headline={formatMessage("hostedAgents.oauthConsent.deniedHeadline")}
            detail={formatMessage("hostedAgents.oauthConsent.deniedDetail", {
              host: redirectHost,
              hostJosa,
            })}
            progress
          />
        );
      }
      return (
        <ConsentEndCard
          testId="oauth-consent-returning"
          outcome="approve"
          icon={identity}
          account={account}
          headline={formatMessage("hostedAgents.oauthConsent.returningHeadline", {
            host: redirectHost,
            hostJosa,
          })}
          detail={formatMessage("hostedAgents.oauthConsent.returningDetail")}
          progress
        />
      );
    }

    case "retry":
      return (
        <ConsentEndCard
          testId="oauth-consent-retry"
          tone="warn"
          icon={<AlertCircle className="size-6" aria-hidden="true" />}
          headline={formatMessage("hostedAgents.oauthConsent.unavailableHeadline")}
          detail={screen.message}
          action={
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              data-testid="oauth-retry-preview"
              onClick={() => {
                void preview.refetch();
              }}
            >
              {formatMessage("common.action.retry")}
            </Button>
          }
        />
      );

    case "expired":
      return (
        <ConsentEndCard
          testId="oauth-consent-expired"
          icon={identity}
          account={account}
          headline={
            toChatGpt
              ? formatMessage("hostedAgents.dots.timeUp")
              : formatMessage("hostedAgents.oauthConsent.expiredHeadline")
          }
          detail={
            toChatGpt
              ? formatMessage("hostedAgents.dots.consentTimeUp")
              : formatMessage("hostedAgents.oauthConsent.expiredDetail", {
                  host: redirectHost,
                })
          }
        />
      );

    case "no-candidate":
      return (
        <ConsentEndCard
          testId="oauth-consent-no-candidate"
          icon={identity}
          account={account}
          headline={formatMessage("hostedAgents.oauthConsent.noCandidateHeadline")}
          detail={
            toChatGpt
              ? formatMessage("hostedAgents.dots.consentNoConnection")
              : formatMessage("hostedAgents.oauthConsent.noCandidateDetail", {
                  workspace: workspaceName,
                })
          }
          action={
            <Button
              type="button"
              className="w-full"
              data-testid="oauth-open-workspace"
              onClick={() => {
                window.location.assign("/");
              }}
            >
              {formatMessage("hostedAgents.oauthConsent.openWorkspace", {
                workspace: workspaceName,
              })}
            </Button>
          }
        />
      );

    case "unavailable":
      return (
        <ConsentEndCard
          testId="oauth-consent-unavailable"
          icon={workspaceTile}
          account={account}
          headline={formatMessage("hostedAgents.oauthConsent.unavailableHeadline")}
          detail={formatMessage("hostedAgents.oauthConsent.unavailableDetail")}
          action={
            <Button
              type="button"
              className="w-full"
              data-testid="oauth-switch-account"
              onClick={() => {
                onSwitchAccount();
              }}
            >
              {formatMessage("hostedAgents.oauthConsent.signInOtherAccount")}
            </Button>
          }
        />
      );

    case "already-decided":
      return (
        <ConsentEndCard
          testId="oauth-consent-already-decided"
          icon={<Check className="size-6" aria-hidden="true" />}
          headline={formatMessage("hostedAgents.oauthConsent.alreadyDecidedHeadline")}
          detail={formatMessage("hostedAgents.oauthConsent.alreadyDecidedDetail")}
        />
      );

    case "form":
      break;
  }

  if (data === null) return <ConsentLoading />;
  const approvedScopes = normalizeOauthScopes(
    data.requestedScopes,
    scopeSelection
  );
  const scopeChoices = oauthScopeChoices(data.requestedScopes);
  const capabilities = oauthConsentCapabilities(approvedScopes);
  const factSpecs = oauthConsentFactSpecs(data);
  const minutes = Math.floor((data.expiresAtMs - nowMs) / 60_000);
  const timeLeft = minutes < 1
    ? formatMessage("hostedAgents.oauthConsent.timeLeftUnderMinute")
    : formatMessage("hostedAgents.oauthConsent.timeLeft", { minutes });

  const selectedChannels = approvableChannelIds(channelInputs, channelSelection);
  const approvableCount = channelChoices.filter((choice) => !choice.disabled).length;
  const decideState = {
    connectionId,
    offline,
    busy,
    decided: decided.current,
  };
  const canDecide = oauthCanDecide(decideState);
  const canApprove = oauthCanApprove({
    ...decideState,
    selectedChannelCount: selectedChannels.length,
  });

  const needsCandidatePick = data.candidates.length > 1;
  const activeAgentName = data.candidates[0].agentDisplayName;
  const visibleChannelChoices = channelsExpanded
    ? channelChoices
    : channelChoices.filter(
        (choice, index) =>
          index < CHANNEL_FOLD_LIMIT || channelSelection.includes(choice.id)
      );
  const hiddenChannelCount = channelChoices.length - visibleChannelChoices.length;

  function toggleScope(scopeId: string, checked: boolean) {
    setScopeSelection((prev) =>
      checked
        ? prev.includes(scopeId)
          ? prev
          : [...prev, scopeId]
        : prev.filter((id) => id !== scopeId)
    );
  }

  function onChannelPillClick(choice: ApprovalChannelChoice) {
    if (choice.disabled) {
      setLockedReason(formatMessage(choice.detailKey));
      return;
    }
    setLockedReason(null);
    setChannelSelection((prev) =>
      prev.includes(choice.id)
        ? prev.filter((id) => id !== choice.id)
        : [...prev, choice.id]
    );
  }

  const waiting = rosterQuery.isPending || channelsQuery.isPending;
  const channelHint = lockedReason ?? (waiting
    ? formatMessage("hostedAgents.oauthConsent.channelsLoading")
    : approvableCount === 0
      ? formatMessage("hostedAgents.wizard.noChannels")
      : selectedChannels.length === 0
        ? formatMessage("hostedAgents.oauthConsent.pickChannel")
        : null);

  return (
    <Card className="flex max-h-full w-full max-w-pane-command flex-col overflow-y-auto break-keep wrap-anywhere shadow-lg" data-testid="oauth-consent-card">
      <div className="min-h-control-lg overflow-y-auto px-4 pt-6 sm:px-6" data-testid="oauth-consent-scroll">
        <header className="flex flex-col items-center gap-2 text-center">
          {identity}
          <h1 className={titleClass} data-testid="oauth-consent-title">
            {needsCandidatePick
              ? formatMessage("hostedAgents.oauthConsent.headlineTwo", { workspace: workspaceName })
              : formatMessage("hostedAgents.oauthConsent.headlineSingle", {
                  agent: activeAgentName, agentJosa: josaFinalFlag(activeAgentName), workspace: workspaceName,
                })}
          </h1>
          <p className="flex max-w-full items-center gap-1 text-label font-semibold"
            data-testid="oauth-consent-host"
            aria-label={formatMessage("hostedAgents.oauthConsent.verifiedHost", { host: redirectHost })}>
            <CheckCircle2 className="size-4 shrink-0 text-ok" aria-hidden="true" />
            <bdi>{redirectHost}</bdi>
          </p>
        </header>

        {needsCandidatePick && (
          <fieldset className="mt-3 min-w-0" disabled={busy}>
            <legend className="sr-only">{formatMessage("hostedAgents.oauthConsent.candidatesLabel")}</legend>
            <div className="grid grid-cols-2 gap-2">
              {data.candidates.map((candidate) => {
                const selected = connectionId !== null && uuidEq(candidate.connectionId, connectionId);
                const age = Math.max(0, Math.floor((nowMs - candidate.createdAtMs) / 60_000));
                return (
                  <RadioTile key={candidate.connectionId} name="oauth-candidate" value={candidate.connectionId}
                    inputTestId={`oauth-candidate-${candidate.connectionId}`} checked={selected}
                    className="flex min-w-0 items-center gap-2 rounded-lg border border-line p-2 hover:bg-surface-hover has-focus-visible:focus-ring data-selected:border-ink"
                    onSelect={() => {
                      setLockedReason(null);
                      setConnectionId(candidate.connectionId);
                    }}>
                    {face(candidate, true)}
                    <span className="flex min-w-0 flex-1 flex-col text-label font-semibold">
                      {candidate.agentDisplayName}
                      <span className="text-meta font-normal text-ink-muted">
                        {age < 1 ? formatMessage("hostedAgents.oauthConsent.candidateJustNow")
                          : formatMessage("hostedAgents.oauthConsent.candidateAgo", { minutes: age })}
                      </span>
                    </span>
                    <span aria-hidden="true" className={cn("flex size-4 shrink-0 items-center justify-center rounded-full border",
                      selected ? "border-transparent bg-primary text-on-primary" : "border-line-strong")}>
                      {selected && <Check className="size-3" />}
                    </span>
                  </RadioTile>
                );
              })}
            </div>
            {!connectionId && <p className={hintClass}>{formatMessage("hostedAgents.oauthConsent.pickCandidate")}</p>}
          </fieldset>
        )}

        <ul className="my-4 grid gap-2 text-body" data-testid="oauth-consent-capabilities">
          {capabilities.map((cap) => (
            <li key={cap.id} className={cn("flex gap-2", !cap.active && "text-ink-muted")}
              data-capability={cap.id} data-active={cap.active}>
              {capabilityIcon(cap.id)}
              <span>{formatMessage(cap.key)}</span>
            </li>
          ))}
        </ul>

        <fieldset className="min-w-0 space-y-2" disabled={busy} data-testid="oauth-consent-channels">
          <legend className="mb-2 text-label font-semibold">
            {formatMessage("hostedAgents.oauthConsent.channelsHeading")}
          </legend>
          {!waiting && channelChoices.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {visibleChannelChoices.map((choice) => {
                const checked = selectedChannels.includes(choice.id);
                return (
                  <Button key={choice.id} type="button" size="sm" variant={choice.disabled ? "ghost" : checked ? "default" : "secondary"}
                    className={cn("tap-target h-auto min-h-control max-w-full gap-1 whitespace-normal px-3 py-1", choice.disabled && "bg-muted-soft text-ink-muted")} aria-pressed={choice.disabled ? undefined : checked}
                    aria-disabled={choice.disabled || undefined} aria-description={formatMessage(choice.detailKey)}
                    data-testid={`oauth-channel-pill-${choice.id}`} onClick={() => onChannelPillClick(choice)}>
                    {choice.disabled ? <Lock aria-hidden="true" /> : checked ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                    <span className="min-w-0 wrap-anywhere">{choice.label}</span>
                  </Button>
                );
              })}
              {(hiddenChannelCount > 0 || (channelsExpanded && channelChoices.length > CHANNEL_FOLD_LIMIT)) && (
                <Button type="button" size="sm" variant="ghost" data-testid="oauth-channels-more"
                  aria-expanded={channelsExpanded} onClick={() => setChannelsExpanded(!channelsExpanded)}>
                  {channelsExpanded ? formatMessage("hostedAgents.oauthConsent.channelsLess")
                    : formatMessage("hostedAgents.oauthConsent.channelsMore", { count: hiddenChannelCount })}
                </Button>
              )}
            </div>
          )}
          {channelHint && (
            <p role="status" id="oauth-consent-channel-hint" data-testid="oauth-consent-channel-hint"
              className={cn(hintClass, lockedReason && "text-warn")}>{channelHint}</p>
          )}
          {rosterUnread && (
            <InlineBanner tone="neutral" message={formatMessage("timeline.approval.rosterUnread")}
              actionLabel={formatMessage("common.action.retry")} onAction={() => void rosterQuery.refetch()} />
          )}
        </fieldset>

        <div ref={detailsRef} className="py-2">
          <Button type="button" variant="ghost" size="sm" className="-ml-3"
            aria-expanded={detailsOpen} aria-controls="oauth-consent-details"
            data-testid="oauth-details-toggle" onClick={() => setDetailsOpen(!detailsOpen)}>
            {detailsOpen ? formatMessage("hostedAgents.quickAdd.detailsHide") : formatMessage("hostedAgents.quickAdd.detailsShow")}
            <ChevronDown className={cn(detailsOpen && "rotate-180")} aria-hidden="true" />
          </Button>
          <div id="oauth-consent-details" hidden={!detailsOpen} data-testid="oauth-details-panel" className="space-y-4 py-3">
            <fieldset disabled={busy} data-testid="oauth-scopes" className="min-w-0">
              <legend className="text-label font-semibold">{formatMessage("hostedAgents.oauthConsent.scopesHeading")}</legend>
              <p className={hintClass}>{formatMessage("hostedAgents.oauthConsent.scopesHint")}</p>
              {scopeChoices.map((choice) => (
                <div key={choice.id} className="flex items-center gap-3 border-b border-line py-3">
                  <div className="flex-1">
                    <p id={choice.id} className="text-label font-semibold">{formatMessage(choice.labelKey)}</p>
                    <p id={choice.id + "-detail"} className={hintClass}>{formatMessage(choice.detailKey)}</p>
                  </div>
                  <Switch checked={approvedScopes.includes(choice.id)} disabled={choice.required || busy}
                    labelledBy={choice.id} describedBy={choice.id + "-detail"} testId={`oauth-scope-${choice.id}`}
                    onCheckedChange={(checked) => toggleScope(choice.id, checked)} />
                </div>
              ))}
            </fieldset>
            <h2 className="text-label font-semibold">{formatMessage("hostedAgents.oauthConsent.addressesHeading")}</h2>
            <dl className="space-y-2" data-testid="oauth-consent-facts">
              {factSpecs.map((fact) => (
                <div key={fact.labelKey}>
                  <dt className={hintClass}>{formatMessage(fact.labelKey)}</dt>
                  <dd dir="ltr" className="break-all text-label">{fact.value}</dd>
                </div>
              ))}
            </dl>
            <p className={hintClass}>{formatMessage("hostedAgents.oauthConsent.clientNote")}</p>
            <p className={hintClass}>{formatMessage("hostedAgents.oauthConsent.closingNote")}</p>
            {minutes > 3 && <p className={hintClass}>{timeLeft}</p>}
          </div>
        </div>
      </div>

      <footer className={cn("grid shrink-0 gap-2 px-4 py-3 text-center text-meta text-ink-muted sm:px-6", detailsOpen && "border-t border-line")}>
        {offline && <InlineBanner variant="band" tone="warn" testId="oauth-consent-offline"
          message={formatMessage("hostedAgents.oauthConsent.offlineNote")} />}
        {failure && <InlineBanner variant="band" tone="error" testId="oauth-consent-failure" message={failure} />}
        {minutes <= 3 && (
          <p role="status" className="flex items-center justify-center gap-1 text-warn" data-testid="oauth-consent-expiry">
            <Clock className="size-4" aria-hidden="true" />{timeLeft}
          </p>
        )}
        {toChatGpt
          ? <p className="text-balance" data-testid="oauth-consent-opens">{formatMessage("hostedAgents.dots.consentOpens")}</p>
          : <p data-testid="oauth-consent-return-note">{formatMessage("hostedAgents.oauthConsent.returnNote", { host: redirectHost, hostJosa })}</p>}
        {data.turnsOnSignals === true && (
          <p className="flex items-start gap-2 text-left text-ink" data-testid="oauth-consent-signals">
            <Bell className="size-4 shrink-0" aria-hidden="true" />
            {formatMessage("hostedAgents.dots.consentSignals", { others: data.signalsReachOthers ?? 0 })}
          </p>
        )}
        <ButtonRow className="grid grid-cols-2">
          <Button type="button" variant="secondary" disabled={!canDecide} busy={deny.isPending}
            data-testid="oauth-consent-deny" onClick={() => {
              if (!canDecide || decided.current) return;
              setFailure(null);
              deny.mutate();
            }}>
            {deny.isPending ? formatMessage("hostedAgents.oauthConsent.denyBusy") : formatMessage("hostedAgents.oauthConsent.deny")}
          </Button>
          <Button type="button" disabled={!canApprove} busy={approve.isPending}
            aria-describedby={channelHint ? "oauth-consent-channel-hint" : undefined}
            data-testid="oauth-consent-approve" onClick={() => {
              if (!canApprove || decided.current) return;
              setFailure(null);
              approve.mutate();
            }}>
            {approve.isPending ? formatMessage("hostedAgents.oauthConsent.approveBusy") : formatMessage("hostedAgents.oauthConsent.approve")}
          </Button>
        </ButtonRow>
        <div className="flex items-center justify-center gap-1">
          {account}
          <span aria-hidden="true">·</span>
          <Button type="button" variant="ghost" size="sm" className="shrink-0 px-1 underline"
            data-testid="oauth-switch-account" disabled={busy} onClick={onSwitchAccount}>
            {formatMessage("hostedAgents.oauthConsent.otherAccount")}
          </Button>
        </div>
      </footer>
    </Card>
  );

  function face(candidate: OauthConsentCandidate, small = false) {
    const member = memberFor(directory, candidate.agentMemberId) ?? fallbackAgentMember(candidate, workspaceId);
    const fallback = <MemberAvatar member={member} size={small ? "md" : "xl"} className={small ? "size-8" : "size-objet-medium"} />;
    if (!toChatGpt) return fallback;
    return (
      <span aria-hidden="true" className={cn("block shrink-0 overflow-hidden rounded-agent-face", AGENT_BRAND_SURFACE.dots, small ? "size-8" : "size-objet-medium")}>
        <AgentBrandFace brand="dots" fallback={fallback} />
      </span>
    );
  }
}
