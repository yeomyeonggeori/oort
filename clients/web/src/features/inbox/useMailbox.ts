import { useGuardedCachedQuery, useGuardedInfiniteQuery } from "@/lib/useGuardedCachedQuery";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useQueries,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import {
  ApiError,
  fetchInbox,
  fetchMessages,
  isInboxAbsent,
  markFollowedThreadsRead,
  markInboxItemRead,
  markInboxReadAll,
  fetchThreadReplies,
  threadRollup,
  uuidEq,
  type Message,
  type ReadState,
} from "@momo/core/lib/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { apiBase } from "@momo/core/runtime/host";
import {
  agentTeamMemoryGrantQueryKey,
  agentTeamMemoryGrantsQueryKey,
  revokeAgentTeamMemory,
} from "@momo/core/features/memory/agentGrantsApi";
import { replaceListedGrant } from "@momo/core/features/memory/agentGrantPage";
import type { AgentGrantList, AgentTeamMemoryGrant } from "@momo/core/features/memory/agentGrantsModel";
import {
  filterAccessibleSignalItems,
  pruneInaccessibleSignalsFromPage,
  type ServerInboxSignalItem,
} from "@momo/core/features/inbox/signalInbox";
import type {
  InboxServerFilter,
  ServerInboxPage,
  ServerMentionRenotify,
  TeamMemoryAdminNotice,
} from "@momo/core/features/inbox/serverInbox";
import {
  evaluateMentionRenotifyVisibility,
  excludeRenotifiedEntry,
  isRenotifyVisibleInFilter,
  type RenotifyListExclusion,
} from "@momo/core/features/timeline/mentionRenotify";
import { agentTalkIds, foldAgentTalks, foldWantsNextPage } from "@momo/core/features/inbox/agentTalks";
import { mailboxSource } from "@momo/core/features/inbox/source";
import { actorToken, relativeLabel } from "@momo/core/features/inbox/model";
import { idKey } from "@momo/core/features/workspace/directory";
import {
  composeMailbox,
  dmEntry,
  isServerItemUnread,
  isUnreadSeq,
  mailboxFilterHasTasks,
  mentionEntry,
  orderMailbox,
  serverEntry,
  taskEntry,
  threadEntry,
  type MailboxEntry,
  type MailboxFilter,
} from "@momo/core/features/inbox/mailbox";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { advertiseReadState } from "@/features/chat/advertiseReadState";
import {
  applyFollowedThreadShareToCache,
  applyReadStateToCache,
  useChannels,
  useReadStates,
} from "@/features/workspace/useWorkspace";
import {
  useFeedContext,
  useMentionMessages,
  useNeedsAction,
  type Feed,
} from "./useInbox";

// =============================================================================
// 인박스 목록의 원천 (#3663 → #3684, ADR-0199). 원천이 둘이고 화면은 같은 `Mailbox`만 본다.
//
//   서버 투영   `GET /inbox`: 서버가 기억하는 답글·멘션·스레드·DM, 읽은 것도 30일.
//               필터와 커서(더 보기)는 서버가 한다. 항목 읽음은 `PUT …/read`.
//   구 서버     `GET /inbox`가 404인 서버(v0.1.20 이하)는 아래 `useComposedMailbox`가
//               이미 있는 읽기 계약을 클라이언트에서 모은다(DM 최근 페이지, 멘션 수 뒤의
//               메시지, 안 읽은 채널의 내 글 롤업). 읽은 멘션은 못 보여 주는 한계가 있다.
//
// 어느 쪽인지는 **한 번만** 판별해 세션 동안 캐시한다(`inbox-surface` 쿼리, staleTime
// 무한). 404만 「없는 서버」다. 5xx·네트워크 오류는 장애로 보여 주고 후퇴하지 않는다.
// 처리할 일(승인)은 서버 투영에 저장되지 않으므로(D2) 어느 경로에서나 대기 중 승인을
// 따로 합친다. 서버 응답의 `approvalsPending`은 쓰지 않는다: 같은 사실을 결정
// 컨트롤이 붙은 `FeedItem`으로 이미 읽고 있다.
//
// 팬아웃은 상한이 있다(구 서버 경로). 채널이 많은 워크스페이스에서 인박스를 연 순간
// 수백 요청이 나가는 것은 기능이 아니라 사고다. 잘렸는지는 `capped`로 화면에 말한다.
//
// ## 점은 항목 읽음과 채널 읽음 위치를 합쳐 정한다 (#5345, #5331의 웹 판)
//
// 서버는 채널 읽음 위치가 전진하는 트랜잭션에서 그 채널의 `seq <= 위치` 항목을 읽음으로 채운다(D3). 그런데 그 일은 서버
// 안에서 끝나서 이미 받아 둔 목록은 그 전의 스냅샷으로 남고, 위치에 의한 자동 읽음은 인박스 이벤트를 내지 않는다.
// 웹의 다시 읽는 길은 이벤트(`inbox_item.*`), 항목 읽음 직후, 마운트 때 낡았을 때(`STALE_MS`) 뿐이라 — 사이드바의 예약 훅이
// 같은 개인 채널을 앱이 사는 동안 쥐고 있어 받은함이 다시 마운트되어도 재구독 신호(`onResync`)가 오지 않는다 — 대화를
// 읽고 15초 안에 돌아오거나 다른 기기가 대화를 읽으면 같은 대화의 다른 항목이 점을 단 채 남았다.
//
// 그래서 규칙은 코어 `isServerItemUnread` 한 곳이다(폰과 같다): 항목의 `readAt`이 비었고 **그 채널의 읽음 위치(read-state
// 투영)가 항목의 `seq`를 지나지 않았을 때만** 안 읽음이다. 읽음 위치 투영은 이미 사이드바가 들고 있고(`useReadStates`)
// 위치를 보낼 때마다 바로, 그 밖에는 30초마다 다시 읽힌다. 점을 켜는 방향은 없다.
// 목록이 낡았다는 것을 알아챈 순간(`readAt`은 비었는데 위치가 지났다)에는 서버의 `readAt`·`unreadCount`를 되찾으려고 목록을
// 한 번 다시 읽는다(`useStaleListReread`).
// =============================================================================

const DM_CHANNEL_CAP = 30;
const DM_PAGE = 20;
const THREAD_CHANNEL_CAP = 12;
const THREAD_PAGE = 50;
const THREAD_ROOT_CAP = 10;
const STALE_MS = 15_000;
/** 메뉴 막대 「모두 읽음 처리」가 한 번에 보내는 요청 수(`markChannelsRead`). */
const READ_ALL_CONCURRENCY = 4;
/**
 * 「모두 읽음 처리」가 스레드 읽음 길(`POST …/threads/read-all`)을 부르는 횟수 상한. 한 번에 서버가 100개까지 옮기고
 * 「더 있음」을 주므로, 상한 안에서 끝날 때까지 되부른다(서버는 분당 60번 예산).
 */
const THREAD_READ_ALL_MAX_CALLS = 10;

/** `probing`: 아직 어느 서버인지 모른다. `server`: 투영 API. `composed`: 구 서버 후퇴. */
export type MailboxSource = "probing" | "server" | "composed";

/** 받은편지함 맨 위 「다시 알림」 한 건 (A2 #7509 · 시안 R3). */
export interface MentionRenotifyMailboxView {
  renotify: ServerMentionRenotify;
  entry: MailboxEntry;
}

export interface Mailbox {
  source: MailboxSource;
  entries: MailboxEntry[];
  /** 서버 투영 첫 페이지의 최신 유효 재알림 1건(필터·만료·읽음·접근 상실 반영). 수에는 더하지 않는다. */
  mentionRenotify?: MentionRenotifyMailboxView | null;
  /**
   * 상단 묶음 중복 제거 또는 연결 끊김·권한 확인 실패·채널 접근 상실로 비노출된 재알림 제외 대상.
   * 선택 스냅샷이 접근 상실·비노출 항목을 목록·상세에 되살리지 않도록 함께 쓴다(High 2).
   */
  mentionRenotifyExclusion?: RenotifyListExclusion | null;
  /** 재허용 전까지 유지해야 하는 확인된 접근 상실 채널 ID 집합(소문자 `idKey`). */
  suppressedChannelIds?: ReadonlySet<string>;
  /**
   * 최신 채널 목록이 불러와진 경우 현재 접근 가능한 채널 ID 집합(소문자 `idKey`).
   * 채널 목록이 아직 없거나 오류·계정 전환 중이면 `null`.
   * 선택한 미리보기가 목록 갱신 순서와 무관하게 접근 상실 채널에 속하는지 대조하는 데 쓴다(High 2).
   */
  accessibleChannelIds?: ReadonlySet<string> | null;
  /** 최신 채널 목록 접근 확인이 완료되었는가(재조회 대기·실패·오프라인이면 `false`). */
  channelsAccessVerified?: boolean;
  /** 서버 경로: 담당 사람에게 올라온 처리할 신호 항목(#7471). 구 서버에서는 빈 배열. */
  signalItems?: ServerInboxSignalItem[];
  /** 서버 경로 첫 페이지의 팀 기억 관리자 알림(#7381 · #7412). 구 서버·비어 있으면 `[]`. */
  teamMemoryNotices?: TeamMemoryAdminNotice[];
  /** 서버 경로: 보이는 안 읽음 전체 수(필터 무관, 서버 상한 1000). */
  serverUnreadCount: number | null;
  /** 서버 경로: 다음 쪽이 있는가. */
  hasMore: boolean;
  isFetchingMore: boolean;
  /** 다음 쪽만 실패했다: 이미 받은 목록은 그대로다. */
  moreError: boolean;
  fetchMore: () => void;
  /**
   * 어떤 원천이 아직 첫 응답을 못 받았다. 서버 경로는 투영과 승인 원장을 함께 센다(#5092): 원장이
   * 늦는 동안 투영만 비어 있다고 「비어 있어요」가 번쩍이지 않게 하는 값이다. 원장은 승인이 섞인
   * 탭(`mailboxFilterHasTasks`)에서만 세고, 채널·디렉터리가 오는 중인 것은 세지 않는다(#5116).
   */
  isLoading: boolean;
  /**
   * 보여 줄 줄이 없을 때 「비어 있다」고 말하면 거짓이 되는 실패가 있다. 구 서버 경로는 시도한
   * 원천이 모두 실패했을 때, 서버 경로는 투영이 실패했거나 승인 원장이 실패했을 때(#5092).
   * 일부만 실패하면 있는 만큼 그린다: 화면은 이 탭에 보일 줄이 없을 때만 이 값을 읽는다. 원장의
   * 실패도 승인이 섞인 탭에서만 센다(#5116).
   */
  error: boolean;
  /**
   * 서버 경로가 답하지 못했을 때의 그 오류 객체(투영 탐지 → 목록 순). 화면이 실패의 원인 문장(오프라인 / 서버에 닿지 못함)을 정하는
   * 데 쓴다(#5242). 구 서버 경로는 원천이 여럿이라 하나로 말할 수 없어 `null`이고, 그때 이유는 「문제가 생겼어요」다.
   */
  failure: unknown;
  /** 승인 원장이 없는 서버: 「처리할 일」 칸을 장애가 아닌 미제공으로 말한다. */
  tasksAbsent: boolean;
  /**
   * 승인 원장이 답했고 이 목록의 처리할 일 줄이 그 답에서 온다(#5116). 이때 목록에 없는 승인은 더 이상
   * 결정을 기다리지 않는다 — 다른 기기에서 결정했거나 만료됐다. 원장이 아직 한 번도 답하지 않았거나
   * (로딩·실패) 미제공이거나 투영이 실패해 목록을 비운 동안은 「없음」이 답이 아니므로 `false`다.
   */
  ledgerAnswered: boolean;
  /** 상한 때문에 일부 채널을 읽지 못했다. */
  capped: boolean;
  updatedAtMs: number;
  refetch: () => void;
}

