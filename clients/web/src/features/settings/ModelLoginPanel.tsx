import { useEffect, useRef, useState } from "react";
import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Loader2 } from "lucide-react";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { HostPlatform } from "@momo/core/features/settings/cohostedAgent";
import {
  cancelLogin,
  fetchLoginTargets,
  loginErrorMessage,
  loginReasonLine,
  MODEL_LOGIN_COPY as COPY,
  MODEL_SHELL_COMMANDS,
  startLogin,
  type LoginStart,
  type LoginStatus,
  type ModelProvider,
} from "@momo/core/features/settings/loginRelay";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AiLineRow, AiPill } from "./aiAccountsParts";
import { cohostedModelsKey } from "./CohostedModelSection";
import { autoReload, cohostedStatusQuery, HermesReadFailed, useSlow, useUnread } from "./cohostedReads";
import { LoginRelaySession, type SessionCopy } from "./LoginRelaySession";

// Reading this as: AI hub › 같은 서버의 Hermes › 로그인 (instance operator only) for internal team users on
// web+Tauri, density 6/10, motion 1/10.

const HEADING_ID = "ai-model-login-title";

const SESSION_COPY: SessionCopy = {
  pasteSteps: COPY.pasteSteps,
  pasteLabel: COPY.pasteLabel,
  pasteHelp: COPY.pasteHelp,
  pasteSend: COPY.pasteSend,
};

/** 구독의 이름. 「Codex」 · 「Claude」가 아니라 사람이 내는 구독으로 부른다(#8153). */
const PLAN_KEY: Record<ModelProvider, PlainMessageKey> = {
  "openai-codex": "aiHub.hermes.planChatgpt",
  anthropic: "aiHub.hermes.planClaude",
};

type Active = { readonly provider: ModelProvider; readonly start: LoginStart };

/**
 * 구독 로그인 (#4080 / ADR-0203 증보 2026-10-19 L4). 같은 서버의 Hermes가 연결된 뒤, 그 Hermes가 쓸 구독으로 로그인한다:
 * ChatGPT(기기 코드), Claude(주소 열기 + 돌아온 코드 붙여넣기).
 *
 * `embedded` 는 개요의 첫 걸음 안이다(#8153): 걸음이 이름을 말하므로 제목과 접기가 없고, 로그인이 끝나도 줄이 그대로 남아
 * 결과와 초점이 사라지지 않는다. 다시 로그인은 「모델과 키」에서 한다.
 *
 * 보임은 서버 답이다: 운영자가 아니면(403) 아무것도 그리지 않는다. 중계가 꺼져 있으면(409) 셸 명령을 보인다.
 * 시작 응답(주소·기기 코드)은 이 컴포넌트의 `active` 상태에만 있고 끝나면 비운다. query/mutation 에 담지 않는다.
 */
