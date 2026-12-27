import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {agoWords, doneWords, type DeskCase} from '@momo/core/features/moderation/desk';
import {deskKey, fetchCases, type CaseLine} from '@momo/core/features/moderation/deskList';
import {uuidEq} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, ActivityIndicator, Animated, Image, ScrollView, StyleSheet, View, type RefreshControlProps} from 'react-native';

import {FailureBanner, LoadingState, OutlineButton, QuietButton, Sentence} from '../../design/atoms';
import {SHEET_ICONS, SHEET_ICON_SIZE} from '../../design/icons';
import {EASE_OUT} from '../../design/motion';
import {PULL_FILL, withPullScroll, type PullScrollProps} from '../../design/refresh';
import {ListRow, useArmed} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, radius, SHEET, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {useNow} from '../../lib/useNow';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useGuardedInfiniteQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {SHELL} from '../../shell/ShellChrome';
import {LoadFailureBox} from '../connection/LoadFailureBox';
import {useReadFailureOf} from '../connection/readFailure';
import {Avatar, COMETTO_FACE} from '../conversation/Avatar';
import {CaseActions} from './CaseActions';
import {CaseContent, CaseHead} from './CaseParts';
import {focusOn} from './HiddenRow';
import {MOD} from './moderationDesign';
import {useCase, useCaseLine, useWhose, type CaseEnd} from './useCase';
import {useOpenReports} from './useOpenReports';
import {useAway, useSeen, useSight, type Sight} from './useSeen';

// =============================================================================
// 처리함 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 인박스의 「신고」 칩이다. 오래된 것이 위이고, 다 펴진 카드에서 그 자리에 끝낸다.
//
// 연 카드는 목록에서 빠져도 그 자리에 둔다. 내가 끝낸 것은 무엇을 했는지 말하고 접히고, 남이 먼저 끝낸 것은 누가 무엇을 했는지 보인 뒤 「확인」으로
// 거둔다. 남은 수는 서버가 세므로 거두지 않은 카드가 수에 남지는 않는다.
//
// 카드와 끝난 신고의 줄은 스크롤 칸의 **바로 아래**에 선다. 화면에 보이는지를 그 자리로 셈하기 때문이다(`useSeen`).
// =============================================================================

/** 끝난 말을 보여 두는 시간과, 접히는 시간. */
const DONE_STAY_MS = 1300;
const FOLD_MS = 240;
/** 한 카드의 답이 이만큼 늦으면 아래의 카드를 더 기다리게 하지 않는다. */
const SLOW_MS = 1500;
const NONE: ReadonlySet<string> = new Set();
const plus = (id: string) => (now: ReadonlySet<string>) => (now.has(id) ? now : new Set(now).add(id));