const PAGE_SIZE = 30;

/**
 * 첫 쪽 응답이 실제로 현재 마운트·세대·요청 생성(generation)에서 확인되어 `query.data.pages[0]`에
 * 반영된 결과인지 대조하기 위한 검증 표식(High 1).
 * 여러 쪽을 다시 읽을 때 TanStack Query는 모든 쪽이 끝난 뒤 한꺼번에 `query.data`를 교체하므로,
 * 요청 함수 안에서만 성공을 기록하면 둘째 쪽 대기·실패 동안 이전 `pages[0]`이 검증 통과로 잘못 읽힌다.
 */
interface InboxFirstPageVerification {
  readonly mountId: number;
  readonly filterKey: string;
  readonly epoch: number;
  readonly renotifyEpoch: number;
  readonly requestGen: number;
}

type VerifiedServerInboxPage = ServerInboxPage & {
  readonly __firstPageVerification?: InboxFirstPageVerification;
};

let nextMailboxMountId = 0;

function renotifyIdentityKey(renotify: ServerMentionRenotify | undefined): string | null {
  if (renotify === undefined) return null;
  return [
    idKey(renotify.inboxItemId),
    idKey(renotify.messageId),
    idKey(renotify.channelId),
    idKey(renotify.requesterMemberId),
    renotify.requestedAtMs,
    renotify.expiresAtMs,
  ].join("|");
}

/**
 * 같은 계정·공간·세대에서 현재 확인이 살아 있는 다른 재알림 표시 필터의 캐시된 재알림과
 * 새 응답의 재알림이 달라졌는지(사라짐 포함) 확인한다(High 1 r4).
 */
function otherFilterHasConflictingRenotify(
  client: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  currentServerFilter: InboxServerFilter,
  mountId: number,
  epoch: number,
  renotifyEpoch: number,
  nextKey: string | null
): boolean {
  const entries = client.getQueriesData<
    InfiniteData<VerifiedServerInboxPage, string | undefined>
  >({
    queryKey: ["inbox", workspaceId],
  });
  for (const [queryKey, data] of entries) {
    const otherFilter = queryKey[2];
    if (
      typeof otherFilter !== "string" ||
      otherFilter === currentServerFilter ||
      !isRenotifyVisibleInFilter(otherFilter)
    ) {
      continue;
    }
    const otherFirstPage = data?.pages?.[0];
    const otherVerify = otherFirstPage?.__firstPageVerification;
    if (
      otherVerify === undefined ||
      otherVerify.mountId !== mountId ||
      otherVerify.epoch !== epoch ||
      otherVerify.renotifyEpoch !== renotifyEpoch
    ) {
      continue;
    }
    if (renotifyIdentityKey(otherFirstPage?.mentionRenotify) !== nextKey) {
      return true;
    }
  }
  return false;
}

/**
 * 계정·공간별 확인된 접근 상실 채널 집합(소문자 `idKey`).
 * 화면을 닫았다 다시 열거나 오프라인·권한 오류가 겹쳐도 재허용이 확인될 때까지 유지한다(High 2).
 * `QueryClient`에 약참조로 묶어 계정 전환·테스트 격리 시 누수나 오염이 없다.
 */
const confirmedLostChannelsByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, Set<string>>
>();
const knownAccessibleChannelsByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, Set<string>>
>();
interface RenotifyFilterOrderState {
  /** 같은 계정·공간에서 재알림을 보여주는 필터(all·unread·mention)의 첫 쪽 요청 공유 순번. */
  seq: number;
  /** 이미 확정(정상 응답·거절·재연결 경계)된 가장 최신 재알림 표시 필터 요청 순번. */
  latestSettledSeq: number;
  /** `latestSettledSeq`가 정상 응답으로 확정한 재알림 식별 키(`undefined`면 미확정/거절). */
  latestSettledKey: string | null | undefined;
}

const lastSeenRenotifyByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, ServerMentionRenotify>
>();
const renotifyOrderByClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, RenotifyFilterOrderState>
>();

function renotifyOrderStateFor(
  client: ReturnType<typeof useQueryClient>,
  accountScope: string
): RenotifyFilterOrderState {
  let byScope = renotifyOrderByClient.get(client);
  if (!byScope) {
    byScope = new Map();
    renotifyOrderByClient.set(client, byScope);
  }
  let state = byScope.get(accountScope);
  if (!state) {
    state = { seq: 0, latestSettledSeq: 0, latestSettledKey: undefined };
    byScope.set(accountScope, state);
  }
  return state;
}

function lastRenotifyMapFor(
  client: ReturnType<typeof useQueryClient>
): Map<string, ServerMentionRenotify> {
  let map = lastSeenRenotifyByClient.get(client);
  if (!map) {
    map = new Map();
    lastSeenRenotifyByClient.set(client, map);
  }
  return map;
}

function scopedChannelSetFor(
  store: WeakMap<ReturnType<typeof useQueryClient>, Map<string, Set<string>>>,
  client: ReturnType<typeof useQueryClient>,
  accountScope: string
): Set<string> {
  let byScope = store.get(client);
  if (!byScope) {
    byScope = new Map();
    store.set(client, byScope);
  }
  let set = byScope.get(accountScope);
  if (!set) {
    set = new Set();
    byScope.set(accountScope, set);
  }
  return set;
}

function lostChannelSetFor(
  client: ReturnType<typeof useQueryClient>,
  accountScope: string
): Set<string> {
  return scopedChannelSetFor(confirmedLostChannelsByClient, client, accountScope);
}

function knownChannelSetFor(
  client: ReturnType<typeof useQueryClient>,
  accountScope: string
): Set<string> {
  return scopedChannelSetFor(knownAccessibleChannelsByClient, client, accountScope);
}

/** 서버가 센 안 읽음 수에서, 읽음 위치가 이미 지나서 점이 꺼진 낡은 항목 수를 뺀다. 수가 점보다 많이 남지 않게 한다. */
function serverUnreadOf(counted: number | undefined, staleItems: number): number | null {
  return counted === undefined ? null : Math.max(0, counted - staleItems);
}

function toServerFilter(filter: MailboxFilter | "reminders"): InboxServerFilter {
  return filter === "task" || filter === "reminders" ? "all" : filter;
}

/**
 * 이 서버에 인박스 투영이 있는가. 세션 동안 한 번만 묻는다(staleTime 무한, 재시도 없음).
 * 서버 주소가 키에 있어서 서버를 바꾸면 다시 묻는다.
 */
export function useInboxSurface() {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  return useGuardedCachedQuery({
    // A fresh probe only confirms that the API exists. It cannot authorize old pages.
    onDenied: () => {
      for (const page of client.getQueryCache().findAll({ queryKey: ["inbox", workspaceId] })) {
        page.reset();
      }
    },
    queryKey: ["inbox-surface", apiBase(), workspaceId],
    queryFn: async (): Promise<"present" | "absent"> => {
      try {
        await fetchInbox(workspaceId, { limit: 1 });
        return "present";
      } catch (error) {
        if (isInboxAbsent(error)) return "absent";
        throw error;
      }
    },
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** 개인 채널 신호(`inbox_item.*`)를 받으면 목록을 다시 조회한다. 본문은 오지 않는다. */
function useInboxRealtime(enabled: boolean) {
  const { session, workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const selfId = session.member.id;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled || !realtime?.subscribeInbox) return;
    // 재접속 때 지난 신호가 한꺼번에 재생된다: 한 번의 조회로 합친다.
    const refresh = () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        void client.invalidateQueries({ queryKey: ["inbox", workspaceId] });
      }, 250);
    };
    const off = realtime.subscribeInbox(selfId, {
      onEvent: refresh,
      onResync: refresh,
    });
    return () => {
      off();
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [enabled, realtime, selfId, workspaceId, client]);
}

