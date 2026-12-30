import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight, RefreshCw, SlidersHorizontal, User } from "lucide-react";
import { TOOLS_KEYS, PERSONAL_HARNESS_WIRE, harnessLoginView, myHostView } from "@momo/core/features/ai/harnessCard";
import { MY_TOOLS_RESCAN_KEYS, myToolsScanStatusKey } from "@momo/core/features/ai/localTools";
import {
  INSTALL_ONLY_TOOL_IDS,
  LOCAL_HARNESS_IDS,
  LOCAL_TOOL_IDS,
} from "@momo/core/features/hostedAgents/detect";
import { AI_HUB_DESKTOP_APP, aiHubSection } from "@momo/core/features/ai/aiHubModel";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Card } from "@/design/ui/card";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { openGetApp } from "@/features/getApp/getAppStore";
import { useWorkHosts } from "@/features/settings/workHostsQuery";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { IS_TAURI } from "@/lib/env";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { MyPersonalKeysSection } from "../MyPersonalKeysSection";
import { HarnessCard } from "./HarnessCard";
import { InstallOnlyToolCard } from "./InstallOnlyToolCard";
import { harnessSessions, type HarnessSessionStore } from "./harnessSessionStore";
import { createPersonalAgentPort, type PersonalAgentPort } from "./personalAgentPort";
import type { PersonalRead } from "./PersonalAgentRow";
import { useLocalToolsWatch } from "./useLocalToolsWatch";

/**
 * AI 허브 › 내 도구 (ADR-0198 D3, #3568). 하네스(내 구독 CLI)는 멤버가 아니라 도구다. 카드
 * 하나가 로그인 상태(공식 CLI 종료 코드)와 호스트 상태(서버 `online`)를 함께 말한다.
 * 테스트가 보관소·포트를 바꿔 끼울 수 있게 props로 받는다.
 */