export function ReportsDesk({visible, clearance, pull, refreshControl}: {
  /** 인박스가 앞에 서 있다. 그동안만 카드를 연다. */
  visible: boolean;
  /** 목록의 끝이 하단 줄 위로 올라오게 비우는 높이. 하단 줄이 없는 자리면 0이다. */
  clearance: number;
  pull: PullScrollProps;
  refreshControl: React.ReactElement<RefreshControlProps>;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const failureOf = useReadFailureOf();
  const open = useOpenReports();
  const sight = useSight(clearance > 0 ? SHELL.bottom + SHELL.barHeight : 0);
  const away = useAway();
  const on = visible && !away;
  const [held, setHeld] = useState<ReadonlyMap<string, CaseLine>>(new Map());
  const [left, setLeft] = useState(NONE);
  const [settled, setSettled] = useState(NONE);

  const lines = useMemo(() => {
    const all = new Map(held);
    for (const one of open.data?.pages.flatMap(page => page?.cases ?? []) ?? []) all.set(one.id, one);
    return [...all.values()].filter(({id}) => !left.has(id)).sort((a, b) => a.openedAtMs - b.openedAtMs || (a.id < b.id ? -1 : 1));
  }, [open.data, held, left]);
  const waiting = lines.find(({id}) => held.has(id) && !settled.has(id))?.id;
  const seen = useSeen(sight, lines.map(({id}) => id), {on, busy: waiting !== undefined, one: true});
  // 연 카드는 붙들어 둔다: 서버의 목록에서 빠져도 끝이 어떻게 났는지 말할 자리가 있다.
  useEffect(() => {
    const fresh = lines.filter(({id}) => seen.has(id) && !held.has(id));
    if (fresh.length > 0) setHeld(new Map([...held, ...fresh.map(one => [one.id, one] as const)]));
  }, [seen, lines, held]);
  const settle = useCallback((id: string) => setSettled(plus(id)), []);
  useEffect(() => {
    if (waiting === undefined) return undefined;
    const timer = setTimeout(() => settle(waiting), SLOW_MS);
    return () => clearTimeout(timer);
  }, [waiting, settle]);

  // 카드가 빠지면 화면 읽기의 초점은 다음 카드의 머리로, 없으면 앞 카드로 간다. 결정 단추에는 앉히지 않는다.
  const heads = useRef(new Map<string, View>()).current;
  const leave = (id: string) => {
    const index = lines.findIndex(one => one.id === id);
    const next = lines[index + 1] ?? lines[index - 1];
    focusOn((next && heads.get(next.id)) ?? null);
    setLeft(plus(id));
  };

  const failed = open.isError && !open.data;
  return (
    <ScrollView
      style={styles.desk}
      alwaysBounceVertical
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[styles.content, PULL_FILL, {paddingBottom: space.lg + clearance}]}
      onLayout={sight.onLayout}
      refreshControl={refreshControl}
      {...withPullScroll(sight.onScroll, pull)}
      testID="reports-desk">
      {failed ? (
        <LoadFailureBox titleKey={CONNECTION_KEYS.loadReportsTitle} failure={failureOf(open.error)} onRetry={() => void open.refetch()} testID="desk-failed" />
      ) : open.data === undefined ? (
        <LoadingState label={t('inbox.route.phoneLoading')} testID="desk-loading" />
      ) : lines.length === 0 ? (
        <View style={styles.empty} testID="desk-empty">
          <Image source={COMETTO_FACE} style={styles.emptyFace} accessibilityElementsHidden />
          <Sentence style={styles.emptyText}>{t('moderation.desk.empty')}</Sentence>
        </View>
      ) : (
        lines.map(({id}) => (
          <OpenCase
            key={id}
            id={id}
            open={seen.has(id)}
            sight={sight}
            headRef={view => {
              if (view === null) heads.delete(id);
              else heads.set(id, view);
            }}
            onSettled={settle}
            onLeave={leave}
          />
        ))
      )}
      {!failed && open.hasNextPage ? <MoreButton query={open} /> : null}
      <EndedCases sight={sight} on={on} />
    </ScrollView>
  );
}

function MoreButton({query}: {query: Pick<ReturnType<typeof useOpenReports>, 'fetchNextPage' | 'isFetchingNextPage' | 'isFetchNextPageError'>}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  return (
    <View style={styles.moreCases}>
      {query.isFetchNextPageError ? (
        <FailureBanner message={t(CONNECTION_KEYS.loadInboxMoreTitle)} onRetry={query.fetchNextPage} retryLabel={t(CONNECTION_KEYS.retry)} testID="desk-more-failed" />
      ) : (
        <OutlineButton size="small" label={t('inbox.route.phoneLoadMore')} busy={query.isFetchingNextPage} onPress={query.fetchNextPage} testID="desk-load-more" />
      )}
    </View>
  );
}

/** 카드의 자리. 빠지는 카드는 제 키를 접고 간다: 밀려 올라오는 아래 카드가 튀지 않는다. */
function Slot({id, sight, leaving, onGone, children}: {id: string; sight: Sight; leaving: boolean; onGone: () => void; children: React.ReactNode}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const fold = useRef(new Animated.Value(1)).current;
  const [tall, setTall] = useState(0);
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    if (!leaving) return undefined;
    if (reduceMotion.current) {
      gone.current();
      return undefined;
    }
    const move = Animated.timing(fold, {toValue: 0, duration: FOLD_MS, easing: EASE_OUT, useNativeDriver: false});
    move.start(({finished}) => finished && gone.current());
    return () => move.stop();
  }, [leaving, fold, reduceMotion]);
  return (
    <Animated.View
      onLayout={event => {
        sight.place(id, event);
        if (!leaving) setTall(event.nativeEvent.layout.height);
      }}
      style={leaving ? [styles.folding, {opacity: fold, height: fold.interpolate({inputRange: [0, 1], outputRange: [0, tall]})}] : undefined}>
      <View style={styles.slot}>{children}</View>
    </Animated.View>
  );
}