/**
 * 목록이 낡았다는 것을 알아챈 순간 한 번 다시 읽는다 (#5345). 항목의 `readAt`은 비었는데 채널 읽음 위치가 이미 항목을 지났다:
 * 서버는 위치가 전진한 트랜잭션에서 그 항목을 읽음으로 채웠으니 우리가 가진 목록(그리고 그 `unreadCount`)이 그 전 스냅샷이라는 뜻이다.
 * 점은 규칙(`isServerItemUnread`)이 이미 바로잡았으므로 이 읽기는 서버의 `readAt`·수를 되찾는 일이다.
 *
 * 같은 낡음으로는 한 번만 요청한다: 항목 낱낱의 id 모음이 열쇠라서, 다시 읽은 답에도 그 항목이 여전히 비어 있으면(서버가 채우지
 * 않았다) 같은 요청을 되풀이하지 않고, 위치가 더 전진해 낡은 항목이 늘면 그때 다시 읽는다. 다른 읽기가 오는 중이면 그 답을 기다린다 —
 * 지금 막 마운트로 시작된 읽기를 끊고 다시 시작하지 않는다.
 */
function useStaleListReread(args: {
  enabled: boolean;
  staleItemIds: string;
  fetching: boolean;
  /** 이 화면의 목록 쿼리를 다시 읽는다(쿼리 키를 여기서 다시 적지 않는다). */
  reread: () => void;
}): void {
  const askedFor = useRef("");
  const { enabled, staleItemIds, fetching, reread } = args;
  useEffect(() => {
    if (!enabled || staleItemIds === "" || fetching) return;
    if (askedFor.current === staleItemIds) return;
    askedFor.current = staleItemIds;
    reread();
  }, [enabled, staleItemIds, fetching, reread]);
}

