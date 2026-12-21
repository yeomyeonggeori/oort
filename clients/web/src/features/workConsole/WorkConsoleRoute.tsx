import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Cloud,
  CircleHelp,
  Laptop,
  PanelLeft,
  Server,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CHIP_CLASS } from "@/features/common/chip";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { loadCauseOf, loadFailureSentence } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import {
  EmptyInvite,
  InlineBanner,
  Skeleton,
} from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { messageAnchorPath } from "@/features/inbox/anchor";
import {
  channelLabel,
  memberFor,
  useChannels,
  useDirectory,
  type Directory,
} from "@/features/workspace/useWorkspace";
import {
  useWorkHosts,
  useWorkSessionRail,
  useWorkSessions,
} from "@/features/work/useWorkSessions";
import { WorkSessionDetail } from "@/features/work/WorkSessionDetail";
import {
  sortSessions,
  workSessionContinuityStatus,
} from "@momo/core/features/work/workSessionModel";
import {
  clockLabel,
  SESSION_STATUS_CLASS,
} from "@momo/core/features/work/workSessionFormat";
import { useTickingNow } from "@/features/agents/agentWorkingSignal";
import {
  uuidEq,
  type Channel,
  type WorkHost,
  type WorkSession,
} from "@momo/core/lib/api";
import {
  workConsoleLocation,
  workConsoleSessionPath,
  type WorkConsoleLocation,
} from "./model";
import { BlockedReason } from "@/features/common/BlockedReason";
import { IconButton } from "@/design/ui/icon-button";

// =============================================================================
// 작업 콘솔 (#1289).
//
// 채널 우측의 `WorkPanel`이 이미 가진 세션 상세와 read-only 터미널을 그대로 쓰되,
// 목록의 범위를 워크스페이스 전체로 고정한 전용 목적지다. 이 파일은 프로젝트,
// 저장소, 브랜치, cwd를 만들거나 추측하지 않는다. 현 API가 가진 정직한 묶음은
// WorkSession ↔ WorkHost ↔ Channel뿐이고, 그보다 큰 계층은 별도 계약이 필요하다.
//
// T1/T2/T3는 상태 칩과 나란히 합치지 않는다. 상태는 "지금 무엇을 하는가",
// 위치는 "어디서 도는가"라는 서로 다른 질문이며, 둘 다 글자와 아이콘으로 답한다.
//
// TC-1 (#1758) 공존: 헤더 터미널 아이콘은 채널 하단 도크다. 전역 세션 목록은
// 여기(`/work`)가 산다. 채널 우측 WorkPanel 은 표면 삭제되지 않았고, 이
// 라우트의 `open-work-panel` → `/c/:id?work-panel=1` 이 그 도달 경로다.
// 채널 컨텍스트의 관전 진입은 도크가 승계한다.
// =============================================================================

function LocationIcon({ location }: { location: WorkConsoleLocation }) {
  const className = "size-3";
  if (location.key === "t1") return <Laptop className={className} />;
  if (location.key === "t2") return <Server className={className} />;
  if (location.key === "t3") return <Cloud className={className} />;
  return <CircleHelp className={className} />;
}

function LocationBadge({ location }: { location: WorkConsoleLocation }) {
  return (
    <span
      className={cn(
        CHIP_CLASS,
        // 그릇은 --muted-soft 다 (#1515). 이 배지는 수명주기 칩과 **같은 행**에
        // 서고 그 행은 선택되면 --accent-soft, 가리키면 --surface-hover 로 바뀐다.
        // 앞 판의 --surface-hover 는 그 두 상태 중 하나와 정확히 같은 값이라,
        // 가리키는 순간 배지가 행에 녹았다(대비 1.00).
        "inline-flex items-center gap-1 bg-muted-soft text-ink-muted"
      )}
      data-testid="work-console-location"
      data-location={location.key}
    >
      <span aria-hidden="true">
        <LocationIcon location={location} />
      </span>
      {location.label}
    </span>
  );
}

