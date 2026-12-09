import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { TOOLS_KEYS, PERSONAL_HARNESS_WIRE, myHostView } from "@momo/core/features/ai/harnessCard";
import { MY_TOOLS_RESCAN_KEYS, myToolsScanStatusKey } from "@momo/core/features/ai/localTools";
import {
  INSTALL_ONLY_TOOL_IDS,
  LOCAL_HARNESS_IDS,
} from "@momo/core/features/hostedAgents/detect";
import { AI_HUB_DESKTOP_APP } from "@momo/core/features/ai/aiHubModel";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { useOffline } from "@/features/common/useOffline";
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

  const personalRead = (): PersonalRead => {
    if (personal.isPending) return "loading";
    if (personal.isError) return "error";
    return personal.data.state === "forbidden" ? "unavailable" : personal.data.state;
  };

  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="ai-tools-pane" data-desktop={desktop ? "" : undefined}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3" data-testid="ai-hub-pane-accounts">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-display font-bold text-ink">{formatMessage(TOOLS_KEYS.title)}</h2>
          <p className="max-w-2xl break-keep text-body text-ink-muted">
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
                })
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

      {!desktop && (
        <div className="flex flex-wrap items-center gap-2" data-testid="ai-accounts-web-notice">
          <Button asChild size="sm" className="tap-target">
            <a href={AI_HUB_DESKTOP_APP.downloadUrl} target="_blank" rel="noreferrer" data-testid="ai-accounts-get-app">
              {formatMessage(TOOLS_KEYS.webGetApp)}
            </a>
          </Button>
          <Button asChild size="sm" variant="ghost" className="tap-target">
            <a href={AI_HUB_DESKTOP_APP.openUrl} data-testid="ai-accounts-open-app">
              {formatMessage(TOOLS_KEYS.webOpenApp)}
            </a>
          </Button>
        </div>
      )}

      <ul
        className="flex min-w-0 flex-col gap-3"
        aria-label={formatMessage(TOOLS_KEYS.title)}
        data-testid="tool-cards"
      >
        {LOCAL_HARNESS_IDS.map((harness) => {
          const wire = PERSONAL_HARNESS_WIRE[harness];
          const agent =
            personal.data?.state === "ok" ? (personal.data.agents.find((a) => a.harness === wire) ?? null) : null;
          return (
            <li key={harness} className="min-w-0">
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
              />
            </li>
          );
        })}
        {INSTALL_ONLY_TOOL_IDS.map((tool) => (
          <li key={tool} className="min-w-0">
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
    </div>
  );
}