export function useMailbox(filter: MailboxFilter | "reminders" = "all"): Mailbox {
  const { session, workspaceId } = useSession();
  const selfId = session.member.id;
  const queryClient = useQueryClient();
  const lastAccountScope = useRef<string>(`${workspaceId.toLowerCase()}|${selfId.toLowerCase()}`);
  const currentAccountScope = `${workspaceId.toLowerCase()}|${selfId.toLowerCase()}`;
  const accountSwitched = lastAccountScope.current !== currentAccountScope;
  const offline = useOffline();
  const online = !offline;
  // 현재 마운트·연결 세대. 마운트마다 고유 mountId를 부여하고 연결 상태나 계정·공간이 바뀌면 세대를 올린다.
  // 실제로 화면에 반영된 `query.data.pages[0]`이 현재 마운트·세대·최신 요청 생성(generation)의 응답이고,
  // 채널 목록 확인 역시 현재 세대·최신 요청 생성으로 완료되어야만 재알림을 허용한다(High 1).
  const mountIdRef = useRef(0);
  if (mountIdRef.current === 0) {
    mountIdRef.current = ++nextMailboxMountId;
  }
  const mountId = mountIdRef.current;
  const [connectionEpoch, setConnectionEpoch] = useState(1);
  const connectionEpochRef = useRef(1);
  const [renotifyEpoch, setRenotifyEpoch] = useState(1);
  const renotifyEpochRef = useRef(1);
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const prevOnlineRef = useRef(online);
  const onlineChanged = prevOnlineRef.current !== online;
  const accountScopeRef = useRef(currentAccountScope);
  accountScopeRef.current = currentAccountScope;
  const currentFilterKeyRef = useRef("");
  const prevFilterKeyRef = useRef("");
  const latestFilterGensRef = useRef<Map<string, number>>(new Map());
  const firstPageRequestGenSeqRef = useRef(0);
  const [channelsVerifiedState, setChannelsVerifiedState] = useState<{
    epoch: number;
    gen: number;
  }>({ epoch: 0, gen: 0 });
  const channelsVerifiedStateRef = useRef<{ epoch: number; gen: number }>({
    epoch: 0,
    gen: 0,
  });
  const [channelsLatestGen, setChannelsLatestGen] = useState(0);
  const channelsRequestGenRef = useRef(0);
  const reverifyInboxRequestedRef = useRef<Map<string, string>>(new Map());
  const channelsReverifyRequestedEpochRef = useRef(0);
  const channelsInFlightGenRef = useRef(0);
  const [lostChannelsVersion, setLostChannelsVersion] = useState(0);
  useEffect(() => {
    if (lastAccountScope.current !== currentAccountScope) {
      const prevOrder = renotifyOrderStateFor(queryClient, lastAccountScope.current);
      prevOrder.latestSettledSeq = ++prevOrder.seq;
      prevOrder.latestSettledKey = undefined;
      const nextOrder = renotifyOrderStateFor(queryClient, currentAccountScope);
      nextOrder.latestSettledSeq = ++nextOrder.seq;
      nextOrder.latestSettledKey = undefined;
      lastAccountScope.current = currentAccountScope;
      connectionEpochRef.current += 1;
      const nextEpoch = connectionEpochRef.current;
      renotifyEpochRef.current += 1;
      const nextRenotifyEpoch = renotifyEpochRef.current;
      latestFilterGensRef.current = new Map();
      const clearedChannels = { epoch: 0, gen: 0 };
      channelsVerifiedStateRef.current = clearedChannels;
      channelsRequestGenRef.current += 1;
      reverifyInboxRequestedRef.current = new Map();
      channelsReverifyRequestedEpochRef.current = 0;
      channelsInFlightGenRef.current = 0;
      setConnectionEpoch(nextEpoch);
      setRenotifyEpoch(nextRenotifyEpoch);
      setChannelsVerifiedState(clearedChannels);
      setChannelsLatestGen(0);
      queryClient.removeQueries({ queryKey: ["inbox"] });
    }
  }, [currentAccountScope, queryClient]);
  useEffect(() => {
    if (prevOnlineRef.current === online) return;
    prevOnlineRef.current = online;
    const orderState = renotifyOrderStateFor(queryClient, accountScopeRef.current);
    orderState.latestSettledSeq = ++orderState.seq;
    orderState.latestSettledKey = undefined;
    connectionEpochRef.current += 1;
    const nextEpoch = connectionEpochRef.current;
    channelsInFlightGenRef.current = 0;
    setConnectionEpoch(nextEpoch);
  }, [online, queryClient]);
  const context = useFeedContext();
  const formatMessage = useFormatMessage();
  const channelsQuery = useChannels(workspaceId);
  const tasksProvided = isSurfaceProvided("approvals");
  const needsAction = useNeedsAction(tasksProvided);
  const surface = useInboxSurface();
  const absent = surface.data === "absent";
  const serverOn = !absent && (surface.data === "present" || (surface.isError && !surface.denied));
  useInboxRealtime(surface.data === "present");

  const composed = useComposedMailbox(absent, needsAction, tasksProvided);

  // 승인(처리할 일)은 투영에 저장되지 않아서(위 머리말) 승인 원장은 투영과 **따로** 오고 따로 실패한다.
  // 원장이 늦거나 실패했는데 투영만 빈 채로 답했다고 「비어 있어요」라고 말하면 대기 중인 승인을
  // 모르는 채 조용한 게 정상이라고 말하는 일이다(#5092). 구 서버 경로(`useComposedMailbox`)는 이미
  // 승인 원장의 로딩과 실패를 센다: 서버 경로도 같은 원천을 센다.
  //
  // 그 말은 **승인이 섞인 탭에만** 건다(#5116): 멘션·답글·DM·스레드 탭의 내용은 원장과 무관하다. 로딩은 원장
  // 자신의 첫 응답만 센다 — `needsAction.isLoading`은 채널·디렉터리가 오는 중인 것까지 세는 값이다.
  const tasksInTab = tasksProvided && mailboxFilterHasTasks(filter);
  const ledgerLoading = tasksInTab && needsAction.ledgerLoading;
  // 404(`absent`)는 장애가 아니라 미제공이다: 화면이 「처리할 일」 탭에서 따로 말한다.
  const ledgerFailed = tasksInTab && !needsAction.absent && needsAction.error;

  // 읽음 위치(read-state 투영): 사이드바가 이미 든 같은 쿼리라 요청이 늘지 않는다. 항목의 점은 이 위치와 합쳐 정한다.
  const readStates = useReadStates(workspaceId);
  const serverFilter = toServerFilter(filter);
  const currentFilterKey = `${currentAccountScope}|${serverFilter}`;
  currentFilterKeyRef.current = currentFilterKey;
  const query = useGuardedInfiniteQuery<VerifiedServerInboxPage>({
    scopeLength: 2,
    queryKey: ["inbox", workspaceId, serverFilter],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const startedEpoch = connectionEpochRef.current;
      const startedRenotifyEpoch = renotifyEpochRef.current;
      const startedScope = `${workspaceId.toLowerCase()}|${selfId.toLowerCase()}`;
      const startedFilterKey = `${startedScope}|${serverFilter}`;
      const isRenotifyFilter = isRenotifyVisibleInFilter(serverFilter);
      const orderState = renotifyOrderStateFor(queryClient, startedScope);
      let reqGen = 0;
      let renotifyOrderSeq = 0;
      if (pageParam === undefined) {
        reverifyInboxRequestedRef.current.set(
          startedFilterKey,
          `${startedEpoch}:${startedRenotifyEpoch}`
        );
        reqGen = ++firstPageRequestGenSeqRef.current;
        latestFilterGensRef.current.set(startedFilterKey, reqGen);
        if (isRenotifyFilter) {
          renotifyOrderSeq = ++orderState.seq;
        }
      }
      let page: ServerInboxPage;
      try {
        page = await fetchInbox(workspaceId, {
          filter: serverFilter,
          limit: PAGE_SIZE,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        });
      } catch (error) {
        // 같은 계정·공간에서 받은편지함 조회가 거절·실패하면 다른 필터에 캐시된 재알림 확인도 즉시 무효화한다(High 1 r4).
        if (startedScope === accountScopeRef.current) {
          const settledMark =
            isRenotifyFilter && renotifyOrderSeq > 0 ? renotifyOrderSeq : orderState.seq;
          if (settledMark >= orderState.latestSettledSeq) {
            orderState.latestSettledSeq = settledMark;
            orderState.latestSettledKey = undefined;
          }
          const nextRenotifyEpoch = renotifyEpochRef.current + 1;
          renotifyEpochRef.current = nextRenotifyEpoch;
          if (startedFilterKey === currentFilterKeyRef.current) {
            reverifyInboxRequestedRef.current.set(
              startedFilterKey,
              `${connectionEpochRef.current}:${nextRenotifyEpoch}`
            );
          }
          setRenotifyEpoch(nextRenotifyEpoch);
        }
        throw error;
      }
      const isStaleRenotifyOrder =
        pageParam === undefined &&
        isRenotifyFilter &&
        renotifyOrderSeq > 0 &&
        renotifyOrderSeq < orderState.latestSettledSeq;
      if (
        pageParam === undefined &&
        startedScope === accountScopeRef.current &&
        !isStaleRenotifyOrder
      ) {
        if (page.mentionRenotify !== undefined) {
          lastRenotifyMapFor(queryClient).set(startedScope, page.mentionRenotify);
        } else if (isRenotifyFilter) {
          lastRenotifyMapFor(queryClient).delete(startedScope);
        }
      }
      if (isStaleRenotifyOrder) {
        // 더 나중에 시작한 같은 계정·공간의 재알림 표시 필터 조회가 이미 확정됐으므로
        // 먼저 시작한 이 응답은 확인 상태를 바꾸지 못하고 현재 필터의 새 확인을 허용한다(High 1 r5).
        reverifyInboxRequestedRef.current.delete(startedFilterKey);
        return page;
      }
      if (
        pageParam === undefined &&
        onlineRef.current &&
        startedEpoch === connectionEpochRef.current &&
        startedScope === accountScopeRef.current &&
        reqGen === latestFilterGensRef.current.get(startedFilterKey)
      ) {
        let verifiedRenotifyEpoch = startedRenotifyEpoch;
        const nextRenotifyKey = renotifyIdentityKey(page.mentionRenotify);
        const hasSettledConflict =
          isRenotifyFilter &&
          orderState.latestSettledKey !== undefined &&
          orderState.latestSettledKey !== nextRenotifyKey;
        if (
          verifiedRenotifyEpoch === renotifyEpochRef.current &&
          isRenotifyFilter &&
          (hasSettledConflict ||
            otherFilterHasConflictingRenotify(
              queryClient,
              workspaceId,
              serverFilter,
              mountId,
              startedEpoch,
              verifiedRenotifyEpoch,
              nextRenotifyKey
            ))
        ) {
          // 더 최신 응답에서 재알림이 사라졌거나 바뀌었으면 다른 필터의 이전 확인도 무효화한다(High 1 r4·r5).
          const nextRenotifyEpoch = renotifyEpochRef.current + 1;
          renotifyEpochRef.current = nextRenotifyEpoch;
          verifiedRenotifyEpoch = nextRenotifyEpoch;
          reverifyInboxRequestedRef.current.set(
            startedFilterKey,
            `${startedEpoch}:${nextRenotifyEpoch}`
          );
          setRenotifyEpoch(nextRenotifyEpoch);
        }
        if (verifiedRenotifyEpoch === renotifyEpochRef.current) {
          if (isRenotifyFilter && renotifyOrderSeq >= orderState.latestSettledSeq) {
            orderState.latestSettledSeq = renotifyOrderSeq;
            orderState.latestSettledKey = nextRenotifyKey;
          }
          const verifiedPage: VerifiedServerInboxPage = {
            ...page,
            __firstPageVerification: {
              mountId,
              filterKey: startedFilterKey,
              epoch: startedEpoch,
              renotifyEpoch: verifiedRenotifyEpoch,
              requestGen: reqGen,
            },
          };
          return verifiedPage;
        }
      }
      return page;
    },
    getNextPageParam: (last: ServerInboxPage) => last.nextCursor ?? undefined,
    enabled: serverOn,
    staleTime: STALE_MS,
  });

  const startChannelsRefetch = useCallback(() => {
    if (typeof channelsQuery.refetch !== "function") return undefined;
    const reqGen = ++channelsRequestGenRef.current;
    const reqEpoch = connectionEpochRef.current;
    const reqScope = accountScopeRef.current;
    channelsReverifyRequestedEpochRef.current = reqEpoch;
    channelsInFlightGenRef.current = reqGen;
    setChannelsLatestGen(reqGen);
    return channelsQuery.refetch().then(
      (res) => {
        if (channelsInFlightGenRef.current === reqGen) {
          channelsInFlightGenRef.current = 0;
        }
        // 늦게 도착한 이전 세대·이전 요청 응답은 현재 채널 확인 상태를 덮어쓰지 않고 버린다.
        if (
          reqGen !== channelsRequestGenRef.current ||
          reqEpoch !== connectionEpochRef.current ||
          reqScope !== accountScopeRef.current
        ) {
          return res;
        }
        if (!res.isError && onlineRef.current) {
          const verified = { epoch: reqEpoch, gen: reqGen };
          channelsVerifiedStateRef.current = verified;
          setChannelsVerifiedState(verified);
        } else if (res.isError) {
          const cleared = { epoch: 0, gen: 0 };
          channelsVerifiedStateRef.current = cleared;
          setChannelsVerifiedState(cleared);
        }
        return res;
      },
      () => {
        if (channelsInFlightGenRef.current === reqGen) {
          channelsInFlightGenRef.current = 0;
        }
        if (
          reqGen !== channelsRequestGenRef.current ||
          reqEpoch !== connectionEpochRef.current ||
          reqScope !== accountScopeRef.current
        ) {
          return undefined;
        }
        const cleared = { epoch: 0, gen: 0 };
        channelsVerifiedStateRef.current = cleared;
        setChannelsVerifiedState(cleared);
        return undefined;
      }
    );
  }, [channelsQuery]);

  // 채널 조회가 실패하면 현재 세대의 채널 확인을 즉시 무효화한다(High 1).
  useEffect(() => {
    if (channelsQuery.isError && channelsVerifiedStateRef.current.epoch !== 0) {
      const cleared = { epoch: 0, gen: 0 };
      channelsVerifiedStateRef.current = cleared;
      setChannelsVerifiedState(cleared);
    }
  }, [channelsQuery.isError]);

  const effectiveRenotifyEpoch = Math.max(renotifyEpoch, renotifyEpochRef.current);
  const currentInboxVerifyToken = `${connectionEpoch}:${effectiveRenotifyEpoch}`;
  const currentFirstPage = query.data?.pages[0] as VerifiedServerInboxPage | undefined;
  const firstPageVerify = currentFirstPage?.__firstPageVerification;
  const latestRequestedFilterGen = latestFilterGensRef.current.get(currentFilterKey) ?? 0;
  const inboxFirstPageRefetching = query.isFetching && !query.isFetchingNextPage;
  const inboxVerified =
    !inboxFirstPageRefetching &&
    firstPageVerify !== undefined &&
    firstPageVerify.mountId === mountId &&
    firstPageVerify.filterKey === currentFilterKey &&
    firstPageVerify.epoch === connectionEpoch &&
    firstPageVerify.renotifyEpoch === effectiveRenotifyEpoch &&
    latestRequestedFilterGen > 0 &&
    firstPageVerify.requestGen === latestRequestedFilterGen;

  useEffect(() => {
    if (prevFilterKeyRef.current !== currentFilterKey) {
      if (prevFilterKeyRef.current !== "") {
        reverifyInboxRequestedRef.current.delete(prevFilterKeyRef.current);
      }
      prevFilterKeyRef.current = currentFilterKey;
    }
  }, [currentFilterKey]);

  // 마운트(재진입)·필터 전환·재연결·다른 필터 거절/재알림 소멸 시 현재 세대의 첫 쪽과 채널 확인이 아직 없으면
  // 캐시가 15초 안이어도 새 확인 요청을 보낸다(High 1).
  useEffect(() => {
    if (!online || accountSwitched) return;
    if (!inboxVerified) {
      if (surface.isError && !surface.denied) {
        const surfaceKey = `${currentAccountScope}|__surface__`;
        const surfaceEpochToken = String(connectionEpoch);
        if (reverifyInboxRequestedRef.current.get(surfaceKey) !== surfaceEpochToken) {
          reverifyInboxRequestedRef.current.set(surfaceKey, surfaceEpochToken);
          void surface.refetch();
        }
      } else if (
        serverOn &&
        surface.data === "present" &&
        !query.isPending &&
        !query.isFetching &&
        queryClient.isFetching({
          queryKey: ["inbox", workspaceId, serverFilter],
          exact: true,
        }) === 0 &&
        reverifyInboxRequestedRef.current.get(currentFilterKey) !== currentInboxVerifyToken
      ) {
        reverifyInboxRequestedRef.current.set(currentFilterKey, currentInboxVerifyToken);
        void query.refetch();
      }
    }
    if (
      typeof channelsQuery.refetch === "function" &&
      !(
        channelsVerifiedState.epoch === connectionEpoch &&
        channelsVerifiedState.gen === channelsLatestGen &&
        channelsLatestGen > 0
      ) &&
      channelsReverifyRequestedEpochRef.current !== connectionEpoch &&
      channelsInFlightGenRef.current === 0
    ) {
      void startChannelsRefetch();
    }
  }, [
    online,
    accountSwitched,
    serverOn,
    surface,
    query,
    query.isFetching,
    inboxVerified,
    queryClient,
    workspaceId,
    serverFilter,
    currentAccountScope,
    currentFilterKey,
    connectionEpoch,
    currentInboxVerifyToken,
    channelsQuery,
    startChannelsRefetch,
    channelsVerifiedState,
    channelsLatestGen,
  ]);

  const activeChannelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ch of channelsQuery.groups.channels) ids.add(idKey(ch.id));
    for (const ch of channelsQuery.groups.dms) ids.add(idKey(ch.id));
    return ids;
  }, [channelsQuery.groups]);
  const channelsLoaded =
    !channelsQuery.isPending &&
    !channelsQuery.isError &&
    channelsQuery.data !== undefined;
  const channelsFetching = channelsQuery.isFetching === true;
  const channelsNeedsRefetchVerification = typeof channelsQuery.refetch === "function";
  const channelsVerified =
    channelsLoaded &&
    !channelsFetching &&
    (!channelsNeedsRefetchVerification ||
      (channelsVerifiedState.epoch === connectionEpoch &&
        channelsLatestGen > 0 &&
        channelsVerifiedState.gen === channelsLatestGen));
  const readStatesFailed = readStates.isError === true;
  const accessVerified =
    online &&
    !onlineChanged &&
    !accountSwitched &&
    surface.data === "present" &&
    !surface.isError &&
    !query.isError &&
    !channelsQuery.isError &&
    !readStatesFailed &&
    inboxVerified &&
    channelsVerified;

  // 확인된 접근 상실 채널은 재허용이 확인될 때까지(오프라인·조회 거절·재진입·응답 순서 역전 포함) 유지한다(High 2).
  const storedLostChannelIds = lostChannelSetFor(queryClient, currentAccountScope);
  const storedKnownChannelIds = knownChannelSetFor(queryClient, currentAccountScope);
  const rawRenotifyChannelKey =
    query.data?.pages[0]?.mentionRenotify !== undefined &&
    query.data?.pages[0]?.mentionRenotify !== null
      ? idKey(query.data.pages[0].mentionRenotify.channelId)
      : null;
  const canClearLostChannels =
    online && !onlineChanged && !accountSwitched && channelsVerified && !channelsQuery.isError;
  const effectiveLostChannelIds = useMemo(() => {
    void lostChannelsVersion;
    const next = new Set<string>();
    for (const chId of storedLostChannelIds) {
      if (canClearLostChannels && activeChannelIds.has(chId)) {
        continue;
      }
      next.add(chId);
    }
    if (!accountSwitched && channelsLoaded) {
      if (rawRenotifyChannelKey !== null && !activeChannelIds.has(rawRenotifyChannelKey)) {
        next.add(rawRenotifyChannelKey);
      }
      // 이전에 접근 가능했던 채널이 최신 채널 목록에서 빠지면 재알림 유무·목록 갱신 순서와 무관하게 차단한다(High 2).
      for (const chId of storedKnownChannelIds) {
        if (!activeChannelIds.has(chId)) {
          next.add(chId);
        }
      }
    }
    return next;
  }, [
    storedLostChannelIds,
    storedKnownChannelIds,
    canClearLostChannels,
    activeChannelIds,
    accountSwitched,
    channelsLoaded,
    rawRenotifyChannelKey,
    lostChannelsVersion,
  ]);
  useEffect(() => {
    if (accountSwitched) return;
    let changed = false;
    if (channelsLoaded) {
      if (
        rawRenotifyChannelKey !== null &&
        !activeChannelIds.has(rawRenotifyChannelKey) &&
        !storedLostChannelIds.has(rawRenotifyChannelKey)
      ) {
        storedLostChannelIds.add(rawRenotifyChannelKey);
        changed = true;
      }
      for (const chId of Array.from(storedKnownChannelIds)) {
        if (!activeChannelIds.has(chId) && !storedLostChannelIds.has(chId)) {
          storedLostChannelIds.add(chId);
          changed = true;
        }
      }
      for (const chId of activeChannelIds) {
        if (!storedKnownChannelIds.has(chId)) {
          storedKnownChannelIds.add(chId);
        }
      }
    }
    if (canClearLostChannels) {
      for (const chId of Array.from(storedLostChannelIds)) {
        if (activeChannelIds.has(chId)) {
          storedLostChannelIds.delete(chId);
          changed = true;
        }
      }
    }
    if (changed) {
      setLostChannelsVersion((v) => v + 1);
    }
  }, [
    accountSwitched,
    channelsLoaded,
    rawRenotifyChannelKey,
    activeChannelIds,
    canClearLostChannels,
    storedLostChannelIds,
    storedKnownChannelIds,
  ]);

  // 만료 시각이 되면 화면이 열려 있는 동안에도 재알림을 즉시 숨기도록 한 번만 예약한다.
  const rawRenotifyExpiresAtMs = query.data?.pages[0]?.mentionRenotify?.expiresAtMs ?? null;
  const [expiryTick, setExpiryTick] = useState(0);
  useEffect(() => {
    if (rawRenotifyExpiresAtMs === null) return;
    const delayMs = rawRenotifyExpiresAtMs - Date.now();
    if (delayMs <= 0) return;
    const waitMs = Math.min(delayMs, 2_147_483_000);
    const timer = setTimeout(() => {
      setExpiryTick((tick) => tick + 1);
    }, waitMs);
    return () => clearTimeout(timer);
  }, [rawRenotifyExpiresAtMs, expiryTick]);

  const talks = useMemo(() => agentTalkIds(channelsQuery.groups.dms, context.directory), [channelsQuery.groups.dms, context.directory]);
  const { serverEntries, folded, mentionRenotify, mentionRenotifyExclusion, mentionRenotifyMatched } = useMemo(() => {
    void expiryTick;
    const nowMs = Date.now();
    const pages = query.data?.pages ?? [];
    const allItems = pages.flatMap((page) => page.items);
    const rawRenotify = pages[0]?.mentionRenotify;
    const visibility = accountSwitched
      ? null
      : evaluateMentionRenotifyVisibility({
          source: serverOn ? "server" : "probing",
          renotify: rawRenotify,
          filter,
          nowMs,
          items: allItems,
          readStatesByChannel: readStates.byChannel,
          activeChannelIds,
          channelsLoaded,
          online,
          accessVerified,
          confirmedAccessLostChannelIds: effectiveLostChannelIds,
        });
    const visible = visibility?.visible ?? null;
    const listExclusion = visibility?.excludeFromList ?? null;

    const out: MailboxEntry[] = [];
    for (const item of allItems) {
      const resolved = context.labelFor(item.channel.id);
      const unresolved = resolved === item.channel.id.slice(0, 8);
      out.push(
        serverEntry(item, {
          formatMessage,
          channelLabel:
            unresolved && item.channel.name !== null
              ? `#${item.channel.name}`
              : resolved,
          place: context.placeFor(item.channel.id, item.channel),
          actor: context.actorFor(item.actorMemberId),
          nowMs,
          lastReadSeq: readStates.byChannel.get(idKey(item.channel.id))?.lastReadSeq,
        })
      );
    }

    let renotifyView: MentionRenotifyMailboxView | null = null;
    if (visible !== null) {
      const { renotify, matchedItem } = visible;
      if (matchedItem !== null) {
        const resolved = context.labelFor(matchedItem.channel.id);
        const unresolved = resolved === matchedItem.channel.id.slice(0, 8);
        const entry = serverEntry(matchedItem, {
          formatMessage,
          channelLabel:
            unresolved && matchedItem.channel.name !== null
              ? `#${matchedItem.channel.name}`
              : resolved,
          place: context.placeFor(matchedItem.channel.id, matchedItem.channel),
          actor: context.actorFor(matchedItem.actorMemberId),
          nowMs,
          lastReadSeq: readStates.byChannel.get(idKey(matchedItem.channel.id))?.lastReadSeq,
        });
        renotifyView = { renotify, entry };
      } else {
        const channelLabel = context.labelFor(renotify.channelId);
        const place = context.placeFor(renotify.channelId);
        const actor = context.actorFor(renotify.requesterMemberId);
        renotifyView = {
          renotify,
          entry: {
            key: `inbox:${renotify.inboxItemId.toLowerCase()}`,
            itemId: renotify.inboxItemId,
            kind: "mention",
            reasons: ["mention"],
            channelId: renotify.channelId,
            channelLabel,
            typeLabel: formatMessage("inbox.mailboxType.mention", { channel: channelLabel }),
            source: mailboxSource("mention", place, false),
            actor: actorToken(actor),
            actorMemberId: renotify.requesterMemberId,
            actorIsAgent: actor.isAgent,
            preview: formatMessage("inbox.renotify.previewFallback"),
            atMs: renotify.requestedAtMs,
            timeLabel: relativeLabel(formatMessage, renotify.requestedAtMs, nowMs),
            unread: true,
            unreadCount: 0,
            messageId: renotify.messageId,
            reason: formatMessage("inbox.reason.mentionServer"),
          },
        };
      }
    }

    const listed = excludeRenotifiedEntry(out, listExclusion, effectiveLostChannelIds);
    const rows = foldAgentTalks(listed, talks, formatMessage);
    return {
      serverEntries: rows,
      folded: rows.length < listed.length,
      mentionRenotify: renotifyView,
      mentionRenotifyExclusion: listExclusion,
      mentionRenotifyMatched: visible?.matchedItem !== null && visible !== null,
    };
    // 시각 라벨은 데이터가 바뀔 때 다시 그려지며, 만료 시각에는 `expiryTick`이 한 번 깨운다.
  }, [
    query.data,
    serverOn,
    accountSwitched,
    filter,
    context,
    readStates.byChannel,
    activeChannelIds,
    channelsLoaded,
    online,
    accessVerified,
    effectiveLostChannelIds,
    expiryTick,
    formatMessage,
    talks,
  ]);

  // 접고 나니 줄이 모자라면 다음 쪽을 이어 읽는다(`foldWantsNextPage`, #8126). 「더 보기」를 누르면 거기서부터 다시 센다.
  const grownFrom = useRef({ filter: serverFilter, rows: 0, pages: 0 });
  const pageCount = query.data?.pages.length ?? 0;
  const { fetchNextPage } = query;
  useEffect(() => {
    if (grownFrom.current.filter !== serverFilter) grownFrom.current = { filter: serverFilter, rows: 0, pages: 0 };
    if (!serverOn || !query.hasNextPage || query.isFetching || query.isFetchNextPageError) return;
    const from = grownFrom.current;
    if (foldWantsNextPage({ rows: serverEntries.length - from.rows, pages: pageCount - from.pages }, folded)) void fetchNextPage();
  }, [serverOn, serverFilter, query.hasNextPage, query.isFetching, query.isFetchNextPageError, fetchNextPage, serverEntries.length, pageCount, folded]);
  const fetchMore = useCallback(() => {
    grownFrom.current = { filter: serverFilter, rows: serverEntries.length, pages: pageCount };
    void fetchNextPage();
  }, [serverFilter, serverEntries.length, pageCount, fetchNextPage]);

  // 목록은 안 읽음이라는데 읽음 위치는 이미 지난 항목: 목록이 위치 전진 전의 스냅샷이다. 점은 위 규칙이 이미 껐고, 서버가 센
  // 안 읽음 수에서는 이 항목들을 뺀다(같은 사실을 수에도 쓴다). 다시 읽으면 서버가 둘 다 맞게 돌려준다.
  const staleItems = useMemo(() => {
    const ids: string[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        if (
          item.readAtMs === null &&
          !isServerItemUnread(item, readStates.byChannel.get(idKey(item.channel.id))?.lastReadSeq)
        ) {
          ids.push(item.id);
        }
      }
    }
    return ids;
  }, [query.data, readStates.byChannel]);
  const { refetch: rereadList } = query;
  const rereadStale = useCallback(() => void rereadList(), [rereadList]);
  useStaleListReread({
    enabled: serverOn,
    staleItemIds: staleItems.join(","),
    fetching: query.isFetching,
    reread: rereadStale,
  });

  // 첫 쪽에 원문 멘션 줄이 없어 순번을 모를 때, 해당 채널 읽음 위치가 전진하면 서버에 다시 확인한다.
  const unmatchedRenotifyRead = useMemo(() => {
    if (mentionRenotify === null || mentionRenotifyMatched) return null;
    const seq =
      readStates.byChannel.get(idKey(mentionRenotify.renotify.channelId))
        ?.lastReadSeq ?? null;
    return {
      itemId: idKey(mentionRenotify.renotify.inboxItemId),
      seq,
    };
  }, [mentionRenotify, mentionRenotifyMatched, readStates.byChannel]);
  const seenUnmatchedReadRef = useRef<{ itemId: string; seq: number | null } | null>(null);
  useEffect(() => {
    if (!serverOn || !online || unmatchedRenotifyRead === null) {
      seenUnmatchedReadRef.current = null;
      return;
    }
    const prev = seenUnmatchedReadRef.current;
    if (prev === null || prev.itemId !== unmatchedRenotifyRead.itemId) {
      seenUnmatchedReadRef.current = unmatchedRenotifyRead;
      return;
    }
    const nextSeq = unmatchedRenotifyRead.seq;
    if (nextSeq !== null && (prev.seq === null || nextSeq > prev.seq)) {
      if (query.isFetching) return;
      seenUnmatchedReadRef.current = unmatchedRenotifyRead;
      rereadStale();
    }
  }, [serverOn, online, unmatchedRenotifyRead, query.isFetching, rereadStale]);

  const entries = useMemo(() => {
    const tasks = needsAction.items
      .map((item) => taskEntry(formatMessage, item, Date.now()))
      .filter((entry): entry is MailboxEntry => entry !== null);
    // 서버가 준 순서가 정본이다(최신순 키셋). 처리할 일만 맨 위에 둔다.
    return [...orderMailbox(tasks), ...serverEntries];
  }, [needsAction.items, serverEntries, formatMessage]);

  const refetchServer = useCallback(() => {
    if (surface.isError) void surface.refetch();
    else void query.refetch();
    void startChannelsRefetch();
    needsAction.refetch();
  }, [surface, query, startChannelsRefetch, needsAction]);

  const channelsReady =
    !channelsQuery.isPending && !channelsQuery.isLoading && !channelsQuery.isError;
  const accessibleChannels = useMemo(
    () => channelsQuery.data ?? channelsQuery.groups.channels,
    [channelsQuery.data, channelsQuery.groups.channels]
  );

  // 채널 목록에서 빠진 방의 신호는 이전 받은함 캐시에서도 즉시 빼서 갱신 지연·실패 시 재노출을 막는다(#7471 보안 수리).
  useEffect(() => {
    if (!channelsReady) return;
    const rawSignals = query.data?.pages.flatMap((page) => page.signalItems ?? []) ?? [];
    if (rawSignals.length === 0) return;
    const allowed = filterAccessibleSignalItems(rawSignals, accessibleChannels, channelsReady);
    if (allowed.length === rawSignals.length) return;
    queryClient.setQueriesData<InfiniteData<ServerInboxPage>>(
      { queryKey: ["inbox", workspaceId] },
      (data) =>
        data === undefined || !Array.isArray(data.pages)
          ? data
          : {
              ...data,
              pages: data.pages.map((page) =>
                pruneInaccessibleSignalsFromPage(page, accessibleChannels, channelsReady)
              ),
            }
    );
  }, [accessibleChannels, channelsReady, queryClient, query.data, workspaceId]);

  const signalItems = useMemo<ServerInboxSignalItem[]>(
    () =>
      filterAccessibleSignalItems(
        query.data?.pages[0]?.signalItems ?? [],
        accessibleChannels,
        channelsReady
      ),
    [query.data, accessibleChannels, channelsReady]
  );

  const teamMemoryNotices = useMemo<TeamMemoryAdminNotice[]>(
    () => query.data?.pages[0]?.teamMemoryNotices ?? [],
    [query.data]
  );

  if (absent) return { ...composed, source: "composed" };

  // 투영이 답하지 못했는데 승인만 그리면 그것이 인박스 전부로 읽힌다: 오류를 말한다.
  const listed = serverOn && !(query.isError && !query.data);

  const deniedRenotifyFallback: RenotifyListExclusion | null =
    !accountSwitched && (query.denied || (!listed && query.isError))
      ? (() => {
          const prev = lastRenotifyMapFor(queryClient).get(currentAccountScope);
          return prev !== undefined ? { renotify: prev, suppressChannel: false } : null;
        })()
      : null;

  return {
    source: serverOn ? "server" : "probing",
    entries: listed ? entries : [],
    mentionRenotify: listed && online && accessVerified ? mentionRenotify : null,
    mentionRenotifyExclusion:
      (listed ? mentionRenotifyExclusion : null) ?? deniedRenotifyFallback,
    suppressedChannelIds: effectiveLostChannelIds,
    accessibleChannelIds:
      channelsLoaded && !accountSwitched ? activeChannelIds : null,
    channelsAccessVerified:
      online && !onlineChanged && !accountSwitched && channelsVerified,
    signalItems: listed ? signalItems : [],
    teamMemoryNotices: listed ? teamMemoryNotices : [],
    serverUnreadCount: serverUnreadOf(query.data?.pages[0]?.unreadCount, staleItems.length),
    hasMore: query.hasNextPage,
    isFetchingMore: query.isFetchingNextPage,
    moreError: query.isFetchNextPageError,
    fetchMore,
    isLoading: surface.isPending || (serverOn && (query.isLoading || ledgerLoading)),
    error: surface.isError || (serverOn && (query.isError || ledgerFailed)),
    failure: surface.error ?? (serverOn ? query.error : null),
    tasksAbsent: !tasksProvided || needsAction.absent,
    ledgerAnswered: listed && ledgerHasAnswered(tasksProvided, needsAction),
    capped: false,
    updatedAtMs: Math.max(query.dataUpdatedAt, needsAction.updatedAtMs),
    refetch: refetchServer,
  };
}