function OpenCase({id, open, sight, headRef, onSettled, onLeave}: {
  id: string;
  open: boolean;
  sight: Sight;
  headRef: (view: View | null) => void;
  onSettled: (id: string) => void;
  onLeave: (id: string) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const t = useFormatMessage();
  const {member} = useSession();
  const query = useCase(id, open);
  const c = query.data;
  const [pressed, setPressed] = useState<CaseEnd | null>(null);
  const [leaving, setLeaving] = useState(false);

  // 누르지 않았는데 끝나 있으면 남이 끝냈거나, 다른 기기의 내가 끝냈다.
  const passed: CaseEnd | null = c === undefined || c.outcome === null ? null : {mine: uuidEq(c.ended?.by?.memberId ?? '', member.id), outcome: c.outcome, by: c.ended?.by?.name};
  const end = pressed ?? passed;
  const mine = end?.mine === true;

  const settled = open && !query.isPending;
  useEffect(() => {
    if (settled) onSettled(id);
  }, [settled, id, onSettled]);
  useEffect(() => {
    if (!mine) return undefined;
    const timer = setTimeout(() => setLeaving(true), DONE_STAY_MS);
    return () => clearTimeout(timer);
  }, [mine]);

  const still = () => sight.still(id);
  const card = (testID: string, inside: React.ReactNode) => (
    <Slot id={id} sight={sight} leaving={leaving} onGone={() => onLeave(id)}>
      <View style={styles.card} testID={testID}>{inside}</View>
    </Slot>
  );
  if (query.denied) return card('case-missing', <CaseOver title={t('moderation.desk.missing')} still={still} onSeen={() => setLeaving(true)} />);
  if (c === undefined) {
    if (query.isError) return card('case-failed', <FailureBanner message={t(CONNECTION_KEYS.loadReportsTitle)} onRetry={() => void query.refetch()} retryLabel={t(CONNECTION_KEYS.retry)} />);
    return card('case-waiting', <View style={styles.waiting}>{open ? <ActivityIndicator color={palette.textMuted} /> : null}</View>);
  }
  const words = end && doneWords(c, end.outcome);
  return card(
    'case-card',
    <>
      <View style={[styles.inside, mine && styles.over]}>
        <CaseHead c={c} headRef={headRef} />
        <CaseContent c={c} />
      </View>
      {words === null ? (
        <CaseActions c={c} seen="open" still={still} onEnd={setPressed} />
      ) : mine ? (
        <CaseDone>{t(words.key, words.values as never)}</CaseDone>
      ) : (
        <CaseOver
          title={end!.by === undefined ? t('moderation.desk.raced') : t('moderation.desk.racedBy', {name: end!.by})}
          detail={t(words.key, words.values as never)}
          still={still}
          onSeen={() => setLeaving(true)}
        />
      )}
    </>,
  );
}

/** 누른 단추가 결과로 바뀐다. 듣는 사람에게는 바뀐 것을 말해 준다. */
function useSaid(words: string): void {
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(words);
  }, [words]);
}

