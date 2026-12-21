import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { projectAgentRosterView } from "@momo/core/features/ai/agentRosterView";
import { agentMembers } from "@momo/core/features/agents/hubModel";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import { fetchCohostedStatus } from "@momo/core/features/settings/cohostedAgent";
import { listEventSubscriptions } from "@momo/core/features/settings/eventSubscriptions";
import { isOperatorDenied } from "@momo/core/features/settings/model";
import {
  isSurfaceProvided,
  serverSaysAbsent,
} from "@momo/core/features/capabilities/serverSurfaces";
import { ApiError, getRosterMeta, listPlugins } from "@momo/core/lib/api";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { useSession } from "@/app/session";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useMemoryNotice } from "@/features/memory/useMemory";
import { webhookListQuery } from "@/features/settings/webhookCredentialScope";
import { useInstallationOperatorGate } from "@/features/settings/installationStatusScope";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  READ_ABSENT,
  READ_LOADING,
  accountsCard,
  agentsCard,
  externalAgentCount,
  externalCard,
  loginNudge,
  memoryCard,
  respondingAgentsList,
  teamKeysCard,
  type AccountsInput,
  type AppsRead,
  type ExternalInput,
  type HubCardView,
  type MemoryCardRead,
  type Read,
  type RespondingAgentItem,
} from "./aiHubOverviewModel";
import { useOverviewToolsInput } from "./useOverviewTools";

/** react-query 결과에서 이 파일이 읽는 칸. */
interface ReadableQuery<T> {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: T | undefined;
}

/** react-query 결과를 「읽었다 / 못 읽었다 / 권한이 없다」로 접는다. */
function toRead<T, U>(query: ReadableQuery<T>, pick: (data: T) => U): Read<U> {
  if (query.isPending) return READ_LOADING;
  if (query.isError || query.data === undefined) {
    return isOperatorDenied(query.error) ? { state: "denied" } : { state: "error" };
  }
  return { state: "ok", value: pick(query.data) };
}

/**
 * 「앱」 줄의 개수. 이 서버가 앱 목록을 싣지 않으면(정적 판정이 거짓이거나 서버가 404·405·501로
 * 답하면) 읽기 자체가 없다: 못 읽은 것이 아니라 줄이 서지 않는 서버다(`READ_ABSENT`).
 * 정적 판정과 런타임 폴딩, 두 겹 모두 같은 결론이다(`serverSurfaces.ts` 상단).
 */
function toAppsRead(
  provided: boolean,
  query: ReadableQuery<Awaited<ReturnType<typeof listPlugins>>>
): AppsRead {
  if (!provided || serverSaysAbsent(query.error)) return READ_ABSENT;
  return toRead(query, (catalog) => catalog.plugins.filter((p) => p.installed).length);
}

/**
 * 「기억」 개요 카드의 읽기. 서버가 팀 기억을 싣지 않으면(정적 판정이 거짓이거나
 * 404 · 405 · 501로 답하면) 카드를 접는다(`READ_ABSENT`).
 */
function toMemoryRead(provided: boolean, query: ReadableQuery<MemoryNotice>): MemoryCardRead {
  if (!provided || serverSaysAbsent(query.error)) return READ_ABSENT;
  if (query.isPending) return READ_LOADING;
  if (query.isError || query.data === undefined) {
    return query.error instanceof ApiError && query.error.status === 403
      ? { state: "denied" }
      : { state: "error" };
  }
  return { state: "ok", value: query.data };
}

/**
 * 「앱」 줄 하나만 읽는다. 외부 연결의 앱 상세 머리가 서버 사정(앱 목록이 없다)을 알아야 해서
 * 따로 뗐다: 머리말이 「확인해요」라고 하는 바로 아래에서 본문이 「보여주지 못해요」라고 하면 화면이
 * 스스로를 반박한다. 같은 쿼리 키라 `useExternalReads`와 앱 구획 본문이 한 번만 요청한다.
 */
export function useAppsRead(): AppsRead {
  const { workspaceId } = useSession();
  const appsProvided = isSurfaceProvided("plugins");
  const plugins = useGuardedCachedQuery({
    queryKey: ["plugins", workspaceId.toLowerCase()],
    queryFn: () => listPlugins(workspaceId),
    retry: false,
    // 정적 판정이 거짓이면 요청을 한 번도 보내지 않는다(`serverSurfaces.ts` 두 겹의 (a)).
    enabled: appsProvided,
  });
  return toAppsRead(appsProvided, plugins);
}

/**
 * 외부 연결 네 줄의 개수 읽기. 개요 카드와 외부 연결 구획이 같은 값을 보도록 한 곳에서 센다.
 * `hosted`는 에이전트 카드도 쓰므로 함께 돌려준다.
 */