/** 승인 원장이 성공한 답을 한 번이라도 줬다(미제공이 아니다). 그 답이 처리할 일 줄의 원천이다. */
function ledgerHasAnswered(tasksProvided: boolean, needsAction: Feed): boolean {
  return tasksProvided && !needsAction.absent && needsAction.updatedAtMs > 0;
}

/** 구 서버 후퇴 경로: 이미 있는 읽기 계약을 클라이언트에서 모은다. */
function useComposedMailbox(
  enabled: boolean,
  needsAction: Feed,
  tasksProvided: boolean
): Mailbox {
  const { session, workspaceId } = useSession();
  const selfId = session.member.id;
  const context = useFeedContext();
  const formatMessage = useFormatMessage();
  const channelsQuery = useChannels(workspaceId);
  const readStates = useReadStates(workspaceId);
  const client = useQueryClient();
  const { results: mentionResults } = useMentionMessages(enabled);

  const stateOf = useCallback(
    (channelId: string) => readStates.byChannel.get(channelId.toLowerCase()),
    [readStates.byChannel]
  );

  // ---- DM: 서버가 준 순서대로 상한까지 ----------------------------------------
  // 채널 사이에는 비교할 수 있는 최근성이 없다(`latestSeq`는 채널별 카운터라 서로
  // 견줄 수 없다). 순서를 지어내지 않고 서버의 순서를 그대로 쓴다.
  const dmChannels = useMemo(
    () => (enabled ? channelsQuery.groups.dms.slice(0, DM_CHANNEL_CAP) : []),
    [enabled, channelsQuery.groups.dms]
  );
  const dmResults = useQueries({
    queries: dmChannels.map((channel) => ({
      // latestSeq가 키에 있어 새 메시지가 오면 이 페이지를 다시 읽는다.
      queryKey: [
        "inbox-dm",
        workspaceId,
        channel.id,
        stateOf(channel.id)?.latestSeq ?? 0,
      ],
      queryFn: () => fetchMessages(workspaceId, channel.id, { limit: DM_PAGE }),
      staleTime: STALE_MS,
    })),
    combine: (results) => ({
      pages: results.map((r) => r.data?.messages),
      isLoading: results.some((r) => r.isLoading),
      allFailed: results.length > 0 && results.every((r) => r.isError),
      updatedAtMs: results.reduce((m, r) => Math.max(m, r.dataUpdatedAt), 0),
    }),
  });

  // ---- 스레드: 안 읽은 채널의 최근 페이지에서 내 글 -------------------------
  const unreadChannelsAll = useMemo(
    () =>
      enabled
        ? channelsQuery.groups.channels.filter((channel) => {
            const state = stateOf(channel.id);
            return state !== undefined && isUnreadSeq(state, state.latestSeq);
          })
        : [],
    [enabled, channelsQuery.groups.channels, stateOf]
  );
  const unreadChannels = useMemo(
    () => unreadChannelsAll.slice(0, THREAD_CHANNEL_CAP),
    [unreadChannelsAll]
  );
  const channelResults = useQueries({
    queries: unreadChannels.map((channel) => ({
      queryKey: [
        "inbox-thread-roots",
        workspaceId,
        channel.id,
        stateOf(channel.id)?.latestSeq ?? 0,
      ],
      queryFn: () =>
        fetchMessages(workspaceId, channel.id, { limit: THREAD_PAGE }),
      staleTime: STALE_MS,
    })),
    combine: (results) => ({
      pages: results.map((r) => r.data?.messages),
      isLoading: results.some((r) => r.isLoading),
      allFailed: results.length > 0 && results.every((r) => r.isError),
      updatedAtMs: results.reduce((m, r) => Math.max(m, r.dataUpdatedAt), 0),
    }),
  });

  const roots = useMemo(() => {
    const found: Message[] = [];
    channelResults.pages.forEach((page, index) => {
      const channel = unreadChannels[index];
      if (!channel || !page) return;
      const state = stateOf(channel.id);
      for (const message of page) {
        if (!uuidEq(message.authorMemberId, selfId)) continue;
        const rollup = threadRollup(message);
        if (rollup === null || !isUnreadSeq(state, rollup.lastReplySeq)) continue;
        found.push(message);
      }
    });
    return found
      .sort((a, b) => (threadRollup(b)?.lastReplySeq ?? 0) - (threadRollup(a)?.lastReplySeq ?? 0))
      .slice(0, THREAD_ROOT_CAP);
  }, [channelResults.pages, unreadChannels, stateOf, selfId]);

  const replyResults = useQueries({
    queries: roots.map((root) => ({
      queryKey: [
        "inbox-thread-reply",
        workspaceId,
        root.id,
        threadRollup(root)?.lastReplySeq ?? 0,
      ],
      queryFn: () =>
        fetchThreadReplies(workspaceId, root.channelId, root.id, undefined, 200),
      staleTime: STALE_MS,
    })),
    combine: (results) => ({
      lastReplies: results.map((r) => {
        const replies = r.data?.messages ?? [];
        // 내 답글은 「나를 찾은」 일이 아니다: 남이 쓴 마지막 답글을 고른다.
        const others = replies.filter((m) => m.type === "text");
        return others.length > 0 ? others[others.length - 1] : undefined;
      }),
      isLoading: results.some((r) => r.isLoading),
    }),
  });

  const nowMs = Date.now();
  const entries = useMemo(() => {
    const dms = dmChannels.map((channel, index) => {
      const messages = dmResults.pages[index];
      if (!messages) return null;
      return dmEntry({
        formatMessage,
        channelId: channel.id,
        channelLabel: context.labelFor(channel.id),
        place: context.placeFor(channel.id),
        readState: stateOf(channel.id),
        messages,
        selfMemberId: selfId,
        actorFor: context.actorFor,
        nowMs,
      });
    });
    const mentions = mentionResults.messages.map((message) =>
      mentionEntry(
        formatMessage,
        message,
        context.actorFor(message.authorMemberId),
        context.labelFor(message.channelId),
        nowMs,
        context.placeFor(message.channelId)
      )
    );
    const threads = roots.map((root, index) =>
      threadEntry({
        formatMessage,
        root,
        channelLabel: context.labelFor(root.channelId),
        place: context.placeFor(root.channelId),
        readState: stateOf(root.channelId),
        lastReply: replyResults.lastReplies[index],
        selfMemberId: selfId,
        actorFor: context.actorFor,
        nowMs,
      })
    );
    const tasks = needsAction.items.map((item) => taskEntry(formatMessage, item, nowMs));
    const composed = composeMailbox({
      dms,
      mentions,
      threads,
      tasks,
      dmChannelIds: new Set(
        channelsQuery.groups.dms.map((c) => c.id.toLowerCase())
      ),
    });
    return foldAgentTalks(composed, agentTalkIds(channelsQuery.groups.dms, context.directory), formatMessage);
    // nowMs는 의존에 넣지 않는다: 시각 라벨은 데이터가 바뀔 때 다시 그려진다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    dmChannels,
    dmResults.pages,
    mentionResults.messages,
    roots,
    replyResults.lastReplies,
    needsAction.items,
    channelsQuery.groups.dms,
    context,
    stateOf,
    selfId,
    formatMessage,
  ]);

  // 시도한 원천이 전부 실패했을 때만 장애다. 하나라도 답했으면 그만큼을 그린다.
  const sources: { attempted: boolean; failed: boolean }[] = [
    { attempted: dmChannels.length > 0, failed: dmResults.allFailed },
    {
      attempted: (readStates.data ?? []).some((s) => s.mentionCount > 0),
      failed: mentionResults.allFailed,
    },
    { attempted: unreadChannels.length > 0, failed: channelResults.allFailed },
    {
      attempted: tasksProvided && !needsAction.absent,
      failed: needsAction.error,
    },
  ];
  const tried = sources.filter((source) => source.attempted);
  const error =
    enabled &&
    (channelsQuery.isError ||
      (tried.length > 0 && tried.every((source) => source.failed)));

  const capped =
    channelsQuery.groups.dms.length > DM_CHANNEL_CAP ||
    unreadChannelsAll.length > THREAD_CHANNEL_CAP;

  const refetch = useCallback(() => {
    void readStates.refetch();
    needsAction.refetch();
    for (const key of [
      "inbox-dm",
      "inbox-mentions",
      "inbox-thread-roots",
      "inbox-thread-reply",
    ]) {
      void client.invalidateQueries({ queryKey: [key, workspaceId] });
    }
  }, [readStates, needsAction, client, workspaceId]);

  return {
    source: "composed",
    mentionRenotify: null,
    serverUnreadCount: null,
    hasMore: false,
    isFetchingMore: false,
    moreError: false,
    fetchMore: () => undefined,
    entries,
    signalItems: [],
    isLoading:
      enabled &&
      (context.isLoading ||
      channelsQuery.isLoading ||
      readStates.isLoading ||
      dmResults.isLoading ||
      mentionResults.isLoading ||
      channelResults.isLoading ||
      (tasksProvided && needsAction.isLoading)),
    error,
    failure: null,
    tasksAbsent: !tasksProvided || needsAction.absent,
    ledgerAnswered: ledgerHasAnswered(tasksProvided, needsAction),
    capped,
    updatedAtMs: Math.max(
      dmResults.updatedAtMs,
      mentionResults.updatedAtMs,
      channelResults.updatedAtMs,
      needsAction.updatedAtMs,
      readStates.dataUpdatedAt
    ),
    refetch,
  };
}