/** 내가 끝냈다. 무엇을 했는지 한 줄로 말하고 곧 접힌다. */
function CaseDone({children}: {children: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  useSaid(children);
  return (
    <View accessible style={styles.done} testID="case-done">
      <Image source={SHEET_ICONS.check} style={styles.check} accessibilityElementsHidden />
      <Sentence style={styles.doneText}>{children}</Sentence>
    </View>
  );
}

/** 남이 먼저 끝냈다(또는 이제 볼 수 없다). 읽었다고 할 때까지 서 있다. */
function CaseOver({title, detail, still, onSeen}: {title: string; detail?: string; still: () => boolean; onSeen: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const armed = useArmed();
  useSaid([title, detail].filter(Boolean).join('. '));
  return (
    <View style={styles.raced} testID="case-raced">
      {detail === undefined ? null : (
        <View style={styles.mark}>
          <Image source={SHEET_ICONS.check} style={styles.check} accessibilityElementsHidden />
        </View>
      )}
      <View accessible style={styles.racedText}>
        <Sentence style={styles.doneText}>{title}</Sentence>
        {detail === undefined ? null : <Sentence style={styles.small}>{detail}</Sentence>}
      </View>
      <OutlineButton size="small" label={t('appRuns.notice.ok')} onPress={armed(() => still() && onSeen())} testID="case-seen" />
    </View>
  );
}

// ---- 끝난 신고 --------------------------------------------------------------------------------------------------------------------

/** 열린 카드와 같은 사건이 잠깐 함께 서 있을 수 있어서 자리의 이름을 가른다. */
const endedSpot = (id: string) => `ended:${id}`;

/** 맨 아래에 접혀 있다. 목록을 읽는 것은 열어 본 것이 아니고, 펴서 화면에 보인 줄만 하나씩 읽는다. */
function EndedCases({sight, on}: {sight: Sight; on: boolean}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const {workspaceId, member} = useSession();
  const [open, setOpen] = useState(false);
  const query = useGuardedInfiniteQuery({
    queryKey: [...deskKey(workspaceId, member.id), 'ended'],
    scopeLength: 2,
    queryFn: ({pageParam}) => fetchCases(workspaceId, 'ended', pageParam),
    initialPageParam: undefined,
    getNextPageParam: last => last?.next,
  });
  const ids = query.data?.pages.flatMap(page => page?.cases.map(({id}) => id) ?? []) ?? [];
  const seen = useSeen(sight, open ? ids.map(endedSpot) : [], {on});
  if (ids.length === 0) return null;
  // 모두 몇인지는 서버가 주지 않는다. 받은 것보다 더 있으면 더 있다고만 한다.
  const count = `${ids.length}${query.hasNextPage ? '+' : ''}`;
  return (
    <>
      <View style={styles.ended}>
        <QuietButton size="small" accessory="expand" label={`${t('moderation.desk.ended')} ${count}`} expanded={open} onPress={() => setOpen(!open)} testID="desk-ended" />
      </View>
      {open
        ? ids.map(id => (
            <View key={id} onLayout={event => sight.place(endedSpot(id), event)}>
              <EndedCase id={id} open={seen.has(endedSpot(id))} still={() => sight.still(endedSpot(id))} />
            </View>
          ))
        : null}
      {open && query.hasNextPage ? <MoreButton query={query} /> : null}
    </>
  );
}

/** 끝난 신고 한 줄. 누르면 그때의 글과 메모가 펴지고, 「그대로 두기」였으면 비울 때까지 마저 지우거나 내보낼 수 있다(D7). */
function EndedCase({id, open, still}: {id: string; open: boolean; still: () => boolean}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const t = useFormatMessage();
  const query = useCase(id, open);
  if (query.data !== undefined) return <EndedRow c={query.data} still={still} />;
  if (query.denied) return null;
  return (
    <View style={styles.endedWaiting}>
      {query.isError ? (
        <FailureBanner message={t(CONNECTION_KEYS.loadReportsTitle)} onRetry={() => void query.refetch()} retryLabel={t(CONNECTION_KEYS.retry)} />
      ) : open ? (
        <ActivityIndicator color={palette.textMuted} />
      ) : null}
    </View>
  );
}

function EndedRow({c, still}: {c: DeskCase; still: () => boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const locale = useLocaleService();
  const t = locale.formatMessage;
  const now = useNow();
  const [shown, setShown] = useState(false);
  const row = useRef<View>(null);
  const where = useCaseLine(c, now);
  const {directory} = useWhose(c);
  const words = doneWords(c, c.outcome ?? '');
  const said = [t(words.key, words.values as never), c.ended?.by?.name, c.ended && agoWords(locale, c.ended.atMs, now)].filter(Boolean).join(' · ');
  return (
    <>
      <View ref={row}>
        <ListRow
          leading={<Avatar directory={directory} memberId={c.whose.memberId} size={MOD.endedFace} ground="muted" />}
          leadingWidth={MOD.endedFace}
          title={c.whose.name}
          detail={said}
          accessory="expand"
          expanded={shown}
          onPress={() => setShown(!shown)}
          testID="case-ended"
        />
      </View>
      {shown ? (
        <View style={styles.again} testID="case-again">
          <Sentence style={styles.small}>{where}</Sentence>
          <CaseContent c={c} />
          {c.outcome === 'kept' ? <CaseActions c={c} seen="kept" still={still} onEnd={() => focusOn(row.current)} /> : null}
        </View>
      ) : null}
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 바닥 크기를 0에서 잰다. 속이 길다고 위의 칩 줄을 함께 줄이지 않게.
    desk: {flex: 1},
    content: {paddingTop: space.xs, paddingHorizontal: space.md},
    slot: {paddingBottom: space.md},
    folding: {overflow: 'hidden'},
    card: {
      gap: space.md,
      padding: space.lg,
      borderRadius: ds2Radius.card,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
    },
    inside: {gap: space.md},
    over: {opacity: MOD.overInk},
    waiting: {minHeight: MOD.waiting, alignItems: 'center', justifyContent: 'center'},
    done: {flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm, minHeight: TOUCH_TARGET},
    check: {width: SHEET_ICON_SIZE.check, height: SHEET_ICON_SIZE.check, tintColor: color.ok},
    doneText: {flexShrink: 1, fontSize: font.body, lineHeight: line.heading, fontWeight: '600', color: color.text},
    raced: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.md},
    mark: {width: MOD.resultMark, height: MOD.resultMark, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: color.okSurface},
    racedText: {flex: 1, minWidth: MOD.textMin},
    small: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    empty: {minHeight: MOD.waiting, alignItems: 'center', justifyContent: 'center', gap: space.md},
    emptyFace: {width: MOD.emptyFace, height: MOD.emptyFace, borderRadius: radius.row},
    emptyText: {fontSize: font.body, lineHeight: line.body, fontWeight: '700', textAlign: 'center', color: color.text},
    moreCases: {alignItems: 'flex-start', paddingBottom: space.md},
    ended: {alignItems: 'flex-start'},
    endedWaiting: {minHeight: SHEET.rowMinHeight, justifyContent: 'center'},
    again: {gap: space.md, paddingHorizontal: SHEET.cardInset, paddingBottom: space.lg},
  });