function WorkConsoleRow({
  session,
  hosts,
  channelName,
  ownerName,
  selected,
  rowRef,
  onSelect,
}: {
  session: WorkSession;
  hosts: readonly WorkHost[] | undefined;
  channelName: string;
  ownerName: string;
  selected: boolean;
  rowRef: (element: HTMLAnchorElement | null) => void;
  onSelect: () => void;
}) {
  const location = workConsoleLocation(session, hosts);
  const status = workSessionContinuityStatus(session, hosts);
  const recentTime =
    session.endedAtMs !== undefined
      ? `종료 ${clockLabel(session.endedAtMs)}`
      : `시작 ${clockLabel(session.startedAtMs)}`;

  return (
    <li className="border-b border-line" data-testid="work-console-row">
      <Link
        ref={rowRef}
        to={workConsoleSessionPath(session.id)}
        onClick={onSelect}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex min-w-0 flex-col gap-1 px-4 py-2 focus-visible:focus-ring",
          selected
            ? "bg-accent-soft active:bg-surface-pressed"
            : "hover:bg-surface-hover active:bg-surface-pressed"
        )}
        data-session-id={session.id}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-body text-ink">
            {session.label}
          </span>
          <span
            className={cn(CHIP_CLASS, SESSION_STATUS_CLASS[status.key])}
            data-testid="work-console-status"
            data-status={status.key}
          >
            {status.label}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <LocationBadge location={location} />
          <span
            className="min-w-0 flex-1 truncate text-meta text-ink-muted"
            data-testid="work-console-host"
          >
            {location.host?.displayName ?? "실행하는 컴퓨터 정보 없음"}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2 text-meta text-ink-muted">
          <span
            data-numeric
            data-testid="work-console-time"
            className="shrink-0 font-mono text-timestamp text-ink-muted"
          >
            {recentTime}
          </span>
          <span
            className="min-w-0 flex-1 truncate"
            data-testid="work-console-meta"
          >
            {channelName} · {ownerName} · {session.tool}
          </span>
        </span>
      </Link>
    </li>
  );
}