export function ModelLoginPanel({
  workspaceId,
  agentId,
  offline,
  platform,
  loggedIn = null,
  embedded = false,
  onLogin,
  onStarted,
}: {
  workspaceId: string;
  agentId: string;
  offline: boolean;
  /** 서버가 말한 배포 자리. 화면 로그인이 꺼졌을 때의 안내만 고른다(ADR-0203 F7). */
  platform: HostPlatform;
  /** 모델 목록 답이 말한 로그인된 제공자(#4145). 못 읽었으면 null: 아는 것이 없으니 아무것도 접지 않는다. */
  loggedIn?: ReadonlySet<string> | null;
  embedded?: boolean;
  /** 로그인된 구독이 있는지 안 순간(처음 읽었을 때와 방금 끝났을 때). 모르는 동안에는 부르지 않는다. */
  onLogin?: (seen: boolean) => void;
  /** 로그인이 시작됐다: 코드가 떠 있는 동안 이 화면을 걷지 않게. */
  onStarted?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const modelsReading = useIsFetching({ queryKey: cohostedModelsKey(workspaceId) }) > 0;
  const targetsKey = ["login-relay", "model", workspaceId, agentId] as const;
  const targets = useQuery({
    queryKey: targetsKey,
    // 못 읽은 답을 던져야 이미 보이던 단추가 남는다(#8182, `cohostedReads.ts`).
    queryFn: async () => {
      const read = await fetchLoginTargets(workspaceId, agentId, "model");
      if (read.kind === "unknown") throw new HermesReadFailed("unknown");
      return read;
    },
    retry: false,
    refetchInterval: autoReload,
    refetchOnWindowFocus: false,
    // 다시 연결될 때 읽기를 다시 하면 진행 중인 세션의 화면이 바뀐다. 이 화면은 사용자가 다시 읽는다.
    refetchOnReconnect: false,
  });
  const [active, setActive] = useState<Active | null>(null);
  const [ended, setEnded] = useState<LoginStatus | null>(null);
  const [startingFor, setStartingFor] = useState<ModelProvider | null>(null);
  const [startError, setStartError] = useState<{ provider: ModelProvider; message: string } | null>(null);
  const [confirmClaude, setConfirmClaude] = useState(false);
  // 단추가 사라지거나 블록이 닫힐 때 초점이 body 로 떨어지지 않게 옮길 자리.
  const startRefs = useRef<Partial<Record<ModelProvider, HTMLButtonElement | null>>>({});
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const resultRef = useRef<HTMLElement | null>(null);
  const lastProvider = useRef<ModelProvider | null>(null);
  const focusAfter = useRef<"start" | "result" | null>(null);
  const mounted = useRef(true);
  const readKind = targets.data?.kind;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 이 서버가 로그인을 받지 않는다고 답하면(숨김·꺼짐) 시작 응답(주소·기기 코드)을 들고 있지 않는다. 못 읽은 것은 그 답이 아니다:
  // 진행 중인 로그인은 자기 상태를 따로 묻고, 화면에 그대로 떠 있다.
  useEffect(() => {
    if (readKind !== undefined && readKind !== "ready") setActive(null);
  }, [readKind]);
  const anyConnected = targets.data?.kind === "ready" && targets.data.targets.some((entry) => entry.connected);
  const seenLogin = anyConnected || ended?.status === "done";
  useEffect(() => {
    if (seenLogin || readKind === "ready") onLogin?.(seenLogin);
  }, [seenLogin, readKind, onLogin]);
  const unread = useUnread(targets) !== null;
  const slow = useSlow(targets.isPending);
  useEffect(() => {
    if (confirmClaude && active === null) confirmRef.current?.focus();
  }, [confirmClaude, active]);
  useEffect(() => {
    if (active !== null || focusAfter.current === null) return;
    const target = focusAfter.current;
    focusAfter.current = null;
    if (target === "result") resultRef.current?.focus();
    else if (lastProvider.current) startRefs.current[lastProvider.current]?.focus();
  }, [active, confirmClaude]);

  /** 새로 로그인한 구독과 그 모델이 화면에 바로 서게 한다(#8153). 셸에서 로그인한 뒤의 「다시 확인」도 같은 길이다. */
  const recheck = () => {
    void client.invalidateQueries({ queryKey: targetsKey });
    void client.invalidateQueries({ queryKey: cohostedModelsKey(workspaceId) });
  };

  const read = targets.data;
  if (read === undefined && !unread && !slow) {
    return (
      <PanelShell embedded={embedded}>
        <div role="status" aria-live="polite" className={cn("py-3 text-body text-ink-muted", !embedded && "px-2")} data-testid="model-login-loading">
          {formatMessage("aiHub.hermes.loginLoading")}
        </div>
      </PanelShell>
    );
  }
  if (read?.kind === "hidden") {
    // 첫 걸음의 이름만 남고 할 일이 없는 화면을 만들지 않는다: 이 서버에는 화면 로그인 길이 없다.
    return embedded ? (
      <PanelShell embedded>
        <ShellFallback flush platform="unknown" loggedIn={() => false} onRecheck={recheck} />
      </PanelShell>
    ) : null;
  }
  if (read?.kind === "not_cohosted") {
    return (
      <PanelShell embedded={embedded}>
        <AiLineRow last flush={embedded} testId="model-login-not-cohosted">
          <span>{formatMessage("aiHub.hermes.loginNotCohosted")}</span>
        </AiLineRow>
      </PanelShell>
    );
  }
  const knownIn = (provider: ModelProvider): boolean => loggedIn?.has(provider) === true;
  const allIn = MODEL_PROVIDERS.every(knownIn);
  if (read?.kind === "off") {
    return (
      <PanelShell embedded={embedded} fold={allIn}>
        <ShellFallback flush={embedded} platform={platform} loggedIn={knownIn} onRecheck={recheck} />
      </PanelShell>
    );
  }

  // 못 읽었거나 늦는 동안에도 로그인 단추는 선다(#8182). 시작은 이 읽기를 기다리지 않는다: 할 수 없는 서버면 시작이 까닭을 답한다.
  const seenTargets = read?.kind === "ready" ? read.targets : [];
  const connectedOf = (provider: ModelProvider): boolean =>
    knownIn(provider) || seenTargets.some((entry) => entry.target === provider && entry.connected);

  const begin = async (provider: ModelProvider) => {
    setStartingFor(provider);
    setStartError(null);
    setEnded(null);
    try {
      const start = await startLogin(workspaceId, agentId, "model", provider);
      if (!mounted.current) {
        // 시작이 도는 사이 화면이 사라졌다. 서버에 열린 로그인을 남기지 않는다.
        void cancelLogin(workspaceId, agentId, "model", start.loginId).catch(() => undefined);
        return;
      }
      lastProvider.current = provider;
      setActive({ provider, start });
      setConfirmClaude(false);
      onStarted?.();
    } catch (error) {
      setStartError({ provider, message: loginErrorMessage(error) });
      // 중계가 그 사이 꺼졌으면 읽기를 다시 해서 셸 안내로 바꾼다.
      void client.invalidateQueries({ queryKey: targetsKey });
    } finally {
      setStartingFor(null);
    }
  };

  const busy = startingFor !== null || active !== null;
  const disabled = busy || offline;

  const startButton = (provider: ModelProvider, onClick: () => void) => {
    const again = connectedOf(provider);
    // 첫 걸음에서는 끝난 구독에 단추를 남기지 않는다. 로그인됨 표시 하나로 충분하다.
    if (embedded && again) return undefined;
    return (
      <Button
        ref={(node) => {
          startRefs.current[provider] = node;
        }}
        type="button"
        size="sm"
        variant="secondary"
        className="tap-target"
        disabled={disabled}
        aria-disabled={disabled}
        aria-label={formatMessage(again ? "aiHub.hermes.reloginWith" : "aiHub.hermes.loginWith", {
          plan: formatMessage(PLAN_KEY[provider]),
        })}
        aria-busy={startingFor === provider || undefined}
        onClick={onClick}
        data-testid={`model-login-start-${provider}`}
      >
        {startingFor === provider && <Loader2 aria-hidden="true" className="spinner-busy" />}
        {formatMessage(again ? "aiHub.hermes.relogin" : "aiHub.hermes.login")}
      </Button>
    );
  };

  const sessionFor = (provider: ModelProvider) =>
    active !== null && active.provider === provider ? (
      <LoginRelaySession
        key={`${agentId}:${active.start.loginId}`}
        workspaceId={workspaceId}
        agentId={agentId}
        flow="model"
        start={active.start}
        copy={SESSION_COPY}
        onEnded={(status) => {
          focusAfter.current = "result";
          setActive(null);
          setEnded(status);
          if (status.status === "done") recheck();
        }}
        onClose={() => {
          focusAfter.current = "start";
          setActive(null);
          setEnded(null);
        }}
      />
    ) : null;

  const resultFor = (provider: ModelProvider) => {
    if (ended === null || active !== null || lastProvider.current !== provider || (embedded && ended.status === "done")) return null;
    // 첫 걸음에서는 이름 옆 「로그인됨」과 바로 아래 걸음이 말하므로 여기는 비운다. 따로 선 화면만 다음 일을 말한다.
    // 로그인은 끝났는데 Hermes의 모델 목록에 아직 없으면 다시 시작해야 한다(ADR-0203 L5).
    const nextKey: PlainMessageKey | null =
      ended.status !== "done" || modelsReading
        ? null
        : loggedIn !== null && !knownIn(provider)
          ? "aiHub.hermes.modelsMissing"
          : "aiHub.hermes.loginDoneNext";
    return (
      <div
        ref={(node) => {
          resultRef.current = node;
        }}
        tabIndex={-1}
        className="flex min-w-0 flex-col gap-1 break-keep text-meta focus-visible:focus-ring"
        role="status"
        data-testid="model-login-result"
        data-status={ended.status}
      >
        <span className={ended.status === "done" ? "font-semibold text-ok" : "text-ink"}>{loginReasonLine(ended)}</span>
        {nextKey !== null && <span className="text-ink-muted">{formatMessage(nextKey)}</span>}
      </div>
    );
  };

  // 로그인된 구독만 표시한다. 안 된 구독은 옆의 「로그인」 단추가 말한다.
  const title = (provider: ModelProvider) => (
    <span className="flex flex-wrap items-center gap-2">
      <span className="font-semibold">{formatMessage(PLAN_KEY[provider])}</span>
      {embedded && ended?.status === "done" && active === null && lastProvider.current === provider ? (
        // 방금 끝난 로그인: 초점이 여기로 온다(코드 화면이 사라지며 body 로 떨어지지 않게).
        <span
          ref={(node) => {
            resultRef.current = node;
          }}
          tabIndex={-1}
          role="status"
          className="inline-flex rounded-full focus-visible:focus-ring"
          data-testid="model-login-result"
          data-status="done"
        >
          <AiPill tone="ok">{formatMessage("aiHub.hermes.loggedIn")}</AiPill>
        </span>
      ) : (
        connectedOf(provider) && <AiPill tone="ok">{formatMessage("aiHub.hermes.loggedIn")}</AiPill>
      )}
    </span>
  );
  const problem = (provider: ModelProvider) =>
    startError?.provider === provider ? <InlineBanner message={startError.message} testId="model-login-start-error" /> : null;

  // 둘 다 로그인돼 있고 지금 진행 중인 로그인이 없으면 블록을 접는다. 다시 로그인은 펼쳐서 한다.
  const idle = !busy && !confirmClaude && ended === null;
  return (
    <PanelShell embedded={embedded} fold={allIn && idle}>
      {unread || targets.isError ? (
        <InlineBanner
          variant={embedded ? "band" : "bar"}
          tone="warn"
          message={formatMessage("aiHub.hermes.loginLoadError")}
          actionLabel={formatMessage("aiHub.hermes.reload")}
          onAction={() => void targets.refetch()}
          actionBusy={targets.isFetching}
          testId="model-login-error"
        />
      ) : read === undefined ? (
        <p role="status" className={cn("py-2 text-meta text-ink-muted", !embedded && "px-2")} data-testid="model-login-loading">
          {formatMessage("aiHub.hermes.loginLoading")}
        </p>
      ) : null}
      <AiLineRow
        flush={embedded}
        testId="model-login-codex"
        action={active?.provider === "openai-codex" ? undefined : startButton("openai-codex", () => void begin("openai-codex"))}
      >
        {title("openai-codex")}
        {problem("openai-codex")}
        {sessionFor("openai-codex")}
        {resultFor("openai-codex")}
      </AiLineRow>
      <AiLineRow
        last
        flush={embedded}
        testId="model-login-claude"
        action={
          confirmClaude || active?.provider === "anthropic" ? undefined : startButton("anthropic", () => setConfirmClaude(true))
        }
      >
        {title("anthropic")}
        {problem("anthropic")}
        {sessionFor("anthropic")}
        {resultFor("anthropic")}
        {confirmClaude && active === null && (
          <span className="flex flex-col items-start gap-2 pt-1" data-testid="model-login-claude-terms">
            <span className="text-body text-ink">{formatMessage("aiHub.hermes.claudeTerms")}</span>
            <ButtonRow as="span">
              <Button
                ref={confirmRef}
                type="button"
                size="sm"
                className="tap-target"
                disabled={disabled}
                aria-disabled={disabled}
                onClick={() => void begin("anthropic")}
                data-testid="model-login-claude-confirm"
              >
                {startingFor === "anthropic" && <Loader2 aria-hidden="true" className="spinner-busy" />}
                {formatMessage("aiHub.hermes.claudeConfirm")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="tap-target"
                onClick={() => {
                  lastProvider.current = "anthropic";
                  focusAfter.current = "start";
                  setConfirmClaude(false);
                }}
              >
                {formatMessage("common.action.cancel")}
              </Button>
            </ButtonRow>
          </span>
        )}
      </AiLineRow>
      {offline && (
        <InlineBanner tone="neutral" message={formatMessage("aiHub.hermes.loginOffline")} testId="model-login-offline" />
      )}
    </PanelShell>
  );
}

const MODEL_PROVIDERS: readonly ModelProvider[] = ["openai-codex", "anthropic"];

/** `fold`: 모든 구독이 로그인됐으면 한 줄로 접는다(#4145). 로그인할 일이 없는 화면이 맨 위를 차지하지 않게. */
function PanelShell({ children, embedded, fold = false }: { children: React.ReactNode; embedded: boolean; fold?: boolean }) {
  const formatMessage = useFormatMessage();
  if (embedded) {
    return (
      <div className="flex min-w-0 flex-col" data-testid="model-login">
        {children}
      </div>
    );
  }
  if (fold) {
    return (
      <details className="group flex min-w-0 flex-col pt-4" aria-labelledby={HEADING_ID} data-testid="model-login" data-folded="">
        <summary
          className="-mx-1 flex w-full cursor-pointer list-none items-center gap-2 rounded-sm border-b border-line px-1 pb-2 text-body font-bold text-ink hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden"
          data-testid="model-login-fold"
        >
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-muted transition-transform group-open:rotate-90" />
          <span id={HEADING_ID}>{formatMessage("aiHub.hermes.loginTitle")}</span>
          <AiPill tone="ok">{formatMessage("aiHub.hermes.allLoggedIn")}</AiPill>
        </summary>
        {children}
      </details>
    );
  }
  return (
    <section className="flex min-w-0 flex-col pt-4" aria-labelledby={HEADING_ID} data-testid="model-login">
      <h4 id={HEADING_ID} className="border-b border-line pb-2 text-body font-bold text-ink">
        {formatMessage("aiHub.hermes.loginTitle")}
      </h4>
      {children}
    </section>
  );
}

/**
 * 중계가 꺼진 서버. Railway면 그대로 붙여 넣을 명령을 보인다(값이 아니라 명령이고 oort를 지나가는 것이 없다). 그 밖의 서버에서는
 * 확인하지 않은 명령을 보이지 않고 어디서 하는지만 말한다(ADR-0203 F7).
 */
function ShellFallback({
  flush,
  platform,
  loggedIn,
  onRecheck,
}: {
  flush: boolean;
  platform: HostPlatform;
  loggedIn: (provider: ModelProvider) => boolean;
  /** 셸에서 로그인하면 이 화면은 모른다. 사람이 다시 확인한다. */
  onRecheck: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (command: string) => {
    if (typeof navigator.clipboard?.writeText !== "function") return;
    void navigator.clipboard.writeText(command).then(() => {
      setCopied(command);
      setTimeout(() => setCopied(null), 2000);
    });
  };
  // 로그인된 구독은 명령 없이 「로그인됨」 한 줄로 접고, 로그인 안 된 구독만 할 일을 보인다(#4145).
  const todo = MODEL_PROVIDERS.filter((provider) => !loggedIn(provider));
  const railway = platform === "railway";
  return (
    <div data-testid="model-login-shell">
      {MODEL_PROVIDERS.filter(loggedIn).map((provider, index, rows) => (
        <AiLineRow key={provider} flush={flush} testId={`model-login-in-${provider}`} last={todo.length === 0 && index === rows.length - 1}>
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{formatMessage(PLAN_KEY[provider])}</span>
            <AiPill tone="ok">{formatMessage("aiHub.hermes.loggedIn")}</AiPill>
          </span>
        </AiLineRow>
      ))}
      {todo.length > 0 && (
        <p className={cn("break-keep py-3 text-body text-ink", !flush && "px-2")}>
          {formatMessage(railway ? "aiHub.hermes.shellRailway" : "aiHub.hermes.shellOther")}
        </p>
      )}
      {railway &&
        todo.map((provider, index) => {
          const command = MODEL_SHELL_COMMANDS[provider];
          return (
            <AiLineRow
              key={provider}
              flush={flush}
              testId={`model-login-todo-${provider}`}
              last={index === todo.length - 1}
              action={
                <Button type="button" size="sm" variant="secondary" className="tap-target" onClick={() => copy(command)}>
                  {formatMessage(copied === command ? "aiHub.hermes.shellCopied" : "aiHub.hermes.shellCopy")}
                </Button>
              }
            >
              <span className="font-semibold">{formatMessage(PLAN_KEY[provider])}</span>
              <code className="w-max max-w-full rounded-sm bg-muted-soft px-1 font-mono text-meta text-ink [overflow-wrap:anywhere]">
                {command}
              </code>
            </AiLineRow>
          );
        })}
      {todo.length > 0 && (
        <div className={flush ? undefined : "px-2 pt-1"}>
          <Button type="button" size="sm" variant="secondary" className="tap-target" onClick={onRecheck} data-testid="model-login-recheck">
            {formatMessage("aiHub.hermes.checkAgain")}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * 웰컴 흐름용 문(#4080): 같은 서버의 Hermes가 이미 연결돼 있고 이 사람이 운영자일 때만 로그인을 보인다.
 * 설정 카드와 같은 질문(`["cohosted-agent", ws]`)을 쓰므로 한 번 읽은 답을 나눈다. 아니면 아무것도 그리지 않는다.
 */
export function CohostedModelLogin({ workspaceId, offline }: { workspaceId: string; offline: boolean }) {
  const status = useQuery(cohostedStatusQuery(workspaceId));
  const read = status.data;
  if (read?.kind !== "ready" || read.status.connectedAgentId === null) return null;
  return (
    <ModelLoginPanel
      workspaceId={workspaceId}
      agentId={read.status.connectedAgentId}
      offline={offline}
      platform={read.status.environment.platform}
    />
  );
}
