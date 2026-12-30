import {
  useCallback,
  useEffect,
  useId,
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
import { boundedLabel, hostedAgentFactLabel } from "@momo/core/features/hostedAgents/model";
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
  CLICK_SWAP_GUARD_MS,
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
//   - 첫 화면은 사람 말 셋과 확인된 돌아갈 주소만 보여 주고, 개별 권한 스위치와
//     운영자 등록 주소 넷 · 보안 안내는 「자세히」 안에 그대로 남긴다.
//   - 채널은 빈 채로 열리며, 고르지 않아도 승인할 수 있다.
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
    displayName: hostedAgentFactLabel(cleanName(candidate.agentDisplayName)),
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

// AccountQueryProvider가 계정별로 화면을 다시 세워도 이 탭의 요청 하나만 이어 간다.
// 미리 보기 전에는 서버의 최대 수명(HOSTED_OAUTH_REQUEST_TTL_SECONDS)을 상한으로 둔다.
interface PendingRequest {
  value: string | null;
  until: number;
}

let heldRequest: PendingRequest | null = null;
let expiryTimer: number | undefined;

function releaseRequest(request: PendingRequest) {
  request.value = null;
  if (heldRequest !== request) return;
  window.clearTimeout(expiryTimer);
  heldRequest = null;
}

function scheduleExpiry(request: PendingRequest, until: number) {
  if (request !== heldRequest) return;
  request.until = Math.min(request.until, until);
  window.clearTimeout(expiryTimer);
  const left = request.until - Date.now();
  if (left <= 0) releaseRequest(request);
  else expiryTimer = window.setTimeout(() => releaseRequest(request), left);
}

function currentRequest() {
  const search = window.location.search;
  if (search) {
    const value = readOauthRequestId(search);
    return value ? { value, until: Date.now() + 10 * 60_000 } : null;
  }
  return heldRequest && heldRequest.until > Date.now() ? heldRequest : null;
}

function requestValue(request: PendingRequest): string {
  if (!request.value || request.until <= Date.now()) throw new Error("expired request");
  return request.value;
}

// 이름 안의 방향 제어가 격리를 닫거나 뒤 문장을 바꾸지 않게 한다.
function cleanName(raw: string) {
  return raw.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
}

function isolateName(name: string) {
  return `\u2068${name}\u2069`;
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
  const [request] = useState(currentRequest);
  const [sessionLost, setSessionLost] = useState(false);
  useLayoutEffect(() => {
    if (heldRequest && heldRequest !== request) releaseRequest(heldRequest);
    if (request?.value) {
      heldRequest = request;
      scheduleExpiry(request, request.until);
    }
    if (window.location.search) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [request]);
  const [clickGuard] = useState(() => createClickSwapGuard());

  const onSessionExpired = useCallback(() => setSessionLost(true), []);
  const formatMessage = useFormatMessage();

  if (request === null || request.value === null) {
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
        request={request}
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
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <EntrySky />
      </div>
      <p className="absolute left-4 top-3 flex items-center gap-1 sm:left-6 sm:top-4">
        <OortMark optical="display" className="size-6" satelliteClassName="entry-lockup-satellite" />
        <OortWord className="h-4 w-auto" />
        <span className="sr-only">{formatMessage("auth.entry.brand")}</span>
      </p>
      {/* 하늘과 로고 뒤에 그려 z-index 없이 위에 선다. */}
      <div className="relative flex size-full items-center justify-center">{children}</div>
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
      {action && <div className="mt-2 grid w-full">{action}</div>}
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
            aria-disabled={busy || undefined}
            data-testid="oauth-login-other-workspace"
            onClick={() => { if (!busy) setShowWorkspace(true); }}
          >
            {formatMessage("auth.signIn.otherWorkspace")}
          </Button>
        )}

        <Button
          type="submit"
          className={cn(offline && "opacity-50")}
          aria-disabled={offline || busy || undefined}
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
  request,
  onSessionExpired,
  onSwitchAccount,
}: {
  session: LoginResponse;
  request: PendingRequest;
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
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  function handleDecisionError(action: "approve" | "deny", error: unknown) {
    const outcome = classifyOauthDecisionError(formatMessage, action, error);
    if (outcome.kind === "session-expired") {
      if (active.current) onSessionExpired();
      return;
    }
    if (outcome.kind === "terminal") {
      decided.current = true;
      if (outcome.terminal === "already-decided") releaseRequest(request);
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

  // 새 계정에서는 항상 다시 읽고, 쿼리 키에도 일회용 값을 싣지 않는다.
  const previewId = useId();
  const preview = useQuery({
    queryKey: ["oauth-consent", "preview", workspaceId, session.member.id, previewId],
    queryFn: async () =>
      parseOauthConsentPreview(
        await previewHostedOauthConsent(workspaceId, requestValue(request))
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

  useLayoutEffect(() => {
    if (!data) return;
    scheduleExpiry(request, data.expiresAtMs);
    const tick = () => setNowMs(Date.now());
    tick();
    const expiry = window.setTimeout(tick, Math.max(0, request.until - Date.now()));
    const timer = window.setInterval(tick, 30_000);
    return () => {
      window.clearTimeout(expiry);
      window.clearInterval(timer);
    };
  }, [data, request]);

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

  // 고를 수 없는 1:1은 세우지 않는다. 이름도 없이 잠긴 줄만 늘고, 여기서 할 수 있는 일이 없다.
  const channelChoices = useMemo(() => {
    const direct = new Set(groups.dms.map((channel) => channel.id));
    return channelApprovalChoices(channelInputs).filter((choice) => !choice.disabled || !direct.has(choice.id));
  }, [channelInputs, groups.dms]);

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
    if (decided.current || heldRequest !== request) return;
    releaseRequest(request);
    // 요청을 보낸 뒤 계정이 바뀌었으면 앞 계정의 복귀 주소를 따라가지 않는다.
    if (!active.current) return;
    decided.current = true;
    setReturningOutcome(outcome);
    window.location.replace(redirectTo);
  }

  const approve = useMutation({
    mutationFn: async () => {
      if (data === null || connectionId === null) throw new Error("no selection");
      const body = buildOauthApprove(
        requestValue(request),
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
          buildOauthDeny(requestValue(request), connectionId)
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
    boundedLabel(cleanName(workspace.data?.name ?? "")) ||
    formatMessage("hostedAgents.oauthConsent.workspaceFallback");

  const accountName = boundedLabel(cleanName(session.member.displayName));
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
        {avatarInitial(accountName)}
      </span>
      <span className="truncate">{formatMessage("hostedAgents.oauthConsent.signedInAs", {
        name: isolateName(accountName), nameJosa: directionFinalFlag(accountName),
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

  // 로그인 요청이 오래 걸려도 결정 단추가 실제로 나타난 때부터 센다.
  const decisionReadyAt = useRef(0);
  useLayoutEffect(() => {
    if (screen.kind === "form" && !busy) {
      decisionReadyAt.current = performance.now() + CLICK_SWAP_GUARD_MS;
    }
  }, [screen.kind, busy]);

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
                  workspace: isolateName(workspaceName),
                })
          }
          action={
            <Button
              type="button"
              data-testid="oauth-open-workspace"
              onClick={() => {
                window.location.assign("/");
              }}
            >
              {formatMessage("hostedAgents.oauthConsent.openWorkspace", {
                workspace: isolateName(workspaceName),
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
  const decideState = {
    connectionId,
    offline,
    busy,
    decided: decided.current,
  };
  const canDecide = oauthCanDecide(decideState);
  const needsCandidatePick = data.candidates.length > 1;
  const activeAgentName = hostedAgentFactLabel(cleanName(data.candidates[0].agentDisplayName));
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
    : selectedChannels.length === 0
      ? formatMessage("hostedAgents.oauthConsent.pickChannel")
      : null);

  return (
    <Card className="flex max-h-full w-full max-w-pane-command flex-col overflow-y-auto break-keep wrap-anywhere shadow-lg" data-testid="oauth-consent-card">
      <div className={cn("min-h-control-lg overflow-y-auto px-4 pt-4 sm:px-6", !needsCandidatePick && "sm:pt-6")} data-testid="oauth-consent-scroll">
        <header className={cn("flex flex-col items-center gap-1 text-center", !needsCandidatePick && "sm:gap-2")}>
          {identity}
          <h1 className={titleClass} data-testid="oauth-consent-title">
            {needsCandidatePick
              ? formatMessage("hostedAgents.oauthConsent.headlineTwo", { workspace: isolateName(workspaceName) })
              : formatMessage("hostedAgents.oauthConsent.headlineSingle", {
                  agent: isolateName(activeAgentName), agentJosa: josaFinalFlag(activeAgentName), workspace: isolateName(workspaceName),
                })}
          </h1>
          <p role="group" className="flex max-w-full items-center gap-1 text-label font-semibold"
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
                      <bdi>{hostedAgentFactLabel(cleanName(candidate.agentDisplayName))}</bdi>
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

        <ul className={cn("my-3 grid gap-1 text-body", !needsCandidatePick && "sm:my-4 sm:gap-2")} data-testid="oauth-consent-capabilities">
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
                  <Button key={choice.id} type="button" size="sm" variant={checked && !choice.disabled ? "default" : "secondary"}
                    className={cn("tap-target h-auto min-h-control max-w-full gap-1 whitespace-normal px-3 py-1", choice.disabled && "text-ink-muted")} aria-pressed={choice.disabled ? undefined : checked}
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

        <div ref={detailsRef} className={cn("py-1", !needsCandidatePick && "sm:py-2")}>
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
                    <p id={choice.id + "-detail"} className={hintClass}>
                      {formatMessage(choice.id === "messages:read" ? "hostedAgents.oauthConsent.pastDetail" : choice.detailKey)}
                    </p>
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

      <footer className={cn("grid shrink-0 gap-1 px-4 py-2 text-center text-meta text-ink-muted sm:px-6", !needsCandidatePick && "sm:gap-2 sm:py-3", detailsOpen && "border-t border-line")}>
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
          <Button type="button" variant="secondary" aria-disabled={!canDecide || undefined} busy={deny.isPending}
            className={cn(!canDecide && !deny.isPending && "opacity-50")}
            data-testid="oauth-consent-deny" onClick={() => {
              if (!canDecide || decided.current || performance.now() < decisionReadyAt.current) return;
              setFailure(null);
              deny.mutate();
            }}>
            {deny.isPending ? formatMessage("hostedAgents.oauthConsent.denyBusy") : formatMessage("hostedAgents.oauthConsent.deny")}
          </Button>
          <Button type="button" aria-disabled={!canDecide || undefined} busy={approve.isPending}
            className={cn(!canDecide && !approve.isPending && "opacity-50")}
            aria-describedby={channelHint ? "oauth-consent-channel-hint" : undefined}
            data-testid="oauth-consent-approve" onClick={() => {
              if (!canDecide || decided.current || performance.now() < decisionReadyAt.current) return;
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
            data-testid="oauth-switch-account" aria-disabled={busy || undefined} onClick={() => { if (!busy) onSwitchAccount(); }}>
            {formatMessage("hostedAgents.oauthConsent.otherAccount")}
          </Button>
        </div>
      </footer>
    </Card>
  );

  function face(candidate: OauthConsentCandidate, small = false) {
    const member = memberFor(directory, candidate.agentMemberId) ?? fallbackAgentMember(candidate, workspaceId);
    const fallback = <MemberAvatar member={member} size={small ? "md" : "xl"} className={small ? "size-8" : "size-objet-medium"} />;
    if (!toChatGpt || data?.candidates.length !== 1) return fallback;
    return (
      <span aria-hidden="true" className={cn("block shrink-0 overflow-hidden rounded-agent-face", AGENT_BRAND_SURFACE.dots, small ? "size-8" : "size-objet-medium")}>
        <AgentBrandFace brand="dots" fallback={fallback} />
      </span>
    );
  }
}