// ---- 읽음 처리 --------------------------------------------------------------

type InboxCache = InfiniteData<ServerInboxPage, string | undefined>;

/** 캐시된 모든 서버 목록에서 항목 하나를 읽음으로 칠하고 안 읽음 수를 맞춘다. */
function patchItemRead(
  data: InboxCache | undefined,
  itemId: string,
  readAtMs: number,
  unreadCount: number
): InboxCache | undefined {
  if (data === undefined) return data;
  const target = itemId.toLowerCase();
  return {
    ...data,
    pages: data.pages.map((page, index) => ({
      ...page,
      unreadCount: index === 0 ? unreadCount : page.unreadCount,
      mentionRenotify:
        page.mentionRenotify !== undefined &&
        page.mentionRenotify.inboxItemId.toLowerCase() === target
          ? undefined
          : page.mentionRenotify,
      items: page.items.map((item) =>
        item.id.toLowerCase() === target && item.readAtMs === null
          ? { ...item, readAtMs }
          : item
      ),
    })),
  };
}

/** 캐시된 모든 서버 목록에서 팀 기억 관리자 알림 하나를 읽음으로 칠하고 안 읽음 수를 맞춘다. */
function patchTeamMemoryNoticeRead(
  data: InboxCache | undefined,
  noticeId: string,
  readAtMs: number,
  unreadCount: number
): InboxCache | undefined {
  if (data === undefined) return data;
  return {
    ...data,
    pages: data.pages.map((page, index) => ({
      ...page,
      unreadCount: index === 0 ? unreadCount : page.unreadCount,
      ...(page.teamMemoryNotices === undefined
        ? {}
        : {
            teamMemoryNotices: page.teamMemoryNotices.map((notice) =>
              notice.id.toLowerCase() === noticeId.toLowerCase() && notice.readAtMs === null
                ? { ...notice, readAtMs }
                : notice
            ),
          }),
    })),
  };
}