export function useExternalReads(options?: { checkInstallationOperator?: boolean }) {
  const { workspaceId } = useSession();
  const hosted = useGuardedCachedQuery(hostedListQuery(workspaceId));
  const webhooks = useGuardedCachedQuery(webhookListQuery(workspaceId));
  const events = useGuardedCachedQuery({
    queryKey: ["settings", "event-subscriptions", workspaceId],
    queryFn: () => listEventSubscriptions(workspaceId),
    retry: false,
  });
  const apps = useAppsRead();
  // AI 개요(/ai)는 서버 상태 입구를 그리지 않으므로 불필요한 설치 운영자 조회를 보내지 않는다.
  const operatorGate = useInstallationOperatorGate(options?.checkInstallationOperator === true);
  const input: ExternalInput = {
    apps,
    incoming: toRead(webhooks, (rows) => rows.filter((row) => row.status === "active").length),
    outgoing: toRead(events, (rows) => rows.filter((row) => row.enabled).length),
    externalAgents: toRead(hosted, externalAgentCount),
  };
  // 호스티드 봇 초대 줄의 개수: 같은 호스티드 연결 목록에서 센다(403이면 다른 칩과 같은 안내).
  const hostedBots: Read<number> = toRead(hosted, externalAgentCount);
  return { input, hosted, hostedBots, operatorAllowed: operatorGate.state === "allowed" };
}

export interface AiHubOverview {
  /** 시안 10 H2: 격자에 세우는 구획 카드(에이전트 · 모델과 키 · 외부 연결 · 기억(서버 제공 시)). */
  gridCards: HubCardView[];
  /** 격자 아래 한 줄로 따로 서는 「내 도구」 카드. */
  accounts: HubCardView;
  /** 전체 카드 목록(에이전트 · 모델과 키 · 외부 연결 · 기억(서버 제공 시) · 내 도구). */
  cards: HubCardView[];
  /** 비운영자(또는 Hermes 미선언) 머리 카드에 보이는 답하는 에이전트 목록(키·모델 이름 0). */
  answeringAgents: RespondingAgentItem[];
  /** 답하는 에이전트 수(명부를 읽었을 때만, 아니면 null). */
  answeringCount: number | null;
  /** 같은 서버 Hermes 카드가 운영자 머리 카드로 서 있는지(서면 비운영자 머리 카드를 겹쳐 그리지 않는다). */
  showMemberHero: boolean;
  nudge: boolean;
}

/**
 * 허브 개요가 쓰는 읽기. 설정의 각 구획이 이미 쓰는 쿼리 키·함수를 그대로 쓴다
 * (같은 캐시를 공유하므로 허브에서 본 값과 구획에서 본 값이 갈라지지 않는다).
 */
export function useAiHubOverview(): AiHubOverview {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const directory = useDirectory(workspaceId);
  const cohosted = useGuardedCachedQuery({
    queryKey: ["cohosted-agent", workspaceId],
    queryFn: () => fetchCohostedStatus(workspaceId),
    retry: false,
  });
  const providerLink = useGuardedCachedQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
  });
  const memoryProvided = isSurfaceProvided("teamMemory");
  const memoryNotice = useMemoryNotice(workspaceId, memoryProvided);
  const { input: externalInput, hosted } = useExternalReads();
  const accountsInput: AccountsInput = useOverviewToolsInput();

  {
    const members = directory.isError ? [] : (directory.directory?.members ?? []);
    const rosterForbidden = directory.error instanceof ApiError && directory.error.status === 403;
    const roster: Read<ReturnType<typeof agentMembers>> = directory.isPending
      ? READ_LOADING
      : directory.isError
        ? rosterForbidden
          ? { state: "denied" }
          : { state: "error" }
        : { state: "ok", value: agentMembers(members) };
    const viewerRole = directory.isError
      ? undefined
      : memberFor(directory.directory, session.member.id)?.role;
    const serverMeta = directory.isError ? undefined : getRosterMeta(directory.data);
    const connections = toRead(hosted, (rows) => rows);
    const projected =
      roster.state === "ok"
        ? projectAgentRosterView({
            members: roster.value,
            workspaceId,
            viewerHumanId: session.member.id,
            viewerRole,
            connections: connections.state === "ok" ? connections.value : null,
            serverMeta,
          })
        : null;
    const agents = agentsCard(
      {
        roster,
        connections,
        workspaceId,
        viewerHumanId: session.member.id,
        viewerRole,
        serverMeta,
        projected,
      },
      formatMessage
    );
    const teamKeys = teamKeysCard(
      toRead(providerLink, (link) => ({ configured: link.configured, format: link.format ?? null })),
      formatMessage
    );
    const external = externalCard(externalInput, formatMessage);
    const memory = memoryCard(toMemoryRead(memoryProvided, memoryNotice), formatMessage);
    const accounts = accountsCard(accountsInput, formatMessage);
    const gridCards = [agents, teamKeys, external, ...(memory ? [memory] : [])];
    const cards = [...gridCards, accounts];
    const answeringAgents =
      projected !== null
        ? respondingAgentsList({
            agents: projected.agents,
            connections,
            viewerHumanId: session.member.id,
            formatMessage,
          })
        : [];
    const answeringCount = projected !== null ? projected.overview.totalCount : null;
    const hasCohostedHero =
      cohosted.isError || cohosted.data?.kind === "ready" || cohosted.data?.kind === "unknown";
    const showMemberHero = !cohosted.isPending && !hasCohostedHero;
    return {
      gridCards,
      accounts,
      cards,
      answeringAgents,
      answeringCount,
      showMemberHero,
      nudge: loginNudge(accountsInput),
    };
  }
}
