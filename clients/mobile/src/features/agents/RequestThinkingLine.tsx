import type {AgentRunProgress} from '@momo/core/lib/api';
import {
  isOpenRunPhase,
  requestWord,
  runPhaseLabel,
  serverFactsOf,
  turnsAheadWord,
  approvalEndState,
} from '@momo/core/features/agents/runPhase';
import {railWord} from '@momo/core/features/agents/activityRail';
import {agentLabel, unknownAgentName} from '@momo/core/features/agents/turnCopy';
import {
  ledgerRows,
  RUN_LEDGER_LIMIT_SENTENCE,
} from '@momo/core/features/agents/runLedger';
import {
  appendProgress,
  openWorkLog,
  type WorkLog,
} from '@momo/core/features/agents/workLog';
import {
  runReportChipParts,
  runReportChipText,
  runReportSummary,
  type RunReportSummary,
} from '@momo/core/features/agents/workReport';
import {
  requestBundleState,
  runBundleSnapshot,
} from '@momo/core/features/timeline/requestBundle';
import {
  memberFor,
  memberNameParts,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {useQuery} from '@tanstack/react-query';
import React, {useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  Animated,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {CONV_ICON_SIZE, CONV_ICONS} from '../../design/icons';
import {EASE_OUT, REQUEST_SLOT_FOLD_MS} from '../../design/motion';
import {
  font,
  line,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {useSession} from '../../session/useSession';
import {Avatar} from '../conversation/Avatar';
import {RespondingDots} from './RespondingDots';
import {
  RUN_LEDGER_POLL_MS,
  runLedgerQueryOptions,
  useRunLedgerFrames,
} from './runLedgerQuery';
import {RunLedgerSheet} from './RunLedgerSheet';
import {WaitingSightContext, type RequestQuiet} from './workBelow';

/**
 * 한 줄과 표적을 함께 예약해요. #4620 입력창 레일(`ActivityRail`)과 표적은 같은 44예요. 높이는 연결하지 않았어요: 레일은 도크의 흐름 안에서
 * 칸이 줄 상자 하나(`CONV.agentRailSlot`)이고 44는 손가락 슬롭이 채우는 반면, 이 줄은 목록 안의 행이라 칸이 곧 표적(44)이에요.
 */
/** 내 글에 딸릴 때(#6413) 줄이 말풍선과 같은 오른쪽 끝에 서는 자리. */
const THINKING_END = {alignSelf: 'flex-end'} as const;
export const REQUEST_THINKING_HEIGHT = TOUCH_TARGET;
const STREAM_LIMIT =
  '흐르는 글과 도구 호출은 저장하지 않아요. 이 칸을 연 뒤에 도착한 것만 보여요.';

/** 가져간 뒤 소식이 끊긴 일의 말. 1분이 안 됐으면 없다. 1:1의 맨 아래 줄도 이 말을 한다(#8126). */
export function silentWord(facts: Pick<AgentRunProgress, 'leaseState' | 'lastEventAtMs'>, nowMs: number): string | undefined {
  const minutes = facts.lastEventAtMs === undefined ? 0 : Math.floor((nowMs - facts.lastEventAtMs) / 60_000);
  return facts.leaseState === 'stale' && minutes > 0 ? `${minutes}분째 소식 없음` : undefined;
}

function thinkingActive(progress: AgentRunProgress): boolean {
  return (
    isOpenRunPhase(progress.phase) &&
    ['thinking', 'approval', 'executing'].includes(
      requestBundleState({...runBundleSnapshot(progress), run: progress}),
    )
  );
}

function requestThinkingWord(
  progress: AgentRunProgress,
  formatMessage: ReturnType<typeof useFormatMessage>,
): string {
  if (progress.phase === 'queued') return railWord('received', formatMessage);
  if (progress.phase === 'claimed') return railWord('claimed', formatMessage);
  if (progress.phase === 'paused') return railWord('paused', formatMessage);
  if (
    progress.phase === 'timed_out' &&
    approvalEndState(progress.endReason) === null
  )
    return runPhaseLabel(serverFactsOf(progress), formatMessage);
  return requestWord(
    requestBundleState({...runBundleSnapshot(progress), run: progress}),
    formatMessage,
  );
}

/** 아직 원장을 못 읽었을 때의 요약 재료: 시간만 말하고 에이전트 보고 숫자는 지어내지 않아요(웹 `RequestThoughtLine`과 같아요). */
const NO_REPORT: RunReportSummary = {stages: 0, kinds: []};

/**
 * 끝난 요청의 요약 칩 재료(#4658, 웹 `RequestThoughtLine`과 같은 말): 「13분 · 단계 6 · 명령 12」 + 꼬리표 「에이전트 보고」. 걸린 시간은
 * 서버 시계의 사실이고 그 뒤 숫자는 에이전트가 스스로 알린 것이라 끝에 꼬리표가 붙어요. oort가 잰 도구 호출은 출처가 달라 섞지
 * 않아요(#4654). 열린 run이거나 끝난 시각을 모르면 null이에요(시간을 지어내지 않아요).
 */
function requestThinkingChip(
  progress: AgentRunProgress,
  report: RunReportSummary | null,
  formatMessage: ReturnType<typeof useFormatMessage>,
): {body: string; tail: string | null; text: string} | null {
  if (isOpenRunPhase(progress.phase) || progress.finishedAtMs === undefined) {
    return null;
  }
  const duration = Math.max(
    0,
    progress.finishedAtMs - (progress.startedAtMs ?? progress.createdAtMs),
  );
  const summary = report ?? NO_REPORT;
  return {
    ...runReportChipParts(duration, summary, formatMessage),
    text: runReportChipText(duration, summary, formatMessage),
  };
}

export function RequestThinkingLine({
  progress,
  directory,
  nowMs,
  end,
  requesterId,
  quiet,
}: {
  progress?: AgentRunProgress;
  directory: Directory;
  nowMs: number;
  /** 내 글에 딸릴 때(#6413): 말풍선과 같은 오른쪽 끝에 서는 폭 상한. 없으면 예전 그대로(폭 전체). */
  end?: number;
  /** 트리거 메시지 작성자. 작업 기록 시트의 따라보기 자격 판정에 전달한다. */
  requesterId?: string;
  /** 맨 아래 줄이 이 일을 말하는 동안(#8126) 이 줄은 말하지 않는다. `folded`면 칸까지 접고, `held`면 빈 칸만 선다(`workBelow.ts`). */
  quiet?: RequestQuiet;
}): React.JSX.Element {
  const {fontScale} = useWindowDimensions();
  const formatMessage = useFormatMessage();
  // Dynamic Type가 바뀔 때 한 번만 새 예약 높이가 돼요. 국면·단계는 높이를 바꾸지 않아요.
  const height = Math.max(
    REQUEST_THINKING_HEIGHT,
    line.label * Math.min(fontScale, BAR_CONTROL_MAX_SCALE) + space.sm * 2,
  );
  // 맨 아래 줄이 이미 말한 낱말. 줄이 다시 설 때 같은 낱말이면 읽지 않고, 끝처럼 바뀐 낱말만 한 번 읽는다.
  const heard = useRef<string | null>(null);
  if (quiet === 'folded' && progress !== undefined) heard.current = requestThinkingWord(progress, formatMessage);
  const body =
    progress?.ours !== undefined ? (
      <WaitingBody progress={progress} directory={directory} height={height} end={end !== undefined} />
    ) : progress ? (
      <ThinkingBody
        key={progress.id}
        progress={progress}
        directory={directory}
        nowMs={nowMs}
        height={height}
        end={end !== undefined}
        requesterId={requesterId}
        hushed={quiet !== undefined}
        heard={heard.current}
      />
    ) : null;
  // 접히는 동안에는 마지막으로 하던 말이 옅어지며 함께 접힌다.
  const said = useRef<React.ReactNode>(null);
  if (quiet !== 'folded') said.current = body;
  const {folding, open} = useSlotFold(quiet === 'folded', said.current !== null);
  if (quiet === 'folded' && !folding) return <View testID="request-thinking-slot" />;
  return (
    <Animated.View
      {...(folding ? FOLDED_AWAY : null)}
      style={[
        end !== undefined && {...THINKING_END, maxWidth: end},
        folding ? [CLIPPED, {opacity: open, height: open.interpolate({inputRange: [0, 1], outputRange: [0, height]})}] : {minHeight: height},
      ]}
      testID="request-thinking-slot">
      {said.current}
    </Animated.View>
  );
}

const CLIPPED = {overflow: 'hidden'} as const;
/** 접히는 칸은 눌리지도 읽히지도 않는다. */
const FOLDED_AWAY = {pointerEvents: 'none', accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants'} as const;

/**
 * 칸의 접힘. **말하던 칸만** 움직인다. 빈 칸은 바로 접힌다: 그 자리에 맨 아래 줄이 서고, 남는 차이만큼은 목록이 끝을 따라가며 부드럽게 옮긴다. 빈 칸까지
 * 천천히 접으면 줄어드는 프레임마다 그 따라가기가 처음부터 다시 출발해 글이 오르다 멈칫했다(시뮬레이터 녹화). 여는 쪽은 움직이지 않는다: 답과 같은
 * 커밋이어야 글이 한 번만 움직인다.
 */
function useSlotFold(folded: boolean, spoke: boolean): {folding: boolean; open: Animated.Value} {
  const reduceMotion = useReduceMotionRef();
  const open = useRef(new Animated.Value(1)).current;
  const [was, see] = useState({folded, folding: false});
  if (was.folded !== folded) see({folded, folding: folded && spoke && !reduceMotion.current});
  useEffect(() => {
    if (!was.folding) return undefined;
    const move = Animated.timing(open, {toValue: 0, duration: REQUEST_SLOT_FOLD_MS, easing: EASE_OUT, useNativeDriver: false});
    move.start(({finished}) => finished && see(now => ({...now, folding: false})));
    return () => {
      move.stop();
      open.setValue(1);
    };
  }, [was.folding, open]);
  return {folding: folded && was.folding, open};
}

/**
 * 우리 워커의 줄에서 기다리는 요청의 「앞에 n건」(ADR-0245 CQ7). 아직 시작하지 않아 점도, 펼쳐 볼 과정도, 읽을 원장도 없다. 이 줄이 보이는 동안
 * 입력창 레일은 같은 수를 말하지 않고(`railHushed`), 시작하면 이 줄이 빠지고 대화의 맨 아래 줄이 이어서 말한다(#8126).
 */
function WaitingBody({
  progress,
  directory,
  height,
  end,
}: {
  progress: AgentRunProgress;
  directory: Directory;
  height: number;
  end: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const name = agentLabel(memberNameParts(directory, progress.agentMemberId, unknownAgentName(formatMessage)));
  const said = `${name} · ${turnsAheadWord(serverFactsOf(progress), formatMessage) ?? railWord('received', formatMessage)}`;
  const told = useRef(said);
  useEffect(() => {
    if (told.current !== said) AccessibilityInfo.announceForAccessibility(said);
    told.current = said;
  }, [said]);
  const row = useRef<View>(null);
  const sight = useContext(WaitingSightContext);
  useLayoutEffect(() => (sight === null || row.current === null ? undefined : sight.stand(row.current)), [sight]);
  return (
    <View ref={row} accessible accessibilityLabel={said} style={[styles.row, {height}]} testID="request-waiting-line">
      <Avatar directory={directory} memberId={progress.agentMemberId} size={line.label} />
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
        style={[styles.lead, end && styles.shrinkOnly]}
      >
        {said}
      </Text>
    </View>
  );
}

function ThinkingBody({
  progress,
  directory,
  nowMs,
  height,
  end,
  requesterId,
  hushed,
  heard,
}: {
  progress: AgentRunProgress;
  directory: Directory;
  nowMs: number;
  height: number;
  end: boolean;
  requesterId?: string;
  /** 말하지 않는다. 답과 함께 설 한 줄이 바로 채워지게 원장만 미리 읽는다. */
  hushed: boolean;
  /** 이 줄이 비켜 있는 동안 이미 들린 국면. */
  heard: string | null;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const realtime = useRealtime();
  const [expanded, setExpanded] = useState(false);
  // 끝난 요청은 줄을 눌러 펼치지 않고 작업 기록 시트를 연다(웹은 작업 패널을 연다). 과정은 시트에 있다.
  const [recordOpen, setRecordOpen] = useState(false);
  const active = thinkingActive(progress);
  const query = useQuery({
    ...runLedgerQueryOptions(workspaceId, progress.id.toLowerCase()),
    enabled: workspaceId !== '',
    refetchInterval: active ? RUN_LEDGER_POLL_MS : false,
  });
  useRunLedgerFrames(progress.id, query.refetch);
  const rows = useMemo(
    () =>
      ledgerRows(query.data?.events ?? [], formatMessage).map(row => {
        const event = query.data?.events.find(
          candidate =>
            candidate.createdAtMs === row.atMs && candidate.kind === row.kind,
        );
        return row.kind === 'approval_decided' && event?.code === 'rejected'
          ? {...row, text: requestWord('declined', formatMessage)}
          : row;
      }),
    [query.data, formatMessage],
  );
  const state = requestBundleState({
    ...runBundleSnapshot(progress),
    run: progress,
  });
  const phaseWord = requestThinkingWord(progress, formatMessage);
  // 끝난 요청의 요약 칩(웹과 같은 말). 요약의 숫자는 에이전트가 말한 것만이다: 원장을 못 읽은 동안은 시간만 말한다.
  const chip = requestThinkingChip(
    progress,
    query.data === undefined ? null : runReportSummary(query.data),
    formatMessage,
  );
  const finished = !isOpenRunPhase(progress.phase);
  const name =
    memberFor(directory, progress.agentMemberId)?.displayName ?? '에이전트';
  const lastPhase = useRef<string | null>(heard);
  useEffect(() => {
    if (
      !hushed &&
      lastPhase.current !== phaseWord &&
      (lastPhase.current !== null || state === 'approval')
    ) {
      AccessibilityInfo.announceForAccessibility(`${name} · ${phaseWord}`);
    }
    lastPhase.current = phaseWord;
  }, [phaseWord, name, state, hushed]);
  const stage = Array.from(
    (progress.latestStage ?? '').replace(/\s+/g, ' ').trim(),
  )
    .slice(0, 40)
    .join('');
  const detail =
    (active ? silentWord(progress, nowMs) : undefined) ??
    (progress.phase === 'running' && stage !== '' ? stage : undefined);
  // 끝난 요청이 끝났다는 말: 끝(done)은 확인 표시가 말하고, 그 밖의 끝(실패·거부·만료·취소)은 낱말이 줄 앞에 남는다(이 줄이 그 낱말을 말하는
  // 유일한 자리인 경우가 있다 — 승인 거부·만료는 예외 줄이 서지 않는다).
  const isDone = state === 'done';
  const endWord = isDone ? '' : `${phaseWord} · `;
  if (hushed) return null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          chip !== null
            ? `${name} · ${phaseWord} · ${chip.text}`
            : `${name} · ${phaseWord}${finished ? '' : `. 과정 ${expanded ? '접기' : '펼치기'}`}`
        }
        accessibilityHint={
          finished ? formatMessage('timeline.agentRail.openRecord', {name}) : undefined
        }
        accessibilityState={finished ? undefined : {expanded}}
        onPress={() =>
          finished ? setRecordOpen(true) : setExpanded(value => !value)
        }
        style={[styles.row, {height}]}
        testID="request-thinking-line"
      >
        <Avatar
          directory={directory}
          memberId={progress.agentMemberId}
          size={line.label}
        />
        {chip !== null && isDone ? (
          <Image
            source={CONV_ICONS.check}
            style={styles.check}
            accessible={false}
            testID="request-thinking-done"
          />
        ) : null}
        {chip !== null ? (
          // 보이는 글은 몸과 꼬리표로 나눠 그린다: 좁은 칸에서 몸이 줄임표를 받아도 「에이전트 보고」(숫자가 누구의 말인지)는 남는다.
          <View style={[styles.chipLine, end && styles.shrinkOnly]}>
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
              style={styles.chipBody}
              testID="request-thinking-chip-body"
            >
              {`${name} · ${endWord}${chip.body}`}
            </Text>
            {chip.tail !== null ? (
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
                style={styles.chipTail}
                testID="request-thinking-chip-tail"
              >
                {` · ${chip.tail}`}
              </Text>
            ) : null}
          </View>
        ) : (
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            style={[styles.lead, end && styles.shrinkOnly]}
          >
            {`${name} · ${phaseWord}${detail ? ` · ${detail}` : ''}`}
          </Text>
        )}
        {active &&
        realtime.status === 'connected' &&
        realtime.subscriptionsWanted &&
        (state === 'thinking' || state === 'executing') &&
        progress.leaseState !== 'stale' ? (
          <RespondingDots />
        ) : null}
      </Pressable>
      {/* 펼친 채로 run이 끝나면 인라인 과정은 접힌다: 끝난 요청의 줄은 눌러서 시트를 여는 입구이고(과정은 시트에 있다), 줄을 다시 눌러 접을 길이 없다. */}
      {expanded && !finished ? (
        <View style={styles.process} testID="request-thinking-process">
          <Sentence style={styles.meta}>{RUN_LEDGER_LIMIT_SENTENCE}</Sentence>
          {query.isLoading ? (
            <Text style={styles.meta}>과정을 읽고 있어요</Text>
          ) : query.isError && rows.length === 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => void query.refetch()}
              style={styles.retry}
            >
              <Text style={styles.meta}>과정을 읽지 못했어요 · 다시 시도</Text>
            </Pressable>
          ) : rows.length === 0 ? (
            <Text style={styles.meta}>아직 받은 과정이 없어요</Text>
          ) : (
            rows.map(row => (
              <Sentence key={row.key} style={styles.meta}>
                {row.text}
                {row.count ? ` · ${row.count}번` : ''}
              </Sentence>
            ))
          )}
          {active ? (
            <LiveThought key={progress.id} progress={progress} />
          ) : null}
        </View>
      ) : null}
      {recordOpen ? (
        <RunLedgerSheet
          progress={progress}
          directory={directory}
          requesterId={requesterId}
          onClose={() => setRecordOpen(false)}
        />
      ) : null}
    </View>
  );
}

/** 펼친 동안 받은 조각만 React 메모리에 두고, 접기·종결·재연결 때 모두 버려요. */
function LiveThought({
  progress,
}: {
  progress: AgentRunProgress;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {workspaceId} = useSession();
  const {rail, subscriptionsWanted, status} = useRealtime();
  const [log, setLog] = useState<WorkLog | null>(null);
  useEffect(() => {
    setLog(null);
    if (!rail || !subscriptionsWanted || status !== 'connected') return;
    let current = openWorkLog(
      {
        runId: progress.id,
        memberId: progress.agentMemberId,
        channelId: progress.channelId,
      },
      Date.now(),
    );
    return rail.subscribeAgent(
      workspaceId,
      progress.channelId,
      progress.agentMemberId,
      {
        onEvent: event => {
          if (event.payload.run_id.toLowerCase() !== progress.id.toLowerCase())
            return;
          current = appendProgress(current, event, Date.now());
          setLog(current.closed ? null : current);
        },
      },
    );
  }, [
    rail,
    subscriptionsWanted,
    status,
    workspaceId,
    progress.id,
    progress.channelId,
    progress.agentMemberId,
  ]);
  const text =
    log?.entries
      .filter(entry => entry.kind === 'text')
      .map(entry => entry.text)
      .join('\n') ?? '';
  return (
    <View style={styles.process}>
      <Sentence style={styles.meta}>{STREAM_LIMIT}</Sentence>
      {text !== '' ? (
        <ScrollView
          style={styles.stream}
          nestedScrollEnabled
          testID="request-thinking-stream"
        >
          <Sentence style={styles.meta}>{text}</Sentence>
        </ScrollView>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    row: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    lead: {
      flex: 1,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    // 내 글(#6413): 줄이 내용 폭 상자 안이라 `flex: 1`(basis 0)이면 자연 폭이 0이 되어 글이 사라진다 — `flex` 를 걷고 줄어들기만 한다.
    shrinkOnly: {flex: undefined, flexGrow: 0, flexShrink: 1},
    // 끝난 요청의 요약 칩: 몸은 줄어들 수 있고 꼬리표는 줄지 않는다.
    chipLine: {flex: 1, flexDirection: 'row', alignItems: 'baseline'},
    chipBody: {
      flexShrink: 1,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    chipTail: {
      flexShrink: 0,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    check: {
      width: CONV_ICON_SIZE.check,
      height: CONV_ICON_SIZE.check,
      tintColor: color.ok,
    },
    process: {gap: space.sm, paddingVertical: space.sm},
    meta: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    retry: {minHeight: TOUCH_TARGET, justifyContent: 'center'},
    stream: {maxHeight: line.meta * 8},
  });