/**
 * 읽음 처리. 두 경로의 의미가 다르다.
 *
 *   서버 투영 항목(`entry.itemId`)  `PUT …/inbox/{id}/read`. 그 항목만 읽음이 되고
 *                                   채널의 읽음 위치는 움직이지 않는다(ADR-0199 D3).
 *   구 서버 항목                    채널 커서를 올린다. **같은 채널의 앞선 메시지도 함께**
 *                                   읽음이 된다. 의도는 채널 열기와 같다.
 *   에이전트가 든 대화(`entry.talk`) 줄이 글 하나가 아니라 대화다. 어느 서버든 채널 커서를 올린다: 접힌 글과 아직 읽어 오지 않은 글까지
 *                                   서버가 함께 읽음으로 채우고(D3의 위치 → 항목), 사이드바와 메뉴 막대의 점도 같이 꺼진다(#8126).
 *
 * 안 읽음으로 되돌리는 길은 구 서버 항목에만 있다(서버 투영 v1에는 없다).
 */
export function useMailboxReadActions() {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const invalidate = useCallback(() => {
    for (const key of [
      "inbox",
      "inbox-mentions",
      "inbox-dm",
      "inbox-thread-roots",
    ]) {
      void client.invalidateQueries({ queryKey: [key, workspaceId] });
    }
  }, [client, workspaceId]);

  const markRead = useCallback(
    async (entry: MailboxEntry, reason: "mark_read_menu" | "arrival_flush" = "mark_read_menu") => {
      if (entry.itemId !== undefined && entry.talk !== true) {
        const done = await markInboxItemRead(workspaceId, entry.itemId);
        client.setQueriesData<InboxCache>(
          { queryKey: ["inbox", workspaceId] },
          (data) =>
            patchItemRead(data, entry.itemId ?? "", done.readAtMs, done.unreadCount)
        );
        invalidate();
        return;
      }
      if (entry.seq === undefined) return;
      const next = await advertiseReadState(
        workspaceId,
        entry.channelId,
        entry.seq,
        reason
      );
      applyReadStateToCache(client, workspaceId, next);
      invalidate();
    },
    [workspaceId, client, invalidate]
  );

  const markUnread = useCallback(
    async (entry: MailboxEntry) => {
      // 서버 투영에는 안 읽음으로 되돌리는 길이 없다(v1). 화면이 이 버튼을 그리지 않는다.
      if (entry.itemId !== undefined || entry.seq === undefined) return;
      const rows = client.getQueryData<ReadState[]>(["read-state", workspaceId]);
      const row = rows?.find((r) => uuidEq(r.channelId, entry.channelId));
      const next = await advertiseReadState(
        workspaceId,
        entry.channelId,
        row?.lastReadSeq ?? 0,
        "mark_unread",
        { markUnreadBeforeSeq: entry.seq }
      );
      applyReadStateToCache(client, workspaceId, next);
      invalidate();
    },
    [workspaceId, client, invalidate]
  );

  /** 서버 경로 「모두 읽음」: 필터에 맞는 보이는 안 읽음 전부. 채널 위치는 그대로다. */
  const markAllRead = useCallback(
    async (filter: MailboxFilter | "reminders") => {
      const done = await markInboxReadAll(workspaceId, {
        filter: toServerFilter(filter),
      });
      invalidate();
      // 팀 기억 알림도 함께 읽혔다. 「나에게 필요한 일」의 수는 따로 읽은 응답에서 센다(`useWorkConfirmations`).
      void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) });
      return done;
    },
    [workspaceId, client, invalidate]
  );

  /**
   * 메뉴 막대 「모두 읽음 처리」(#5195): 받은 채널들의 읽음 위치를 올린다(`PUT read-state`, 사유 `mark_read_menu` =
   * 「읽음 처리」 메뉴와 같은 명시 행동). **인박스의 `read-all`과 다르다**: 항목만 읽음이 되고 채널 위치와 `mention_count`가
   * 그대로인 그 길(ADR-0199 D3)로는 독 배지와 메뉴 막대의 점이 안 꺼진다. 위치를 올리면 서버가 같은 트랜잭션에서
   * `mention_count`를 다시 세고 그 채널의 인박스 항목을 읽음으로 채운다 — 점·배지·인박스가 한 규칙으로 바뀐다.
   * 어느 채널을 올릴지는 호출부(`readAllTargets`)가 정한다.
   *
   * 채널마다 한 요청이고 `READ_ALL_CONCURRENCY`개씩 보낸다. 한 채널의 실패가 나머지를 멈추지 않는다 — 읽은 만큼은
   * 읽힌 채로 남고, 실패는 수로 돌려준다. 실패한 채널은 위치가 그대로라 점이 남아 다시 누를 수 있다.
   */
  const markChannelsRead = useCallback(
    async (targets: readonly { channelId: string; seq: number }[]) => {
      let failed = 0;
      let next = 0;
      const worker = async () => {
        for (;;) {
          const target = targets[next++];
          if (target === undefined) return;
          try {
            const state = await advertiseReadState(
              workspaceId,
              target.channelId,
              target.seq,
              "mark_read_menu"
            );
            applyReadStateToCache(client, workspaceId, state);
          } catch {
            failed += 1;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(READ_ALL_CONCURRENCY, targets.length) }, worker)
      );
      void client.invalidateQueries({ queryKey: ["read-state", workspaceId] });
      invalidate();
      return { marked: targets.length - failed, failed };
    },
    [workspaceId, client, invalidate]
  );

  /**
   * 메뉴 막대 「모두 읽음 처리」의 스레드 몫(#5690, 서버 #5689): 따라가는 스레드의 읽은 위치를 마지막 답글로 올린다.
   * 채널 읽음 위치(`markChannelsRead`)와 받은함 줄은 건드리지 않는다 — 스레드를 직접 읽을 때와 같은 범위다.
   * 응답 줄의 답글 몫(`followedUnreadReplyCount`)만 캐시의 채널 줄에 바로 끼우고(채널 위치·멘션 수는 캐시 값을 지킨다), `hasMore`면 같은 요청을 되부른다
   * (`THREAD_READ_ALL_MAX_CALLS`번 안에서). 서버가 이 길을 모르면(404·405) 아무것도 하지 않고 `unsupported`로 돌려준다 —
   * 지금처럼 답글 몫이 남는다. 그 밖의 실패는 `failed`이고, 이미 읽은 만큼은 캐시에 남으며 다시 누를 수 있다.
   */
  const markFollowedThreads = useCallback(async () => {
    let marked = 0;
    let outcome: "done" | "partial" | "failed" | "unsupported" = "done";
    try {
      for (let call = 0; ; call += 1) {
        if (call >= THREAD_READ_ALL_MAX_CALLS) {
          outcome = "partial";
          break;
        }
        const page = await markFollowedThreadsRead(workspaceId);
        marked += page.markedThreadCount;
        for (const row of page.readStates) applyFollowedThreadShareToCache(client, workspaceId, row);
        if (!page.hasMore) break;
      }
    } catch (error) {
      outcome =
        error instanceof ApiError && (error.status === 404 || error.status === 405)
          ? "unsupported"
          : "failed";
    }
    void client.invalidateQueries({ queryKey: ["read-state", workspaceId] });
    invalidate();
    return { marked, outcome };
  }, [workspaceId, client, invalidate]);

  /** 팀 기억 관리자 알림 줄을 눌렀거나 거두기를 마쳤을 때 읽음으로 보낸다(#7381 · #7412). */
  const markTeamMemoryNoticeRead = useCallback(
    async (notice: TeamMemoryAdminNotice) => {
      if (notice.readAtMs !== null) return;
      try {
        const done = await markInboxItemRead(workspaceId, notice.id);
        client.setQueriesData<InboxCache>(
          { queryKey: ["inbox", workspaceId] },
          (data) =>
            patchTeamMemoryNoticeRead(data, notice.id, done.readAtMs, done.unreadCount)
        );
        invalidate();
        // 「나에게 필요한 일」의 수는 따로 읽은 응답에서 센다(`useWorkConfirmations`).
        void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) });
      } catch {
        // 읽음 표시가 실패해도 허용 목록 이동이나 거두기 결과는 그대로 유지한다.
      }
    },
    [workspaceId, client, invalidate]
  );

  /** 팀원 호출 알림(G5)에서 확인 창 없이 즉시 팀 기억 허용을 거두고 목록·단건 캐시를 갱신한다(#7412). */
  const revokeTeamMemoryGrant = useCallback(
    async (agentId: string) => {
      const result = await revokeAgentTeamMemory(workspaceId, agentId);
      const listKey = agentTeamMemoryGrantsQueryKey(workspaceId);
      const singleKey = agentTeamMemoryGrantQueryKey(workspaceId, result.grant.agentId);
      client.setQueryData<AgentGrantList>(listKey, (prev) =>
        replaceListedGrant(prev, result.grant)
      );
      client.setQueryData<AgentTeamMemoryGrant>(singleKey, result.grant);
      void client.invalidateQueries({ queryKey: listKey });
      void client.invalidateQueries({ queryKey: singleKey });
      void client.invalidateQueries({ queryKey: ["inbox", workspaceId] });
      void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) });
      return result;
    },
    [workspaceId, client]
  );

  return {
    markRead,
    markUnread,
    markAllRead,
    markChannelsRead,
    markFollowedThreads,
    markTeamMemoryNoticeRead,
    revokeTeamMemoryGrant,
  };
}