export function MyToolsPane({
  sessions = harnessSessions,
  port: portOverride,
}: {
  sessions?: HarnessSessionStore;
  port?: PersonalAgentPort;
}) {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const client = useQueryClient();
  const desktop = IS_TAURI;
  const watch = useLocalToolsWatch({ enabled: desktop });
  const hosts = useWorkHosts(workspaceId);
  const snapshot = useSyncExternalStore(sessions.subscribe, sessions.getSnapshot, sessions.getSnapshot);
  const port = portOverride ?? createPersonalAgentPort(workspaceId);
  const personalKey = ["ai", "personal-agents", workspaceId] as const;
  const personal = useQuery({
    queryKey: personalKey,
    queryFn: () => port.list(),
    staleTime: 15_000,
    retry: false,
  });
  const reload = useCallback(() => {
    void client.invalidateQueries({ queryKey: personalKey });
    // 켜고 끄는 것은 멤버의 상태를 바꾼다: 끄면 서버 명부(활성 멤버만)에서 빠진다. 사이드바의 DM 이름은 그 명부를
    // 읽으므로 같이 다시 읽지 않으면 끈 에이전트가 앱을 다시 시작하기 전까지 이름 그대로 목록에 남았다(#4252).
    void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId]);

  const host = myHostView(
    hosts.isPending
      ? { state: "loading" }
      : hosts.isError
        ? { state: "error" }
        : { state: "ok", hosts: hosts.data ?? [] },
    session.member.id
  );

  // 화면의 주 단추는 지금 해야 할 한 가지다(시안 10 H8): 로그인이 필요한 맨 앞 도구의 「로그인」 하나.
  // 다 연결돼 있으면 주 단추가 없다. 판정은 카드와 같은 코어 함수(알약 기준, 진행 중인 로그인 · 끊기 없음)다.
  const primaryHarness = desktop
    ? (LOCAL_HARNESS_IDS.find((harness) => {
        const view = harnessLoginView({ pill: watch.pill(harness), login: null, disconnect: { phase: "idle" } });
        return view === "reauth" || view === "disconnected" || view === "unknown";
      }) ?? null)
    : null;

  const personalRead = (): PersonalRead => {
    if (personal.isPending) return "loading";
    if (personal.isError) return "error";
    return personal.data.state;
  };

  const defaultsTitleId = "my-tools-defaults-title";
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="ai-tools-pane" data-desktop={desktop ? "" : undefined}>
      {/* 「나만」 띠 하나(시안 10 H8): 탭 줄의 사람 아이콘 · 이 띠가 같은 말을 한다. 면은 에이전트 뜻의 옅은 면이다. */}
      <InlineBanner
        variant="band"
        tone="neutral"
        icon={<User aria-hidden="true" className="text-agent" />}
        message={formatMessage("myTools.onlyMe.band")}
        className="bg-agent-soft"
        testId="my-tools-only-me"
      />
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3" data-testid="ai-hub-pane-accounts">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="sr-only">{formatMessage(TOOLS_KEYS.title)}</h2>
          <p className="max-w-2xl break-keep text-label text-ink-muted">
            {formatMessage(desktop ? TOOLS_KEYS.desktopSubtitle : TOOLS_KEYS.webSubtitle)}
          </p>
          {desktop && (
            <p className="max-w-2xl break-keep text-meta text-ink-muted" data-testid="ai-accounts-login-not-stored">
              {formatMessage(TOOLS_KEYS.loginNotStored)}
            </p>
          )}
          {desktop && (
            <p
              className="max-w-2xl break-keep text-meta text-ink-muted"
              role="status"
              aria-live="polite"
              data-testid="my-tools-scan-status"
              data-scan-state={watch.scanState}
            >
              {formatMessage(
                myToolsScanStatusKey({
                  scanning: watch.scanning,
                  hasProbes: watch.probes !== null,
                  rescanned: watch.rescanned,
                }),
                { count: LOCAL_TOOL_IDS.length }
              )}
            </p>
          )}
        </div>
        {desktop && (
          <div className="shrink-0">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="tap-target"
              busy={watch.scanning}
              onClick={watch.rescanAll}
              data-testid="my-tools-rescan"
            >
              {!watch.scanning && <RefreshCw className="size-3 shrink-0" aria-hidden="true" />}
              {formatMessage(
                watch.scanning ? MY_TOOLS_RESCAN_KEYS.scanning : MY_TOOLS_RESCAN_KEYS.button
              )}
            </Button>
          </div>
        )}
      </div>

      {/* 브라우저(시안 10 H8 웹): 막다른 길이 아니게 「데스크탑 앱 받기」가 이 화면의 주 단추다. 도구 카드는 보기만 한다. */}
      {!desktop && (
        <div className="flex min-w-0 flex-col gap-3" data-testid="ai-accounts-web-notice">
          <InlineBanner
            variant="band"
            tone="neutral"
            message={formatMessage("myTools.web.loginBand")}
            testId="my-tools-web-band"
          />
          <ButtonRow>
            <Button
              type="button"
              size="sm"
              className="tap-target"
              onClick={(event) => openGetApp(event.currentTarget)}
              data-testid="ai-accounts-get-app"
            >
              {formatMessage(TOOLS_KEYS.webGetApp)}
            </Button>
            <Button asChild size="sm" variant="ghost" className="tap-target">
              <a href={AI_HUB_DESKTOP_APP.openUrl} data-testid="ai-accounts-open-app">
                {formatMessage(TOOLS_KEYS.webOpenApp)}
              </a>
            </Button>
          </ButtonRow>
        </div>
      )}

      {/* 두 칸 격자의 도구 카드(시안 10 H8 · H9: 좁은 창에서는 한 칸). 찾는 도구 넷과 그 동작은 그대로다. */}
      <ul
        className="grid min-w-0 grid-cols-1 gap-4 @2xl:grid-cols-2"
        aria-label={formatMessage(TOOLS_KEYS.title)}
        data-testid="tool-cards"
      >
        {LOCAL_HARNESS_IDS.map((harness) => {
          const wire = PERSONAL_HARNESS_WIRE[harness];
          const agent =
            personal.data?.state === "ok" ? (personal.data.agents.find((a) => a.harness === wire) ?? null) : null;
          return (
            <li key={harness} className="flex min-w-0">
              <HarnessCard
                harness={harness}
                desktop={desktop}
                pill={watch.pill(harness)}
                host={host}
                sessions={sessions}
                sessionsVersion={snapshot.version}
                onRecheck={watch.recheck}
                onRetryHost={() => void hosts.refetch()}
                personal={{ read: personalRead(), agent, port, onChanged: reload, offline }}
                primaryAction={primaryHarness === harness}
              />
            </li>
          );
        })}
        {INSTALL_ONLY_TOOL_IDS.map((tool) => (
          <li key={tool} className="flex min-w-0">
            <InstallOnlyToolCard
              tool={tool}
              desktop={desktop}
              probe={watch.probeOf(tool)}
              scanning={watch.scanning}
            />
          </li>
        ))}
      </ul>

      <MyPersonalKeysSection offline={offline} />

      {/* 「내 기본값 셋」 줄: 「모델과 키」의 「나만」 묶음으로 간다(시안 10 H8). */}
      <Card
        role="group"
        aria-labelledby={defaultsTitleId}
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-card py-2"
        data-testid="my-tools-defaults"
      >
        <span
          aria-hidden="true"
          className="flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-agent-soft text-agent [&_svg]:size-4"
        >
          <SlidersHorizontal />
        </span>
        <div className="flex min-w-0 flex-1 basis-pane-sm flex-col">
          <h3 id={defaultsTitleId} className="break-keep text-label font-semibold text-ink">
            {formatMessage("myTools.defaults.title")}
          </h3>
          <p className="break-keep text-meta text-ink-muted">{formatMessage("myTools.defaults.detail")}</p>
        </div>
        <Button asChild variant="ghost" size="sm" className="ms-auto tap-target">
          <Link
            to={aiHubSection("teamKeys").path}
            aria-label={formatMessage("aiHub.overview.openSection", { title: formatMessage("myTools.defaults.title") })}
            data-testid="my-tools-defaults-open"
          >
            {formatMessage("aiHub.overview.open")}
            <ChevronRight aria-hidden="true" />
          </Link>
        </Button>
      </Card>
    </div>
  );
}