export function WorkConsoleRoute() {
  const formatMessage = useFormatMessage();
  const { session: auth, workspaceId, connStatus } = useSession();
  const navigate = useNavigate();
  const offline = useOffline();
  const [params, setParams] = useSearchParams();
  // 「← 작업」은 언제나 「작업」 목록이다(세션을 몇 번 갈아탄 뒤에도). 열었던 줄·스크롤은 목록이 기억한 자리로 되찾는다.
  const backToWork = () => navigate("/work", { state: { restoreWork: true } });
  const selectedParam = params.get("session")?.trim() || null;
  // 직접 조작 동선을 달고 온 주소인가 (LIVE-5b). 채팅 표면의 `?work=&control=1`
  // 과 같은 부사이고, 여기서도 같은 일만 한다: 도착지에서 확인 단계를 무장할 뿐
  // 창을 열지 않는다. 두 목적지가 같은 주소 낱말에 다르게 반응하면, 링크를
  // 복사해 붙여넣은 사람은 어느 쪽에 떨어지느냐로 결과가 갈린다.
  //
  // **읽고 나면 주소에서 지운다** (#1193 규칙 · design-review M3). `?session=`
  // 은 자리를 가리키므로 남지만 `?control=` 은 **한 번의 의도**이고, 남겨 두면
  // 사람이 확인을 취소한 뒤에도 주소는 여전히 조작하러 왔다고 말한다 — 그리고
  // 새로고침 한 번에 취소한 확인이 다시 선다. 세션 id 에 매어 두는 이유는
  // 채팅 표면과 같다: 다른 행으로 옮겨 가면 그 의도는 따라가지 않아야 한다.
  const [controlIntentSessionId, setControlIntentSessionId] = useState<
    string | null
  >(null);
  const controlParam = params.get("control");
  useEffect(() => {
    if (controlParam !== "1") return;
    setControlIntentSessionId(selectedParam);
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("control");
        return next;
      },
      { replace: true }
    );
  }, [controlParam, selectedParam, setParams]);

  const sessionsQuery = useWorkSessions(workspaceId);
  const hostsQuery = useWorkHosts(workspaceId);
  const channelsQuery = useChannels(workspaceId);
  const directoryQuery = useDirectory(workspaceId);
  const sessions = useMemo(
    () => sortSessions(sessionsQuery.data ?? []),
    [sessionsQuery.data]
  );
  const selected =
    selectedParam === null
      ? null
      : sessions.find((session) => uuidEq(session.id, selectedParam)) ?? null;
  const rail = useWorkSessionRail(workspaceId, sessions, null);
  const live = !offline && connStatus === "connected";
  const nowMs = useTickingNow(
    live &&
      selected !== null &&
      sessions.some((session) => session.status === "running")
  );

  const channels = useMemo(
    () => [...channelsQuery.groups.channels, ...channelsQuery.groups.dms],
    [channelsQuery.groups]
  );
  const channelNameOf = useMemo(() => {
    const directory: Directory = directoryQuery.directory;
    return (id: string): string => {
      if (channelsQuery.data === undefined) {
        return channelsQuery.error === null ? "채널 확인 중" : "채널 조회 실패";
      }
      const channel: Channel | undefined = channels.find((candidate) =>
        uuidEq(candidate.id, id)
      );
      if (!channel) return "채널 정보 없음";
      if (channel.kind === "dm" && directoryQuery.data === undefined) {
        return directoryQuery.error === null
          ? "대화 상대 확인 중"
          : "대화 상대 조회 실패";
      }
      const label = channelLabel(formatMessage, channel, directory, auth.member.id);
      return channel.kind === "dm" ? label : `#${label}`;
    };
  }, [
    formatMessage,
    auth.member.id,
    channels,
    channelsQuery.data,
    channelsQuery.error,
    directoryQuery.data,
    directoryQuery.directory,
    directoryQuery.error,
  ]);
  // 채널 우측 WorkPanel 도달 (#1758). 헤더 터미널은 도크이므로 이 버튼이
  // WorkPanel 의 제품 진입점이다. 선택된 세션의 방만 가리킨다 — 고른 세션이
  // 없으면 명부 첫 항목으로 보내지 않는다 (화면이 「확인할 세션을 선택하세요」
  // 라고 말하는 동안 임의 채널을 여는 거짓 문을 만들지 않기 위해).
  const panelChannelId = selected?.channelId ?? null;

  const ownerNameOf = (memberId: string): string => {
    if (directoryQuery.data === undefined) {
      return directoryQuery.error === null
        ? "담당자 확인 중"
        : "담당자 조회 실패";
    }
    return (
      memberFor(directoryQuery.directory, memberId)?.displayName ??
      "담당자 정보 없음"
    );
  };

  const selectedLocation = useMemo(
    () =>
      selected === null
        ? null
        : workConsoleLocation(selected, hostsQuery.data),
    [hostsQuery.data, selected]
  );
  const showingDetail = selectedParam !== null;
  const projectionsPending =
    (sessionsQuery.isPending && sessionsQuery.data === undefined) ||
    (hostsQuery.isPending && hostsQuery.data === undefined);
  const projectionError = sessionsQuery.error ?? hostsQuery.error;
  const metadataError = channelsQuery.error ?? directoryQuery.error;
  // Refetch failure must not erase a projection already on screen. Offline is
  // exactly when the cached rows are most valuable; only a first read with no
  // usable projection replaces the list with the error state.
  const blockingProjectionError =
    (sessionsQuery.error !== null && sessionsQuery.data === undefined) ||
    (hostsQuery.error !== null && hostsQuery.data === undefined);
  const hasCachedProjection =
    sessionsQuery.data !== undefined && hostsQuery.data !== undefined;
  const [wideSessionId, setWideSessionId] = useState<string | null>(null);
  const detailWide =
    selected !== null &&
    wideSessionId !== null &&
    uuidEq(selected.id, wideSessionId);
  const rowRefs = useRef(new Map<string, HTMLAnchorElement>());
  const listRef = useRef<HTMLElement>(null);
  const previousSelectedParam = useRef(selectedParam);

  function clearSelection() {
    setWideSessionId(null);
    const next = new URLSearchParams(params);
    next.delete("session");
    setParams(next, { replace: true });
  }

  useEffect(() => {
    const previous = previousSelectedParam.current;
    previousSelectedParam.current = selectedParam;
    if (previous === null || selectedParam !== null) return;
    const row = rowRefs.current.get(previous.toLowerCase());
    const firstSurvivingRow = rowRefs.current.values().next().value;
    (row ?? firstSurvivingRow ?? listRef.current)?.focus();
  }, [selectedParam]);

  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="work-console-route">
      <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-2">
        <div className="min-w-0 break-keep">
          <div className="flex min-w-0 items-center gap-2">
            <SidebarDrawerToggle />
            {/* 「작업」의 세션 상세다(#5673): 돌아가는 길은 「작업」이고, 제목은 이 세션의 이름이다. */}
            <button
              type="button"
              onClick={backToWork}
              aria-label={formatMessage("desktop.workSession.backAria")}
              data-testid="work-console-back"
              className="flex h-control-sm shrink-0 items-center gap-1 rounded-md pe-2 ps-1 text-meta text-ink-muted press hover:bg-surface-hover focus-visible:focus-ring"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
              {formatMessage("desktop.workSession.backLabel")}
            </button>
            <h1
              className="min-w-0 truncate text-body font-semibold text-ink"
              title={selected?.label}
            >
              {selected?.label ?? formatMessage("desktop.workSession.pageTitle")}
            </h1>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <TryOnHeadSlot />
          {panelChannelId !== null && (
            <Button variant="secondary" size="sm" className="tap-target" asChild>
              <Link
                to={`/c/${panelChannelId}?work-panel=1`}
                data-testid="open-work-panel"
              >
                이 채널에서 작업 보기
              </Link>
            </Button>
          )}
          {sessionsQuery.data !== undefined && (
            <span
              className="shrink-0 text-meta text-ink-muted"
              data-testid="work-console-count"
            >
              <span data-numeric className="font-mono">
                {sessions.length}
              </span>
              개
            </span>
          )}
        </div>
      </header>

      {offline && (
        <InlineBanner
          tone="neutral"
          message={
            hasCachedProjection
              ? <BlockedReason frame="workStateStale" />
              : <BlockedReason frame="workStateNone" />
          }
          testId="work-console-offline"
        />
      )}

      {projectionError !== null && !blockingProjectionError && (
        <InlineBanner
          message={
            sessionsQuery.error !== null
              ? "작업 세션을 새로 확인하지 못했어요. 마지막 목록을 보여 줘요."
              : "실행 위치를 새로 확인하지 못했어요. 마지막으로 확인한 컴퓨터 정보를 보여 줘요."
          }
          actionLabel="다시 시도"
          onAction={() => {
            if (sessionsQuery.error !== null) void sessionsQuery.refetch();
            if (hostsQuery.error !== null) void hostsQuery.refetch();
          }}
          testId="work-console-stale-error"
        />
      )}

      {metadataError !== null && (
        <InlineBanner
          message={
            channelsQuery.error !== null && directoryQuery.error !== null
              ? "채널과 담당자 정보를 새로 확인하지 못했어요. 확인한 세션 정보는 그대로 둬요."
              : channelsQuery.error !== null
                ? "채널 정보를 새로 확인하지 못했어요. 확인한 세션 정보는 그대로 둬요."
                : "담당자 정보를 새로 확인하지 못했어요. 확인한 세션 정보는 그대로 둬요."
          }
          actionLabel="다시 시도"
          onAction={() => {
            if (channelsQuery.error !== null) void channelsQuery.refetch();
            if (directoryQuery.error !== null) void directoryQuery.refetch();
          }}
          testId="work-console-metadata-error"
        />
      )}

      {rail.uncovered.length > 0 && (
        <p
          className="border-b border-line px-4 py-1 text-meta text-ink-muted"
          data-testid="work-console-coverage"
        >
          실시간 표시 한도 때문에 일부 채널의 세션은 새로고침할 때 갱신돼요.
        </p>
      )}

      <div
        className="work-console-layout min-h-0 flex-1"
        data-detail={showingDetail ? "" : undefined}
        data-detail-wide={detailWide ? "" : undefined}
      >
        <section
          id="work-console-session-list"
          ref={listRef}
          tabIndex={-1}
          aria-labelledby="work-console-list-title"
          data-work-console-list=""
          className="min-h-0 min-w-0 overflow-y-auto border-e border-line focus-visible:focus-ring"
        >
          <h2
            id="work-console-list-title"
            className="px-4 pb-1 pt-3 text-meta font-semibold text-ink-muted"
          >
            {formatMessage("desktop.workSession.listTitle")}
          </h2>
          {projectionsPending ? (
            <Skeleton ready={false} rows={6} className="p-4" />
          ) : blockingProjectionError ? (
            // 목록 자리가 통째로 비었다(받아 둔 것 없음): 무엇을 못 불러왔는지 + 원인 + 다시 시도(#5279 B).
            <LoadFailureBox
              titleKey={
                sessionsQuery.error !== null
                  ? CONNECTION_KEYS.loadWorkSessionsTitle
                  : CONNECTION_KEYS.loadWorkLocationsTitle
              }
              cause={loadCauseOf(projectionError)}
              onRetry={() => {
                if (sessionsQuery.error !== null) void sessionsQuery.refetch();
                if (hostsQuery.error !== null) void hostsQuery.refetch();
              }}
              testId="work-console-error"
            />
          ) : sessions.length === 0 ? (
            <EmptyInvite
              headline="아직 작업 세션이 없어요."
              detail="에이전트가 작업을 시작하면 실행 위치와 상태가 여기에 쌓여요."
              testId="work-console-empty"
            />
          ) : (
            <ul data-testid="work-console-list">
              {sessions.map((session) => (
                <WorkConsoleRow
                  key={session.id}
                  session={session}
                  hosts={hostsQuery.data}
                  channelName={channelNameOf(session.channelId)}
                  ownerName={ownerNameOf(session.memberId)}
                  selected={uuidEq(session.id, selected?.id)}
                  onSelect={() => setWideSessionId(null)}
                  rowRef={(element) => {
                    const key = session.id.toLowerCase();
                    if (element) rowRefs.current.set(key, element);
                    else rowRefs.current.delete(key);
                  }}
                />
              ))}
            </ul>
          )}
        </section>

        <section
          aria-label="작업 세션 상세"
          data-work-console-detail=""
          className="flex min-h-0 min-w-0 flex-col bg-pane"
        >
          {projectionsPending && showingDetail ? (
            <Skeleton ready={false} rows={7} className="p-4" />
          ) : blockingProjectionError && showingDetail ? (
            // 단추가 「목록으로」라 다시 시도가 아니다: 문장은 다음 행동까지 말한다(`withAction` 거짓). 좁은 폭에서는 목록 칸이 숨어 이 줄이 이유를 홀로 진다.
            <InlineBanner
              quiet
              message={loadFailureSentence(
                formatMessage,
                CONNECTION_KEYS.loadWorkSelectedSessionTitle,
                loadCauseOf(projectionError),
                false
              )}
              actionLabel="목록으로"
              onAction={clearSelection}
              testId="work-console-detail-error"
            />
          ) : selected !== null && selectedLocation !== null ? (
            <>
              <div
                className="flex min-w-0 items-center justify-between gap-2 border-b border-line px-4 py-2"
                data-testid="work-console-detail-location"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <LocationBadge location={selectedLocation} />
                  <span className="min-w-0 truncate text-meta text-ink-muted">
                    {selectedLocation?.host?.displayName ?? "실행하는 컴퓨터 정보 없음"}
                  </span>
                </span>
                <IconButton
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setWideSessionId(detailWide ? null : selected.id)
                  }
                  aria-pressed={detailWide}
                  // 낭독 이름은 하나로 고정하고 눌림은 `aria-pressed`만 말한다(#6871). 풍선(`aria-hidden`)은 그대로 다음 동작을 말한다.
                  label={formatMessage("desktop.workConsole.expandDetail")}
                  tooltip={formatMessage(
                    detailWide
                      ? "desktop.workConsole.showSessionList"
                      : "desktop.workConsole.expandDetail"
                  )}
                  tooltipSide="bottom"
                  tooltipClassName="pane-wide-toggle"
                  aria-controls="work-console-session-list"
                  data-testid="work-console-detail-wide"
                  className="pane-wide-toggle rounded-md text-ink-muted"
                >
                  {/* 아이콘은 하나다(#3280): 눌린 상태에 따라 바뀌는 것은 풍선 글뿐이고 낭독 이름은 고정이다(#6871).
                      좌측 사이드바 접기 단추(제목줄)와 같은 28px 계열이고, 의미가 「접기」가
                      아니라 「확대」라 모양만 좌측 패널 아이콘 한 개로 고정한다. */}
                  <PanelLeft className="size-4" aria-hidden="true" />
                </IconButton>
              </div>
              <WorkSessionDetail
                session={selected}
                hosts={hostsQuery.data}
                directory={directoryQuery.directory}
                channelName={channelNameOf(selected.channelId)}
                liveEvents={rail.liveEvents}
                controlFrames={rail.controlFrames}
                live={live}
                nowMs={nowMs}
                headingLevel={2}
                routeHeader
                wide={detailWide}
                onWideChange={(nextWide) =>
                  setWideSessionId(nextWide ? selected.id : null)
                }
                onBack={clearSelection}
                openingThread={false}
                controlIntent={uuidEq(
                  controlIntentSessionId ?? undefined,
                  selected.id
                )}
                onControlIntentConsumed={() => setControlIntentSessionId(null)}
                onOpenThread={() =>
                  navigate(
                    messageAnchorPath(
                      selected.channelId,
                      selected.rootMessageId
                    )
                  )
                }
                threadActionCopy={{
                  idle: "대화에서 세션 찾기",
                  busy: "대화로 이동 중",
                }}
                onResumed={(resumedId) => {
                  void sessionsQuery.refetch();
                  setParams(
                    { session: resumedId.toLowerCase() },
                    { replace: true }
                  );
                }}
              />
            </>
          ) : showingDetail ? (
            <InlineBanner
              message="이 작업 세션을 찾지 못했어요. 목록이 바뀌었거나 주소가 잘못됐을 수 있어요."
              actionLabel="목록으로"
              onAction={clearSelection}
              testId="work-console-not-found"
            />
          ) : (
            <EmptyInvite
              headline="확인할 세션을 골라 주세요."
              detail="상태와 실행 위치를 비교한 뒤 진행 내역이나 터미널 관전을 열 수 있어요."
              testId="work-console-detail-empty"
            />
          )}
        </section>
      </div>
    </div>
  );
}
