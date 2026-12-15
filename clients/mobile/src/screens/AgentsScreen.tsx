import {useFormatMessage} from '../i18n/useFormatMessage';
import {AgentUsageStatus, useAgentUsage} from '../features/agents/AgentUsage';
import {agentUsageLine, usageForAgent} from '@momo/core/features/settings/agentUsage';
import React, {useCallback, useMemo} from 'react';
import {FlatList, Pressable, StyleSheet, Text, View} from 'react-native';
import {
  EmptyState,
  LoadingState,
  NoticeBlock,
  Screen,
  ScreenHeader,
  Sentence,
  TapRow,
} from '../design/atoms';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {LoadFailureBox, LoadFailureLine} from '../features/connection/LoadFailureBox';
import {useReadFailureOf} from '../features/connection/readFailure';
import {ShellConnectionStrip} from '../features/connection/ShellConnectionStrip';
import {PULL_FILL, usePullRefresh} from '../design/refresh';
import {font, line, radius, slopTo, space, type Palette} from '../design/tokens';
import {useStyles} from '../design/theme';
import {RUNNING_SESSION_PILL} from '@momo/core/features/agents/agentOps';
import {
  agentTurnBadgeCopy,
  turnStaleSentence,
  unknownAgentName,
} from '@momo/core/features/agents/turnCopy';
import {
  memberFor,
  memberNameParts,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {Avatar} from '../features/conversation/Avatar';
import {defaultIdentityStatusKey} from '@momo/core/features/workspace/avatar';
import {
  agentRowMeta,
  buildAgentRows,
  type AgentRow,
} from '../features/agents/rows';
import {AgentLivenessLabel} from '../features/agents/AgentLivenessLabel';
import {useAgentLiveness} from '../features/agents/useAgentLiveness';
import {livenessView} from '@momo/core/features/agents/liveness';
import {useWorkSessions} from '../features/agents/queries';
import {
  AgentTurnBadge,
  AgentTurnStaleNotice,
} from '../features/agents/turnSurfaces';
import {
  agentTurnsForMember,
  useAgentWorkingSignals,
  withApprovalWaits,
} from '../features/agents/workingSignal';
import {useWorkspaceApprovalWaits} from '../features/conversation/usePendingApprovals';
import {useChannels, useDirectory} from '../features/workspace/queries';
import {useRealtime} from '../realtime/RealtimeProvider';
import {useSession} from '../session/useSession';

// =============================================================================
// 에이전트 — everyone in this workspace who is not a person.
//
// This tab is the whole point of goal RN-A1. Before it, the phone could talk to
// an agent and nothing else: no way to see whether it was awake, what it was
// doing, or where it could be reached. That is a chat with a bot in it, which is
// the shape ADR-0101 refused; the server has carried the other half for months
// (진단 2026-08-03: agents 7경로 · work-sessions 5경로, 모바일 표면 0).
//
// ## Agents are members, and this list proves it rather than working around it
//
// The rows come from `GET …/roster` with no agent-specific list endpoint
// anywhere in sight (하드 불변식: 에이전트=member). `agentMembers` — the web
// hub's own filter — decides which roster rows land here, so the two clients
// cannot disagree about who exists.
//
// ## What a row can and cannot say — and what it stopped asking (goal RN-C1)
//
// 상태 used to need a SECOND request per agent, because the roster carried no
// pause state. That request is authorised per agent, so an ordinary member
// collected one 403 per row and the list honestly read 상태를 볼 수 없음 —
// having spent N round trips to learn it could not answer.
//
// goal SRV-R2 put the same `agent_profile.paused` column on the roster
// projection, so this screen asks nothing extra at all: three requests, none of
// them proportional to the number of agents. The 상태를 볼 수 없음 arm is still
// here and still reachable — against a server whose roster does not carry the
// field — which is the point. What went away is the cost, not the honesty.
//
// ## 작업 중, at last — and still not the same fact as 세션 실행 중 (goal RN-T2)
//
// #980 left this screen able to say 세션 실행 중 and nothing more, with a note
// saying 작업 중 was the web's word for an open realtime TURN "which this client
// cannot observe". `AgentWorkingRail` observes it now, so the word arrives — and
// the two stay side by side rather than merging, because they diverge in both
// directions: a running work session with no open turn is an idle terminal, and
// an open turn with no session is an agent answering a message. Merging them
// would make each one wrong half the time.
//
// The badge is 승인 대기 whenever any of this agent's turns is parked on a
// decision, which is the ONE state on this row a person has to act on. It is
// never 작업 중: an indicator that treats the two alike tells the reader to wait
// for the agent while the agent is waiting for the reader.
// =============================================================================

export default function AgentsScreen({
  onOpenAgent,
  onOpenHostedList,
  onBack,
  active = true,
}: {
  onOpenAgent: (agent: {
    memberId: string;
    displayName: string;
    handle: string;
  }) => void;
  /**
   * 호스티드 연결 관전으로 들어가는 문 (goal HAP-UX3). 이 탭에 두는 이유는 그
   * 연결들의 전용 에이전트가 곧 이 목록의 멤버이기 때문이다 — 「Bring your hosted
   * agent」로 들인 것도 결국 에이전트다.
   */
  onOpenHostedList: () => void;
  /**
   * FAB 시트의 「에이전트 부르기」가 여는 층이 된 뒤의 나가는 길 (ADR-0189 D1).
   * 탭이던 때는 없었다.
   */
  onBack?: () => void;
  /**
   * 지금 이 층이 맨 위에 보이는가 (#3992). 층은 닫혀도 마운트된 채 숨기만 하므로, 당겨서 새로고침의 실패 안내
   * (「화면을 떠날 때까지」 남는다)는 이 값이 거짓이 될 때 거둔다. 기본 `true`: 셸 밖 하네스·시험에서는 「안 보인다」가
   * 조용한 기본이 되지 않게.
   */
  active?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {workspaceId} = useSession();
  const formatMessage = useFormatMessage();
  const usageQuery = useAgentUsage(workspaceId);
  const directoryQuery = useDirectory(workspaceId);
  const channelsQuery = useChannels(workspaceId);
  const sessionsQuery = useWorkSessions(workspaceId);

  const members = directoryQuery.directory.members;

  // 이 목록이 부르는 요청은 셋이고, **에이전트 수에 비례하는 것은 하나도 없다**
  // (goal RN-C1). 예전에는 pause 상태 하나를 얻으려고 에이전트마다 프로필을
  // 읽었고, 그 라우트는 게이트 뒤라 일반 멤버에게는 행마다 403이었다 — 목록이
  // 자기가 그릴 수 없는 것을 N번 물어본 셈이다. 명부가 그 컬럼을 실어 준 뒤로는
  // 아무것도 더 묻지 않는다.
  const rows = useMemo(
    () =>
      buildAgentRows({
        members,
        channels: channelsQuery.groups.channels,
        dms: channelsQuery.groups.dms,
        sessions: sessionsQuery.data,
        formatMessage,
      }),
    [members, channelsQuery.groups, sessionsQuery.data, formatMessage],
  );

  // The ROSTER is this list. Without it there are no rows at all, so its failure
  // is the screen's failure — unlike the ledger, which only costs the 작업 진행
  // 중 fragment and says so on its own line.
  const loading = directoryQuery.isLoading;
  const failed = directoryQuery.isError;

  // ---- 읽기가 실패했을 때: 받아 둔 목록·숫자는 지우지 않고, 같은 원인은 한 곳(띠)만 말한다 (#5285, 검증 5a ⑤) -------------
  // 예전에는 서버에 닿지 못하면 띠 + 사용량 카드의 오류 + 목록 자리의 오류 상자가 같은 원인을 세 겹으로 되풀이했고, 받아 둔 명부가 있어도 목록이 상자로 바뀌었다
  // (react-query 는 다시 읽기가 실패해도 마지막 `data` 를 남긴다). 이제:
  //   · 받아 둔 명부가 있다: 목록은 그대로(행의 사용량 줄도 받아 둔 숫자 그대로). 띠가 같은 원인을 말하면 더할 말이 없고, 띠가 침묵이면 목록 위 한 줄(제목 + 다시 시도).
  //   · 받아 둔 명부가 없다: 상자(제목 + 다시 시도, 이유는 띠가 침묵일 때만). 기기가 꺼져 읽기가 **멈춘** 채라면 오류 객체가 없어도 그렇다 - 「아직 에이전트가 없습니다」는 거짓이다.
  //   · 사용량 카드·세션 고지: 띠가 **같은 원인**을 말하는 동안은 서지 않는다(받아 둔 숫자가 있으면 그 줄은 그대로).
  const rosterCached = directoryQuery.data !== undefined;
  const rosterPaused = !rosterCached && directoryQuery.isPaused;
  const showRosterFailure = !rosterCached && (failed || rosterPaused);
  const readFailureOf = useReadFailureOf();
  const rosterFailure = readFailureOf(directoryQuery.error ?? null);
  const usageSpoken =
    (usageQuery.isError || usageQuery.isPaused) &&
    readFailureOf(usageQuery.isError ? usageQuery.error : null).spoken;
  const sessionsSpoken = readFailureOf(sessionsQuery.error ?? null).spoken;
  const retryRoster = () => {
    void directoryQuery.refetch();
  };

  // ---- the live half (goal RN-T2) ------------------------------------------
  // No ticking clock here, deliberately — unlike the conversation screen, which
  // prints an elapsed number and therefore needs one.
  //
  // This row prints WORDS only (`agentTurnBadgeCopy` carries no digits; that is
  // a measurement the web sidebar made about a 240px row and the phone inherits
  // the shape). What it needs is a render whenever the truth changed, and the
  // store already causes one on every publish and every clear. The TTL still has
  // to be applied at render time, which the wall clock read here does for free.
  //
  // The one gap a 1Hz tick would close — a signal aging past the TTL while the
  // store sits quiet — is closed by the rail's own 15s sweep, which deletes the
  // entry and emits. This tab stays MOUNTED behind the other two once visited,
  // so a per-second re-render of the whole list would run forever, in the
  // background of a screen nobody is looking at, to shave a window off a word
  // that would not change.
  const railSignals = useAgentWorkingSignals();
  const approvalWaitList = useWorkspaceApprovalWaits();
  const {status: railStatus} = useRealtime();

  // 당겨서 새로고침 (goal RN-B4b / #1026). 이 화면이 서 있는 세 조회를 그대로
  // 다시 부른다 — 새 경로가 아니라 이미 있는 것들의 새 입구다. 명부가 이 목록의
  // 존재 자체이고, 채널은 각 행의 「어디서 만나나」이고, 작업 세션은 「지금 무엇을
  // 하고 있나」다. 셋 중 하나만 새로고침하면 화면의 절반이 낡은 채로 남는다.
  //
  // 재조회 함수만 따로 집는다. `useDirectory`/`useChannels` 는 `{...query, …}` 를
  // 돌려주므로 객체 자체는 렌더마다 새 신원이고, 그것을 의존성으로 두면 이 콜백이
  // 매 렌더 새로 만들어진다 — 이 파일 옆에서 `useInbox` 가 같은 이유로 같은 주석을
  // 달고 있다. `refetch` 는 react-query 가 안정적으로 유지한다.
  const refetchDirectory = directoryQuery.refetch;
  const refetchChannels = channelsQuery.refetch;
  const refetchSessions = sessionsQuery.refetch;
  const refetchUsage = usageQuery.refetch;
  const {refreshControl, scrollProps, notice} = usePullRefresh(
    useCallback(
      () =>
        Promise.all([refetchDirectory(), refetchChannels(), refetchSessions(), refetchUsage()]),
      [refetchDirectory, refetchChannels, refetchSessions, refetchUsage],
    ),
    'agents-refresh',
    {active},
  );
  const nowMs = Date.now();
  // 승인 원장이 레일보다 이긴다(#3738, 대화 화면의 자리표시·레일과 같은 덮어쓰기 — #5066·#5085). 서버는 승인에 걸린 run 을 레일 프레임으로
  // 알리지 않아서(중간 프레임은 늘 `running`) 레일만 보면 사람을 기다리는 에이전트도 「작업 중」이다. 이 목록은 에이전트 기준이라
  // 열린 턴을 채널 너머로 읽으므로, 덮은 목록을 한 번 만들어 행마다 같은 것을 읽는다.
  const signals = withApprovalWaits(railSignals, approvalWaitList, nowMs);
  const railLive = railStatus === 'connected';

  return (
    <Screen>
      <ScreenHeader
        title="에이전트"
        subtitle="이 워크스페이스에서 일하는 에이전트"
        onBack={onBack}
        backLabel="에이전트 목록 닫기"
        titleTestID="agents-title"
        right={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="호스티드 연결 보기"
            onPress={onOpenHostedList}
            hitSlop={slopTo(line.meta)}
            style={({pressed}) => [styles.hostedEntry, pressed && styles.hostedEntryPressed]}
            testID="agents-open-hosted">
            <Text style={styles.hostedEntryLabel}>호스티드 연결</Text>
          </Pressable>
        }
      />

      {/* 셸 띠(#5222): 기기 오프라인·서버에 닿지 못함이면 홈·받은함과 같은 문장·같은 단추로 여기서도 말한다. 바로 아래 `AgentTurnStaleNotice`
          는 이 화면의 줄이다: 소켓이 붙어 있지 않으면 어떤 원인이든 「에이전트 진행이 낡았을 수 있다」는 **결과**를 말한다. 띠는 원인(오프라인·서버)을,
          이 줄은 결과를 말한다. 실시간만 끊긴 원인은 이 줄만 말한다(셸 띠는 말하지 않는다). */}
      <ShellConnectionStrip />

      {/* 끊긴 것을 화면에서 말한다 (2R H2). 배지가 회색으로 내려앉는 것만으로는
          부족하다 — 무색은 「열린 턴이 없음」의 모양이기도 해서, 끊긴 화면과
          조용한 화면이 구별되지 않았다. */}
      {railLive ? null : <AgentTurnStaleNotice testID="agents-offline" />}

      {sessionsQuery.isError && !failed && !sessionsSpoken ? (
        <NoticeBlock
          headline="작업 세션은 불러오지 못했습니다."
          detail="목록과 상태는 그대로입니다. 실행 중인 세션만 지금 알 수 없습니다."
          testID="agent-sessions-error"
        />
      ) : null}

      {/* 당겨서 새로고침이 실패했다는 한 줄(#3992). 시간으로 사라지지 않는다. */}
      {notice}
      <AgentUsageStatus causeSpoken={usageSpoken} />

      {/* 받아 둔 명부가 있는데 다시 읽기가 실패했다: 목록은 그대로 두고, 띠가 같은 원인을 말하지 않을 때만 위에서 한 줄 말한다. */}
      {failed && rosterCached && !rosterFailure.spoken ? (
        <LoadFailureLine
          titleKey={CONNECTION_KEYS.loadAgentRosterTitle}
          onRetry={retryRoster}
          testID="agents-error-line"
        />
      ) : null}

      {loading ? (
        <LoadingState
          label="에이전트 목록을 불러오는 중입니다."
          testID="agents-loading"
        />
      ) : showRosterFailure ? (
        <LoadFailureBox
          titleKey={CONNECTION_KEYS.loadAgentRosterTitle}
          failure={rosterFailure}
          onRetry={retryRoster}
          testID="agents-error"
        />
      ) : rows.length === 0 ? (
        <EmptyState
          headline="아직 에이전트가 없습니다."
          detail="에이전트를 만드는 것은 데스크탑에서 할 수 있어요."
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="agents-empty"
        />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={row => row.key}
          renderItem={({item}) => (
            <Row
              row={item}
              usage={!usageQuery.data ? null : (() => {
                const row = usageForAgent(usageQuery.data, item.memberId);
                if (!row) return null;
                const brain = directoryQuery.directory.members.find(member => member.id.toLowerCase() === item.memberId.toLowerCase())?.brain;
                return formatMessage('settings.agentUsage.titleLine', {line: agentUsageLine(formatMessage, row, brain)});
              })()}
              directory={directoryQuery.directory}
              turn={agentTurnBadgeCopy(
                agentTurnsForMember(signals, item.memberId, nowMs),
                memberId =>
                  memberNameParts(
                    directoryQuery.directory,
                    memberId,
                    unknownAgentName(formatMessage),
                  ),
                formatMessage,
              )}
              railLive={railLive}
              onPress={() => onOpenAgent(item)}
            />
          )}
          contentContainerStyle={styles.listContent}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="agents-list"
        />
      )}
    </Screen>
  );
}

function Row({
  row,
  usage,
  directory,
  turn,
  railLive,
  onPress,
}: {
  row: AgentRow;
  usage: string | null;
  directory: Directory;
  /** The one open turn this agent has, in words, or null when it has none. */
  turn: ReturnType<typeof agentTurnBadgeCopy>;
  railLive: boolean;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  // The turn sentence is folded into the ROW's label, not left on the badge.
  // `TapRow` is a `Pressable` with its own `accessibilityLabel`, so its subtree
  // is one accessibility element and nothing inside it is announced separately —
  // a badge that only labelled itself would be silent. Same reason the ledger's
  // 작업 세션 count already rides `agentRowMeta` rather than its own pill.
  // 지금 살아 있는가(ADR-0200 D4)도 같은 이유로 행의 문장에 접는다: 행은 한 접근성
  // 요소라 안쪽 라벨은 따로 낭독되지 않는다.
  const {liveness, nowMs} = useAgentLiveness(row.memberId);
  const aliveText =
    liveness === null || liveness === undefined
      ? null
      : livenessView(liveness, nowMs, formatMessage).text;
  // 기본 신원(코메토)이 잠든 동안의 상태 글(#6826, 장면 K-10). 깨어났거나 서버가 판정을 적지 않았으면 없다.
  const asleepKey = defaultIdentityStatusKey(memberFor(directory, row.memberId));
  const asleepText = asleepKey ? formatMessage(asleepKey) : null;
  const known = asleepText ? `${row.accessibilityLabel}, ${asleepText}` : row.accessibilityLabel;
  const base = aliveText ? `${known}, ${aliveText}` : known;
  const label = turn
    ? `${base}, ${
        railLive ? turn.label : `${turn.label} ${turnStaleSentence(formatMessage)}`
      }`
    : base;
  return (
    <TapRow
      accessibilityLabel={usage ? `${label}, ${usage}` : label}
      onPress={onPress}
      testID={`agent-row-${row.memberId}`}>
      {/* The same mark the sidebar uses for an agent: the agent colour, on a
          dot rather than on an icon nobody has a name for. A row that looked
          like a person's would undo the one distinction this screen is for. */}
      {/* #3821: 점 대신 에이전트 아바타(사진, 없으면 이니셜). 모양이 에이전트(둥근 사각)를
          말하므로 사람 행으로 오해되지 않는다. 재워진 에이전트는 흐려진다. */}
      <View style={row.paused === true ? styles.avatarPaused : undefined}>
        <Avatar directory={directory} memberId={row.memberId} />
      </View>
      <View style={styles.rowText}>
        <View style={styles.rowTitleLine}>
          <Text style={styles.rowTitle} numberOfLines={1} ellipsizeMode="tail">
            {row.displayName}
          </Text>
          <Text style={styles.rowHandle} numberOfLines={1}>
            @{row.handle}
          </Text>
        </View>
        <Text style={styles.rowMeta} numberOfLines={2}>
          {agentRowMeta(row)}
        </Text>
        {asleepText ? (
          <Text style={styles.rowMeta} numberOfLines={2} testID={`agent-asleep-${row.memberId}`}>
            {asleepText}
          </Text>
        ) : null}
        {usage && <Sentence style={styles.rowMeta}>{usage}</Sentence>}
        {/* 「활성」 같은 연결 상태가 아니라 지금 살아 있는가. 서버가 모르는 에이전트에는
            아무것도 서지 않는다. */}
        <AgentLivenessLabel
          agentId={row.memberId}
          testID={`agent-liveness-${row.memberId}`}
        />
      </View>
      {/* Two pills, two facts, side by side and never merged.

          작업 중 / 승인 대기 is the open realtime TURN (this rail). 세션 실행 중
          is the work-session ledger. They diverge in both directions — an idle
          terminal is a session with no turn, and an agent answering a message is
          a turn with no session — so a row that showed only one of them would be
          wrong half the time. The core owns both strings, which is what stops
          the phone and the web from drifting into different words for them. */}
      {turn ? (
        <AgentTurnBadge
          state={turn.state}
          text={turn.text}
          label={turn.label}
          live={railLive}
          testID={`agent-turn-${row.memberId}`}
        />
      ) : null}
      {row.runningCount > 0 ? (
        <View style={styles.workingPill}>
          <Text style={styles.workingPillText}>{RUNNING_SESSION_PILL}</Text>
        </View>
      ) : null}
    </TapRow>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  listContent: {paddingBottom: space.lg, ...PULL_FILL},
  // 재워진 에이전트는 흐려진다. 상태 문구가 이미 말하고 있으므로 이것은
  // 두 번째 신호이지 유일한 신호가 아니다 — 색만으로 말하지 않는다.
  avatarPaused: {opacity: 0.5},
  rowText: {flex: 1, gap: 2},
  rowTitleLine: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
  rowTitle: {fontSize: font.body, color: color.agent, flexShrink: 1},
  rowHandle: {fontSize: font.meta, color: color.textFaint, flexShrink: 1},
  rowMeta: {fontSize: font.meta, color: color.textMuted, lineHeight: 17},
  workingPill: {
    paddingHorizontal: space.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: color.okSurface,
    borderWidth: 1,
    borderColor: color.okBorder,
  },
  workingPillText: {fontSize: font.meta, color: color.ok, fontWeight: '600'},
  hostedEntry: {
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: color.border,
  },
  hostedEntryPressed: {backgroundColor: color.surfacePressed},
  hostedEntryLabel: {fontSize: font.meta, color: color.accentText, fontWeight: '600'},
});
