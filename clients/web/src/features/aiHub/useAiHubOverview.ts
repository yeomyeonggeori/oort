import { useQueryClient } from "@tanstack/react-query";
import { keyAttentionCard, keyAttentionQuery } from "@momo/core/features/inbox/keyAttention";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { projectAgentRosterView } from "@momo/core/features/ai/agentRosterView";
import { agentMembers } from "@momo/core/features/agents/hubModel";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import {
  filterVisibleSubscriptions,
  isChannelScopedSubscription,
  listEventSubscriptions,
  type EventSubscription,
  type SelectableChannel,
} from "@momo/core/features/settings/eventSubscriptions";
import { isOperatorDenied } from "@momo/core/features/settings/model";
import {
  isSurfaceProvided,
  serverSaysAbsent,
} from "@momo/core/features/capabilities/serverSurfaces";
import { ApiError, getRosterMeta, listPlugins, type RosterMember } from "@momo/core/lib/api";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { MemoryNotice } from "@momo/core/features/memory/model";
import { useSession } from "@/app/session";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useMemoryNotice } from "@/features/memory/useMemory";
import { webhookListQuery } from "@/features/settings/webhookCredentialScope";
import { useOffline } from "@/features/common/useOffline";
import { cohostedStatusQuery, HermesReadFailed } from "@/features/settings/cohostedReads";
import { useSubscriptionChannels } from "@/features/settings/useSubscriptionChannels";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  READ_ABSENT,
  READ_LOADING,
  accountsCard,
  activeAgentsList,
  agentsCard,
  externalAgentCount,
  externalCard,
  loginNudge,
  memoryCard,
  teamKeysCard,
  type AccountsInput,
  type AppsRead,
  type ExternalInput,
  type HubCardView,
  type MemoryCardRead,
  type Read,
} from "./aiHubOverviewModel";
import { useOverviewToolsInput } from "./useOverviewTools";

/** react-query 결과에서 이 파일이 읽는 칸. */
interface ReadableQuery<T> {
  isPending: boolean;
  isFetching?: boolean;
  isPaused?: boolean;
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
 * 외부로 보내는 알림 개수 읽기(ADR-0233 D4 / #7470).
 *
 * 채널 범위 구독이 있으면 현재 공간의 접근 가능한 채널 목록이 확인된 뒤에만
 * 가시 구독을 필터링해 센다. 채널 목록을 읽는 중이면 loading, 실패하면 error로
 * 접어 미확인 비공개 채널 구독이 개수에 새지 않게 한다.
 */
export function toOutgoingSubscriptionsRead(
  events: ReadableQuery<EventSubscription[]>,
  channels: ReadableQuery<readonly SelectableChannel[]>,
  memberId?: string
): Read<number> {
  if (events.isPending) return READ_LOADING;
  if (events.isError || events.data === undefined) {
    return isOperatorDenied(events.error) ? { state: "denied" } : { state: "error" };
  }
  const hasChannelScoped = events.data.some(isChannelScopedSubscription);
  if (hasChannelScoped) {
    if (channels.isPending || channels.isFetching || channels.isPaused) return READ_LOADING;
    if (channels.isError || channels.data === undefined) {
      return { state: "error" };
    }
  }
  const channelsConfirmed =
    !channels.isPending &&
    !channels.isFetching &&
    !channels.isPaused &&
    !channels.isError &&
    Array.isArray(channels.data);
  const visible = filterVisibleSubscriptions(
    events.data,
    channels.data ?? [],
    channelsConfirmed,
    memberId
  );
  return { state: "ok", value: visible.filter((row) => row.enabled).length };
}

/**
 * 외부 연결 네 줄의 개수 읽기. 개요 카드와 외부 연결 구획이 같은 값을 보도록 한 곳에서 센다.
 * `hosted`는 에이전트 카드도 쓰므로 함께 돌려준다.
 */
export function useExternalReads() {
  const { workspaceId, session } = useSession();
  const memberId = session?.member.id;
  const hosted = useGuardedCachedQuery(hostedListQuery(workspaceId));
  const webhooks = useGuardedCachedQuery(webhookListQuery(workspaceId));
  const events = useGuardedCachedQuery({
    queryKey: ["settings", "event-subscriptions", workspaceId],
    queryFn: () => listEventSubscriptions(workspaceId),
    retry: false,
  });
  const offline = useOffline();
  const needsChannels =
    Array.isArray(events.data) && events.data.some(isChannelScopedSubscription);
  const channels = useSubscriptionChannels(workspaceId, offline, needsChannels);
  const apps = useAppsRead();
  const input: ExternalInput = {
    apps,
    incoming: toRead(webhooks, (rows) => rows.filter((row) => row.status === "active").length),
    outgoing: toOutgoingSubscriptionsRead(events, channels, memberId),
    externalAgents: toRead(hosted, externalAgentCount),
  };
  // 호스티드 봇 초대 줄의 개수: 같은 호스티드 연결 목록에서 센다(403이면 다른 칩과 같은 안내).
  const hostedBots: Read<number> = toRead(hosted, externalAgentCount);
  return { input, hosted, hostedBots };
}

export interface AiHubOverview {
  /** 시안 10 H2: 격자에 세우는 구획 카드(에이전트 · 모델과 키 · 외부 연결 · 기억(서버 제공 시)). */
  gridCards: HubCardView[];
  /** 격자 아래 한 줄로 따로 서는 「내 도구」 카드. */
  accounts: HubCardView;
  /** 전체 카드 목록(에이전트 · 모델과 키 · 외부 연결 · 기억(서버 제공 시) · 내 도구). */
  cards: HubCardView[];
  /** 비운영자(또는 Hermes 미선언) 머리 카드에 보이는 활동 중인 에이전트. 이름만 보인다(키 · 모델 이름 0). */
  activeAgents: readonly RosterMember[];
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
  // 머리 카드가 앞의 답을 그대로 들고 있으므로 여기서도 놓지 않는다: 놓으면 카드 옆에 멤버 머리가 함께 선다(#8182).
  const cohosted = useGuardedCachedQuery({ ...cohostedStatusQuery(workspaceId), keepPrevious: true });
  const providerLink = useGuardedCachedQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
  });
  const keys = useGuardedCachedQuery(keyAttentionQuery(useQueryClient(), providerLink.isSuccess));
  const keyProblem = keys.data ? (keyAttentionCard(formatMessage, keys.data)?.title ?? null) : null;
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
      toRead(providerLink, (link) => ({ configured: link.configured, format: link.format ?? null, problem: keyProblem })),
      formatMessage
    );
    const external = externalCard(externalInput, formatMessage);
    const memory = memoryCard(toMemoryRead(memoryProvided, memoryNotice), formatMessage);
    const accounts = accountsCard(accountsInput, formatMessage);
    const gridCards = [agents, teamKeys, external, ...(memory ? [memory] : [])];
    const cards = [...gridCards, accounts];
    const activeAgents = projected !== null ? activeAgentsList(projected.agents) : [];
    // 답이 없었던 것만으로는 이 사람이 운영자인지 모른다. 머리 카드(`CohostedAgentCard`)와 같은 판정이다(#8182).
    const stranger =
      cohosted.error instanceof HermesReadFailed && cohosted.error.kind === "unreachable" && !providerLink.isSuccess;
    const hasCohostedHero = (cohosted.isError && !stranger) || cohosted.data?.kind === "ready";
    const showMemberHero = !cohosted.isPending && !hasCohostedHero;
    return {
      gridCards,
      accounts,
      cards,
      activeAgents,
      showMemberHero,
      nudge: loginNudge(accountsInput),
    };
  }
}
