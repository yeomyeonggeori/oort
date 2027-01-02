import {WordNotice} from '../moderation/WordNotice';
import {useConsentSend} from '../aiConsent/useConsentSend';
import {useConsent} from '../aiConsent/ConsentProvider';
import {consentLine} from '../aiConsent/consentLine';
import {useOnline} from '../inbox/useOnline';
import {askableAgents, askLineup, askStarters, askTarget, canSeatAskAgent, type AskSeat, type AskStarter, type AskStarterId, type AskTarget} from '@momo/core/features/quickAsk/model';
import {memberFor} from '@momo/core/features/workspace/directory';
import {isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import {LINK_ONCE_LEAD} from '@momo/core/features/approvals/secretOnce';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {
  AccessibilityInfo,
  Animated,
  BackHandler,
  findNodeHandle,
  Keyboard,
  Linking,
  PanResponder,
  StyleSheet,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {QuietButton, Sentence} from '../../design/atoms';
import type {ComettoAct} from '../../design/brand/ComettoSprite';
import type {ComettoMove} from '../../design/brand/comettoMotion';
import {FeedChip, FeedChipRow} from '../../design/feedRowParts';
import {useReduceTransparency} from '../../design/glass';
import {CONV_ICONS, HOME_ICONS, MENU_ICONS} from '../../design/icons';
import {
  ASK_BOX_FADE_MS,
  ASK_BOX_MS,
  ASK_BOX_RISE,
  ASK_FACE_SPRING,
  ASK_REDUCED_MS,
  ASK_SHAKE_MS,
  ASK_SHAKE_X,
  ASK_TAG_SEEN,
  ASK_TAG_SPRING,
  COMETTO_RETURN_EASE,
  COMETTO_RETURN_MS,
  COMETTO_SPRING,
  EASE_OUT,
  PRESS_MENU_CLOSE_MS,
  PRESS_MENU_OPEN_MS,
} from '../../design/motion';
import {SendBar} from '../../design/SendBar';
import {CONFIRM_ARM_MS} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {ASK_LAYER, ASK_PEEK, font, line, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {joinSpoken} from '../../lib/dictation';
import {haptics} from '../../lib/haptics';
import {KeyboardPane} from '../../lib/keyboardPane';
import {useDictation} from '../../lib/useDictation';
import {useDismissOnEntry} from '../../lib/useDismissOnEntry';
import {useKeyboardTravel} from '../../lib/useKeyboardHeight';
import {useNow} from '../../lib/useNow';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {useSession} from '../../session/useSession';
import {agentTurnsForMember, useAgentWorkingSignals} from '../agents/workingSignal';
import {PressBackdrop} from '../conversation/pressLayer';
import {useAppForeground} from '../readState/useViewingBeat';
import {useChosenAskAgent} from './askAgentStore';
import {deskKey, type AskSecret} from './askBook';
import {askPlace} from './askGeometry';
import {AskMenu, REST_WHY, useAskDrop} from './AskMenu';
import {askSay} from './askSay';
import {AskTalk} from './AskTalk';
import {AskTop} from './AskTop';
import {useAskPast} from './useAskPast';
import {useAskSeen, type AskTurns} from './useAskTurns';
import type {QuickAsk} from './useQuickAsk';
import {useVeiled} from './useVeiled';

// =============================================================================
// 「시키기」 층 (#8126, 확정 시안 phone-1228 1 A 「작은 얼굴과 이름」).
//
// 하단 줄의 얼굴을 누르면 뒤가 흐려지고, 그 얼굴이 위쪽의 작은 동그라미로 날아가 앉고, 입력칸이 자판과 함께 올라온다. 시킨 말 · 답 · 승인 카드가 그
// 바로 아래로 이어진다. 시트가 아니다: 손잡이도 제목 줄도 X 도 없고, 빈 곳을 누르거나 아래로 쓸면 닫힌다(화면을 읽어 주는 기능에는 「닫기」 단추와
// 두 손가락 문지르기가 있다).
//
// - **흐림은 하나다.** 뒤의 홈과 하단 줄을 통째로 흐리고(`PressBackdrop` — 꾹 누르기와 같은 바탕) 그 위에는 유리를 쓰지 않는다. 알약과 카드는
//   홈의 떠 보이는 면(`homeLook`)이다.
// - **모달이 아니라 셸 안의 층이다.** 첫 그림에서 입력칸이 자판을 받는다. 대신 모달이 해 주던 것 — 뒤를 낭독에서 빼기 · 뒤로 · 알림이 오면
//   비키기 — 을 여기서 직접 한다.
// - **시킨 일은 층보다 오래 산다**(`askBook`). 닫아도 계속하고, 하는 중에 다시 열면 그 일이 선다. 쓰던 말도 남는다.
// - **에이전트마다 자리가 하나다.** 이 층은 그 가운데 하나(`at`)를 보여 준다. 위쪽의 이름을 누르면 언제든 다시 고를 수 있어서(`AskMenu`), 하나가
//   일하는 동안 다른 쪽에 시킨다. 사실(누가 무엇을 하는지)은 셸의 `AskDesks` 가 읽어 책에 올려 둔 것이고, 하단 줄도 같은 것을 읽는다.
// - **위쪽은 크기도 자리도 그대로다**(`AskTop` · `askGeometry`). 자판도 답도 바꾸지 않는다. 지금 하는 일은 말이 이어지는 자리의 끝에서 말한다(`AskTalk`).
// - **말로 시켜도 보내기는 사람이 누른다**(#8098, ADR-0232 증보 1). 들은 말은 쓰던 글에 붙기만 하고, 듣는 동안과 끝맺는 동안에는 단추도 자판도 보내지 않는다.
// =============================================================================

const STARTER_ICON: Record<AskStarterId, ImageSourcePropType> = {
  channel: MENU_ICONS.channel,
  summary: CONV_ICONS.list,
  find: CONV_ICONS.search,
  invite: HOME_ICONS.user,
  agent: MENU_ICONS.agent,
};

/** 흐린 뒤에 얹는 바탕색(시안 34%). */
const TINT = '57';
/** 쉬는 까닭의 말. 앞은 바꿀 수 있는 사람(관리자)에게, 뒤는 나머지에게. */
const REST_SAY = {
  asleep: ['quickAsk.rest.asleepOnPhone', 'quickAsk.rest.asleepMember'],
  paused: ['quickAsk.rest.pausedOnPhone', 'quickAsk.rest.pausedMember'],
  unavailable: ['quickAsk.rest.now', 'quickAsk.rest.now'],
} as const;
/** 붙잡힌 뒤 이만큼 안의 닫기는 같은 손짓으로 본다. */
const HOLD_GAP_MS = 500;

const alwaysNative = {useNativeDriver: true} as const;
const NO_WORDS: readonly string[] = [];

/** 시킨 말이 그 에이전트에게 가지 못했나: 연결이 끊겼다 · 이 대화로는 갈 수 없다. */
const shutBy = (facts: AskTurns): 'offline' | 'closed' | undefined =>
  facts.phase !== 'cut' ? undefined : facts.offline ? 'offline' : 'closed';

export function QuickAskLayer({
  quickAsk,
  door,
  from,
  onOpenConversation,
  onClose,
}: {
  quickAsk: QuickAsk;
  /** 열자마자 설 자리(`askDoor`): 새 답이 있거나 하는 중인 에이전트. 없으면 고른 에이전트 앞의 빈 자리다. */
  door: string | null;
  /** 하단 줄에서 부르기 얼굴의 가운데(창 좌표). 얼굴이 여기서 나오고 여기로 돌아간다. */
  from: {readonly x: number; readonly y: number};
  onOpenConversation: (channelId: string, title: string) => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const veiled = useVeiled();
  const insets = useSafeAreaInsets();
  const {width, height} = useWindowDimensions();
  const travel = useKeyboardTravel();
  const keyboard = travel.height;
  const reduceMotion = useReduceMotion(false);
  const reduceTransparency = useReduceTransparency();
  const foreground = useAppForeground();
  const moving = !reduceMotion && foreground;
  const nowMs = useNow();
  const {member, workspaceId} = useSession();
  const {book, directory} = quickAsk;
  const page = useSyncExternalStore(book.subscribe, book.read);
  const {draft} = page;

  // ---- 누구에게 ---------------------------------------------------------------
  const [saved, save] = useChosenAskAgent(workspaceId, member.id);
  const seats = useMemo(() => askLineup(directory.members, member.id), [directory.members, member.id]);
  /**
   * 이 층에서 고른(또는 일이 있어 선, 쓰던 말을 받을) 자리. 아직이면 서버에 적힌 상대를 따라간다. 고른 바로 그 순간에 보내도 고른 쪽으로 가게 동기로 읽는다.
   */
  const stood = useRef(door ?? (draft.trim() === '' || page.to === null ? null : deskKey(page.to)));
  /**
   * 그 자리의 에이전트가 쉬게 됐으면 그 자리와 까닭. **말없이 다른 에이전트로 바꾸지 않는다** — 그 에이전트에게만 쓴 말이 다른 쪽으로 간다. 명부에서 아예
   * 사라졌으면 쓰던 말이 있을 때만 붙든다.
   */
  const heldSeat = (): (AskSeat & {rest: NonNullable<AskSeat['rest']>}) | null => {
    const key = stood.current;
    if (key === null) return null;
    const seat = seats.find(({agent: each}) => deskKey(each) === key);
    if (seat !== undefined) return seat.rest === null ? null : {agent: seat.agent, rest: seat.rest};
    const {to} = book.read();
    return to !== null && deskKey(to) === key ? {agent: to, rest: 'unavailable'} : null;
  };
  const targetNow = (): AskTarget => askTarget(directory.members, member.id, stood.current ?? saved);
  const napping = heldSeat();
  const target = targetNow();
  const targetKey = napping !== null ? deskKey(napping.agent) : target.kind === 'none' ? '' : deskKey(target.agent);
  const at = stood.current !== null && (page.desks[stood.current] !== undefined || page.troubles[stood.current] !== undefined) ? stood.current : targetKey;
  useLayoutEffect(() => {
    if (book.read().at !== at) book.stand(at);
  }, [book, at]);
  useEffect(() => () => book.stand(null), [book]);

  const session = page.desks[at] ?? null;
  const data = page.facts[at] ?? null;
  useAskSeen(session === null ? null : data, book);
  /** 지금 시키면 받을 에이전트. 쉬게 된 에이전트에는 보내지 않는다 — 이어서 시킬 때도 다시 본다. */
  const receiver = (): RosterMember | null => {
    if (heldSeat() !== null) return null;
    const now = targetNow();
    const key = stood.current ?? (now.kind === 'none' ? '' : deskKey(now.agent));
    if (book.read().desks[key] === undefined) return now.kind === 'ready' ? now.agent : null;
    return askableAgents(directory.members, member.id).find(each => deskKey(each) === key) ?? null;
  };
  const agent = receiver();
  const shown = session?.agent ?? napping?.agent ?? (target.kind === 'none' ? null : target.agent);
  const [firstName] = useState(shown?.displayName ?? '');
  const name = shown?.displayName ?? firstName;
  const other = shown !== null && !isDefaultIdentity(shown);
  const title = formatMessage('quickAsk.ask.row', {name});
  const role = memberFor(directory, member.id)?.role;
  const starters = session === null && napping === null ? askStarters(target, role, quickAsk.rosterSettled) : [];
  /** 시킬 상대가 아무도 없어 쉬는 얼굴 하나만 선 층. 고르거나 쓰던 쪽이 쉬게 된 것(`napping`)은 다르다: 다른 얼굴을 고를 수 있다. */
  const resting = session === null && napping === null && target.kind === 'resting';
  const restReason = session !== null ? null : napping !== null ? napping.rest : target.kind === 'resting' ? target.reason : null;
  const restKey = restReason !== null ? REST_SAY[restReason][canSeatAskAgent(role) ? 0 : 1] : agent === null ? 'quickAsk.rest.now' : null;
  const past = useAskPast(session === null && other && !resting ? shown : null);

  // ---- 고르는 목록 --------------------------------------------------------------
  const cut = session !== null && data?.phase === 'cut';
  /** 고를 상대가 둘 이상이고 그 가운데 시킬 수 있는 쪽이 있다. 아니면 위쪽에는 이름만 선다. */
  const choosing = seats.length > 1 && (napping !== null || target.kind === 'ready');
  const menu = useAskDrop(reduceMotion);
  // 여기서 시킨 일을 하고 있거나 다른 곳에서 일하는 얼굴에는 「쉬는 중」이라고 하지 않는다.
  const signals = useAgentWorkingSignals();
  const askedKeys = Object.entries(page.facts).filter(([, {phase}]) => phase === 'work' || phase === 'wait').map(([key]) => key).sort().join();
  const busy = useMemo(() => {
    const asked = new Set(askedKeys.split(','));
    return new Set(
      seats.map(each => deskKey(each.agent)).filter(key => asked.has(key) || agentTurnsForMember(signals, key, nowMs).some(turn => turn.state === 'working')),
    );
  }, [askedKeys, seats, signals, nowMs]);
  const freshKeys = Object.entries(page.facts).filter(([key, facts]) => facts.news && key !== at).map(([key]) => key).sort().join();
  const fresh = useMemo(() => new Set(freshKeys === '' ? [] : freshKeys.split(',')), [freshKeys]);
  // 시켜 보고 끊긴 것을 안 얼굴은 다른 에이전트를 보고 있어도 흐리게 남는다. 층을 닫으면 잊는다: 다시 이어졌는지는 다시 시켜 봐야 안다.
  const [shut, setShut] = useState<ReadonlyMap<string, 'offline' | 'closed'>>(new Map());
  const learned = Object.entries(page.facts).filter(([key, facts]) => shut.get(key) !== shutBy(facts));
  if (learned.length > 0) {
    const next = new Map(shut);
    for (const [key, facts] of learned) {
      const by = shutBy(facts);
      if (by === undefined) next.delete(key);
      else next.set(key, by);
    }
    setShut(next);
  }
  const off = useMemo(() => {
    const why = new Map<string, string>();
    for (const {agent: each, rest} of seats) {
      const key = deskKey(each);
      const by = shut.get(key);
      if (rest !== null) why.set(key, formatMessage(REST_WHY[rest]));
      else if (by !== undefined) why.set(key, formatMessage(by === 'offline' ? 'directory.liveness.inactive' : 'quickAsk.who.unavailable'));
    }
    return why;
  }, [seats, shut, formatMessage]);
  const [chooseFailed, setChooseFailed] = useState(false);

  // ---- 시킨 일과 답 -----------------------------------------------------------
  /** 방금 시켜 아직 읽기 전이어도 기다리는 중이다. */
  const waiting = session !== null && (data?.answering ?? true);
  const answered = session !== null && (data?.answered ?? false);
  const working = waiting && (data === null || data.phase === 'work');
  // 끊긴 까닭은 이미 서버의 한 줄이 말한다. 같은 말을 말풍선으로 되풀이하지 않는다.
  const say = session === null || data === null || cut ? null : askSay(formatMessage, data);

  // ---- 코메토가 하는 것 ----------------------------------------------------------
  const [act, setAct] = useState<ComettoAct | null>(() => (waiting ? null : {move: 'excited', id: 1}));
  const play = useCallback((move: ComettoMove) => setAct(now => ({move, id: (now?.id ?? 1) + 1})), []);
  const was = useRef({at, waiting});
  useEffect(() => {
    const before = was.current;
    was.current = {at, waiting};
    if (before.at === at) {
      if (before.waiting && !waiting && answered) play('excited');
      return;
    }
    // 다른 에이전트 앞에 섰다. 앞 에이전트의 반김은 따라오지 않는다.
    setAct(waiting ? null : now => ({move: 'excited', id: (now?.id ?? 1) + 1}));
  }, [at, waiting, answered, play]);
  const onDecided = useCallback((approved: boolean) => {
    // 층이 닫힌 뒤에 온 답이면 반길 몸이 없다.
    if (approved && book.read().at !== null) play('excited');
  }, [book, play]);

  // ---- 자리 -------------------------------------------------------------------
  const [nameHeight, setNameHeight] = useState<number>(ASK_LAYER.name);
  const [boxHeight, setBoxHeight] = useState<number>(radius.composer * 2 + ASK_LAYER.rowGap + ASK_LAYER.rowHeight);
  const around = {height, top: insets.top, name: nameHeight, box: boxHeight};
  const place = askPlace({...around, keyboard});
  /** 이 창에서 말이 이어지는 자리가 가장 클 때의 높이: 자판이 없을 때다. */
  const room = askPlace({...around, keyboard: 0}).talkHeight;
  const trouble = page.troubles[at]?.message ?? (chooseFailed ? formatMessage('quickAsk.agent.saveFailed', {name}) : null);
  const unsent = page.troubles[at]?.bodies ?? NO_WORDS;
  const [moves] = useState(() => ({
    veil: new Animated.Value(0),
    /** 입력칸 줄: 0 = 아래에 숨음. */
    box: new Animated.Value(0),
    /** 이름과 말: 층과 함께 나타나고 사라지는 투명도. */
    stage: new Animated.Value(0),
    /** 얼굴이 앉았나. 앉은 뒤에야 이름과 말이 보인다. */
    sat: new Animated.Value(reduceMotion ? 1 : 0),
    /** 「동작 줄이기」에서 얼굴이 나타나고 사라지는 투명도. */
    body: new Animated.Value(reduceMotion ? 0 : 1),
    /** 얼굴의 자리와 크기: 0 = 하단 줄의 칸, 1 = 위쪽. */
    fly: new Animated.Value(reduceMotion ? 1 : 0),
    grow: new Animated.Value(reduceMotion ? 1 : 0),
    pull: new Animated.Value(0),
    shake: new Animated.Value(0),
  }));
  /** 이름과 말의 투명도. */
  const [shownAt] = useState(() =>
    Animated.multiply(moves.stage, moves.sat.interpolate({inputRange: [...ASK_TAG_SEEN], outputRange: [0, 1], extrapolate: 'clamp'})),
  );
  const awayX = from.x - width / 2;
  const awayY = from.y - place.faceY;
  const flight = useMemo(
    () => ({
      opacity: moves.body,
      transform: [
        {translateX: moves.fly.interpolate({inputRange: [0, 1], outputRange: [awayX, 0]})},
        {translateY: moves.fly.interpolate({inputRange: [0, 1], outputRange: [awayY, 0]})},
        {scale: moves.grow.interpolate({inputRange: [0, 1], outputRange: [ASK_PEEK.tile / ASK_LAYER.face, 1]})},
      ],
    }),
    [moves, awayX, awayY],
  );
  const calm = useRef(reduceMotion);
  calm.current = reduceMotion;
  const leaving = useRef(false);

  // 열림. 한 번이다.
  useEffect(() => {
    const quick = calm.current ? ASK_REDUCED_MS : null;
    Animated.timing(moves.veil, {toValue: 1, duration: quick ?? PRESS_MENU_OPEN_MS, easing: EASE_OUT, useNativeDriver: false}).start();
    Animated.parallel([
      Animated.timing(moves.box, {...alwaysNative, toValue: 1, duration: quick ?? ASK_BOX_MS, easing: EASE_OUT}),
      Animated.timing(moves.stage, {...alwaysNative, toValue: 1, duration: quick ?? 0, easing: EASE_OUT}),
      Animated.spring(moves.sat, {...ASK_TAG_SPRING, ...alwaysNative, toValue: 1}),
      Animated.timing(moves.body, {...alwaysNative, toValue: 1, duration: ASK_REDUCED_MS}),
      Animated.spring(moves.fly, {...ASK_FACE_SPRING, ...alwaysNative, toValue: 1}),
      Animated.spring(moves.grow, {...COMETTO_SPRING, ...alwaysNative, toValue: 1}),
    ]).start();
  }, [moves]);

  // ---- 닫기 -------------------------------------------------------------------
  // 한 번만 보이는 값은 책이 든다. 이 자리 앞에 서 있으면 보인 것이다. 걷히는 중이면 아니다: 닫힌 뒤 셸이 그 자리로 층을 다시 세운다.
  const {receipts} = page;
  useEffect(() => {
    if (leaving.current) return;
    for (const secret of book.secrets()) if (secret.deskKey === at) secret.shown = true;
  }, [book, at, receipts]);
  const [held, setHeld] = useState<AskSecret | null>(null);
  const gone = useRef(false);
  /** 층을 걷는다. 다 본 일은 `AskDesks` 가 걷고(다음에 열면 빈 자리), 하는 중이거나 못 보낸 일은 남아 다시 열 때 선다. */
  const drop = (then?: () => void) => {
    if (gone.current) return;
    gone.current = true;
    onClose();
    then?.();
  };
  /** 다른 에이전트의 자리에 선다. */
  const stand = (key: string) => {
    stood.current = key;
    book.stand(key);
    setStarter(null);
    setChooseFailed(false);
  };
  /**
   * 복사하지 않은 연결 코드가 떠 있으면 첫 닫기는 닫지 않고 그 카드를 보여 준다. 다른 에이전트를 보고 있었으면 그 자리로 돌아가 보여 준다. 한 번 더 닫으면
   * 닫힌다(갇히지 않게).
   */
  const holds = (): boolean => {
    const left = book.secrets().find(each => !each.copied);
    if (left === undefined) return false;
    const now = Date.now();
    if (left.heldAtMs > 0) return now - left.heldAtMs < HOLD_GAP_MS;
    left.heldAtMs = now;
    if (left.deskKey !== at) stand(left.deskKey);
    // 자판이 올라와 있으면 작은 폰에서는 코드의 끝만 보이고 「복사하기」가 가려진다.
    Keyboard.dismiss();
    setHeld(left);
    haptics.warning();
    AccessibilityInfo.announceForAccessibility(LINK_ONCE_LEAD);
    if (!calm.current) {
      moves.shake.setValue(0);
      Animated.timing(moves.shake, {...alwaysNative, toValue: 1, duration: ASK_SHAKE_MS, easing: EASE_OUT}).start();
    }
    return true;
  };
  const back = () => {
    Animated.timing(moves.pull, {...alwaysNative, toValue: 0, duration: PRESS_MENU_OPEN_MS, easing: EASE_OUT}).start();
  };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const leave = (then?: () => void) => {
    if (leaving.current) return;
    if (holds()) return back();
    leaving.current = true;
    Keyboard.dismiss();
    // 마이크를 먼저 닫는다. 이미 한 말은 확정되는 대로 쓰던 글에 남는다.
    dictation.stop();
    if (menu.open) menu.set(false);
    const quick = calm.current ? ASK_REDUCED_MS : null;
    const out = {...alwaysNative, toValue: 0} as const;
    Animated.timing(moves.veil, {toValue: 0, duration: quick ?? PRESS_MENU_CLOSE_MS, easing: EASE_OUT, useNativeDriver: false}).start();
    Animated.parallel([
      Animated.timing(moves.stage, {...out, duration: ASK_REDUCED_MS, easing: EASE_OUT}),
      Animated.timing(moves.box, {...out, duration: quick ?? ASK_BOX_FADE_MS, easing: EASE_OUT}),
      ...(quick === null
        ? ([[moves.fly, 0], [moves.grow, 0], [moves.pull, 0]] as const).map(([value, toValue]) =>
            Animated.timing(value, {...alwaysNative, toValue, duration: COMETTO_RETURN_MS, easing: COMETTO_RETURN_EASE}),
          )
        : [Animated.timing(moves.body, {...out, duration: quick})]),
    ]).start();
    timer.current = setTimeout(() => drop(then), quick ?? COMETTO_RETURN_MS);
  };
  // 층을 연 손짓의 두 번째 톡이 빈 곳에 떨어진다. 점이 선 얼굴을 두 번 톡 하면 답이 보이자마자 닫히고 본 것이 된다.
  const [stoodAtMs] = useState(Date.now);
  const leaveByTap = () => {
    if (Date.now() - stoodAtMs >= CONFIRM_ARM_MS) leave();
  };
  /** 뒤로 · 문지르기: 목록이 펴져 있으면 목록만 걷는다. */
  const listed = menu.open && choosing;
  const retreat = () => (listed ? menu.set(false) : leave());
  const latest = useRef({leave, back, drop, retreat, listed});
  latest.current = {leave, back, drop, retreat, listed};
  // 알림이 새 입구로 들어오면 목적지를 가리지 않게 바로 걷는다(#4667). 붙잡지 않는다.
  useDismissOnEntry(() => latest.current.drop());
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      latest.current.retreat();
      return true;
    });
    return () => subscription.remove();
  }, []);
  /** 넘친 대화 위에서 시작한 손짓은 굴리기다. */
  const rolling = useRef(false);
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, {dx, dy}) =>
          !leaving.current && !rolling.current && !latest.current.listed && dy > ASK_LAYER.pullStart && dy > Math.abs(dx),
        onPanResponderMove: (_, {dy}) => moves.pull.setValue(Math.max(0, dy)),
        onPanResponderRelease: (_, {dy}) => (dy > ASK_LAYER.pullClose ? latest.current.leave() : latest.current.back()),
        onPanResponderTerminate: () => latest.current.back(),
      }),
    [moves],
  );

  // ---- 쓰기와 보내기 -----------------------------------------------------------
  const input = useRef<React.ComponentRef<typeof SendBar>>(null);
  const [starter, setStarter] = useState<AskStarter | null>(null);
  const [focusAtOpen] = useState(session === null && agent !== null);
  /** 듣기: 글을 쓰기 시작할 때 한 번 귀를 기울인다. */
  const listened = useRef(false);
  /** 쓰기 시작하면 그때 받는 쪽을 붙든다. 그 뒤로는 손으로 고를 때만 바뀐다. */
  const writeTo = (text: string) => {
    if (text !== '' && shown !== null) stood.current ??= at;
    book.write({draft: text, to: text === '' ? null : shown});
  };
  const onChangeText = (text: string) => {
    writeTo(text);
    if (text === '') return;
    setMicPressed(false);
    if (listened.current || waiting) return;
    listened.current = true;
    play('curious');
  };
  // ---- 말로 시키기 --------------------------------------------------------------
  /** 이 층에서 마이크를 눌렀다. 누르기 전에는 권한이 꺼져 있어도 아무 말도 하지 않는다. */
  const [micPressed, setMicPressed] = useState(false);
  const dictation = useDictation({
    read: () => book.read().draft,
    write: text => {
      writeTo(text);
      if (!gone.current) AccessibilityInfo.announceForAccessibility(text);
    },
  });
  /** 마이크를 여는 중부터 마지막 말이 붙을 때까지. 이동안 보내면 방금 한 말이 빠진다. */
  const hearing = dictation.phase === 'asking' || dictation.waiting;
  const onMic = () => {
    if (hearing) return dictation.stop();
    setMicPressed(true);
    setChooseFailed(false);
    Keyboard.dismiss();
    dictation.start();
  };
  const deaf = !micPressed || hearing ? null
    : dictation.block === 'denied' ? 'denied'
    : dictation.block === 'failed' || dictation.ended === 'failed' ? 'failed'
    : null;

  const online = useOnline();
  const consent = useConsent();
  const permission = useConsentSend({
    directory, dmAgent: agent, draft: {text: draft}, attachments: [], tray: [],
    channelId: session?.channelId ?? undefined, offline: !online, picksReceiver: true,
    restore: original => writeTo(original.text), focus: () => input.current?.focus(),
    enqueue: rows => sendDraft(draft, rows?.[0].clientMsgId),
  });

  function submit(value: string): void {
    if (hearing || receiver() === null || !value.trim() || permission.blocked || session?.channelId === null) return;
    if (!consent || consent.data?.mode === 'off') sendDraft(value);
    else if (value === draft) permission.submit();
  }

  function sendDraft(value: string, preparedId?: string): void {
    // 듣는 동안에는 단추도 자판의 보내기도 보내지 않는다.
    if (hearing) return;
    const to = receiver();
    const body = value.trim();
    // 같은 순간의 두 번째 누름: 첫 누름이 쓰던 말을 이미 가져갔다. 다시 그리기를 기다리지 않는다.
    if (to === null || body === '' || book.read().draft.trim() === '') return;
    // 앞의 말로 대화를 여는 중이다. 쓰던 말은 그대로 두고, 열리면 보낼 수 있다.
    if (book.read().desks[deskKey(to)]?.channelId === null) return;
    stood.current = deskKey(to);
    book.write({draft: '', to: null});
    setStarter(null);
    setChooseFailed(false);
    setMicPressed(false);
    setAct(null);
    listened.current = false;
    input.current?.blur();
    if (!preparedId) void quickAsk.ask(to, body);
    else void quickAsk.ask(to, body, preparedId).then(queued => {
      if (!queued) consentLine.abandon(preparedId);
    });
  }
  const onChoose = (next: RosterMember) => {
    const key = deskKey(next);
    // 끊긴 에이전트에게 시킨 말은 버리지 않고 입력칸에 도로 채운다. 다른 에이전트를 고르면 그대로 보내면 된다.
    const kept = cut ? session?.asks[session.asks.length - 1] : undefined;
    if (kept !== undefined && book.read().draft.trim() === '') book.write({draft: kept});
    if (book.read().draft.trim() !== '') book.write({to: next});
    // 하는 일이나 답이 선 자리면 자판을 새로 올려 가리지 않는다.
    const blank = book.read().desks[key] === undefined;
    stand(key);
    if (blank && !hearing) input.current?.focus();
    void save(next.id).then(saidYes => {
      // 적지 못한 것은 다음에 열 때의 기본값이다. 고른 얼굴은 이 층에서 그대로다: 쓰던 말이 고르지 않은 쪽으로 가지 않는다.
      if (!saidYes && stood.current === key) setChooseFailed(true);
    });
  };
  // 자판을 받지 않고 열리면(이어 보기 · 쉬는 중) 화면을 읽어 주는 기능이 층 안에서 시작하게 한다.
  // 목록이 걷히면 그 목록을 연 이름으로 돌아온다.
  const spoken = useRef<View>(null);
  const away = useRef(!focusAtOpen);
  useEffect(() => {
    if (menu.open) {
      away.current = true;
      return;
    }
    if (!away.current) return;
    away.current = false;
    const handle = findNodeHandle(spoken.current);
    if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
  }, [menu.open]);

  const onResend = (nth: number) => {
    const to = receiver();
    const body = unsent[nth];
    if (to === null || body === undefined || book.read().desks[deskKey(to)]?.channelId === null) return;
    if (consent && consent.data?.mode !== 'off') {
      if (book.read().draft) return;
      book.dropUnsent(at, nth);
      writeTo(body);
      input.current?.focus();
      return;
    }
    book.dropUnsent(at, nth);
    void quickAsk.ask(to, body);
  };
  const shake = moves.shake.interpolate({
    inputRange: ASK_SHAKE_X.map((_, step) => step / (ASK_SHAKE_X.length - 1)),
    outputRange: [...ASK_SHAKE_X],
  });
  const fillFrom = (text: string) => {
    writeTo(text);
    input.current?.focus();
  };

  return (
    <View
      accessibilityViewIsModal
      onAccessibilityEscape={retreat}
      style={StyleSheet.absoluteFill}
      testID="quick-ask-layer"
      {...pan.panHandlers}>
      <PressBackdrop amount={moves.veil} label={formatMessage('common.action.close')} onPress={leaveByTap} testID="quick-ask-close" />
      {reduceTransparency ? null : (
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, {backgroundColor: palette.bg + TINT, opacity: moves.veil}]}
        />
      )}
      <Animated.View
        pointerEvents="box-none"
        style={[StyleSheet.absoluteFill, {transform: [{translateY: moves.pull}]}]}>
        <Animated.View pointerEvents="box-none" style={[styles.talk, {top: place.talkTop, opacity: shownAt}]}>
          <AskTalk
            key={at}
            book={book}
            data={session === null ? null : data}
            directory={directory}
            viewerMemberId={member.id}
            nowMs={nowMs}
            place={place}
            room={room}
            keyboard={travel}
            trouble={trouble}
            unsent={unsent}
            onResend={onResend}
            onDiscard={nth => book.dropUnsent(at, nth)}
            say={say}
            waiting={waiting}
            paused={!foreground}
            rest={restKey === null ? null : formatMessage(restKey, {name})}
            spoken={spoken}
            receipts={receipts}
            deciding={page.deciding}
            heldKey={held !== null && held.deskKey === at ? held.turnKey : null}
            shake={shake}
            calm={reduceMotion}
            onDecided={onDecided}
            onRolling={on => {
              rolling.current = on;
            }}
            onBlank={leaveByTap}
          />
        </Animated.View>

        <KeyboardPane bottomInset={ASK_LAYER.rest - ASK_LAYER.keyboardGap} style={[styles.pane, resting && styles.paneResting]}>
          <Animated.View
            pointerEvents="box-none"
            style={{
              opacity: moves.box,
              transform: [{translateY: moves.box.interpolate({inputRange: [0, 1], outputRange: [reduceMotion ? 0 : ASK_BOX_RISE, 0]})}],
            }}>
            <View pointerEvents="box-none" onLayout={event => setBoxHeight(event.nativeEvent.layout.height)}>
              {permission.panel}
              <WordNotice words={permission.words} />
              <View pointerEvents="box-none" style={styles.bar}>
                <SendBar
                  ref={input}
                  raised
                  autoFocus={focusAtOpen}
                  value={draft}
                  onChangeText={onChangeText}
                  onSubmit={submit}
                  locked={agent === null}
                  waiting={session?.channelId === null || hearing || permission.blocked}
                  busy={permission.waiting}
                  voice={
                    // 이 기기 · 이 언어로 안 되면 마이크가 아예 없다. 듣는 중에는 언제나 멈출 수 있다.
                    hearing || (agent !== null && dictation.block !== 'unsupported')
                      ? {
                          on: dictation.phase === 'asking' || dictation.phase === 'listening',
                          settling: dictation.phase === 'finishing',
                          text: joinSpoken(draft, dictation.heard),
                          hint: dictation.phase === 'listening' ? formatMessage('quickAsk.voice.listening') : '',
                          label: formatMessage(hearing ? 'quickAsk.voice.stop' : 'quickAsk.voice.start'),
                          level: dictation.level,
                          onPress: onMic,
                        }
                      : undefined
                  }
                  placeholder={
                    starter !== null
                      ? formatMessage(starter.exampleKey)
                      : formatMessage(session === null || cut ? 'quickAsk.box.task' : 'quickAsk.box.followUp')
                  }
                  accessibilityLabel={title}
                  sendLabel={formatMessage('quickAsk.door.ask')}
                  testID="quick-ask"
                />
              </View>
              {deaf === null ? null : (
                <View style={[styles.deaf, deaf === 'denied' && styles.deafAsk, {backgroundColor: veiled}]} testID="quick-ask-deaf">
                  <Sentence style={styles.deafText}>{formatMessage(deaf === 'denied' ? 'quickAsk.voice.denied' : 'quickAsk.voice.failed')}</Sentence>
                  {deaf === 'denied' ? (
                    <QuietButton
                      size="small"
                      label={formatMessage('quickAsk.voice.openSettings')}
                      onPress={() => void Linking.openSettings().catch(() => {})}
                      testID="quick-ask-settings"
                    />
                  ) : null}
                </View>
              )}
              {resting ? null : (
                <View pointerEvents="box-none" style={styles.row}>
                  {starters.length > 0 ? (
                    <FeedChipRow scrollable accessibilityRole="none" style={styles.chips} contentStyle={styles.chipsBody}>
                      {starters.map(item => (
                        <FeedChip
                          key={item.id}
                          raised
                          accessibilityRole="button"
                          label={formatMessage(item.labelKey)}
                          leadingIcon={STARTER_ICON[item.id]}
                          selected={starter?.id === item.id}
                          onPress={() => {
                            setStarter(item);
                            input.current?.focus();
                          }}
                          testID={`quick-ask-starter-${item.id}`}
                        />
                      ))}
                    </FeedChipRow>
                  ) : past.length > 0 ? (
                    // 전에 시킨 일. 누르면 채우기만 하고 보내지 않는다.
                    <FeedChipRow
                      scrollable
                      accessibilityRole="none"
                      accessibilityLabel={formatMessage('quickAsk.past.label')}
                      style={styles.chips}
                      contentStyle={styles.chipsBody}>
                      {past.map((text, nth) => (
                        <View key={text} style={styles.past}>
                          <FeedChip
                            raised
                            shrink
                            accessibilityRole="button"
                            label={text.replace(/\s+/g, ' ')}
                            leadingIcon={CONV_ICONS.recent}
                            onPress={() => fillFrom(text)}
                            testID={`quick-ask-past-${nth}`}
                          />
                        </View>
                      ))}
                    </FeedChipRow>
                  ) : session !== null && session.channelId !== null ? (
                    <View pointerEvents="box-none" style={styles.open}>
                      <FeedChip
                        raised
                        shrink
                        accessibilityRole="button"
                        label={formatMessage('quickAsk.chat.open', {name})}
                        leadingIcon={MENU_ICONS.dm}
                        onPress={() => {
                          const {channelId} = session;
                          if (channelId !== null) leave(() => onOpenConversation(channelId, name));
                        }}
                        testID="quick-ask-open-chat"
                      />
                    </View>
                  ) : null}
                </View>
              )}
            </View>
          </Animated.View>
        </KeyboardPane>

        {shown === null ? null : (
          <AskTop
            agent={shown}
            directory={directory}
            name={name}
            title={title}
            top={insets.top + ASK_LAYER.top}
            choosing={choosing}
            open={menu.open}
            turn={menu.at}
            fresh={fresh.size > 0}
            working={working}
            off={resting || napping !== null}
            act={act}
            onActEnd={() => setAct(null)}
            moving={moving}
            face={flight}
            shown={shownAt}
            spoken={restKey === null ? spoken : undefined}
            onPress={() => menu.set(!menu.open)}
            onPoke={!other && !resting && napping === null && !waiting ? () => play('surprised') : undefined}
            onNameHeight={setNameHeight}
          />
        )}
        {menu.stands && choosing ? (
          <AskMenu
            drop={menu}
            seats={seats}
            chosenId={at}
            off={off}
            fresh={fresh}
            busy={busy}
            directory={directory}
            top={place.menuTop}
            room={place.menuHeight}
            onChoose={onChoose}
            onAway={why => AccessibilityInfo.announceForAccessibility(why)}
          />
        ) : null}
      </Animated.View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    talk: {position: 'absolute', left: 0, right: 0},
    pane: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingBottom: ASK_LAYER.rest,
      pointerEvents: 'box-none',
    },
    paneResting: {paddingBottom: ASK_LAYER.restBottom},
    bar: {paddingHorizontal: SAFE_GUTTER},
    row: {minHeight: ASK_LAYER.rowHeight, marginTop: ASK_LAYER.rowGap},
    // 그림자가 잘리지 않게 위아래로 넓히고 그만큼 당긴다.
    chips: {marginVertical: -ASK_LAYER.rowGap},
    chipsBody: {paddingTop: ASK_LAYER.rowGap, paddingBottom: ASK_LAYER.rowGap},
    past: {maxWidth: ASK_LAYER.pastMaxWidth},
    open: {flexDirection: 'row', paddingHorizontal: SAFE_GUTTER},
    // 마이크를 쓸 수 없는 까닭 한 줄. 말이 길면 단추가 아랫줄로 내려간다.
    deaf: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      alignSelf: 'flex-start',
      columnGap: space.md,
      marginTop: ASK_LAYER.rowGap,
      marginHorizontal: SAFE_GUTTER,
      paddingHorizontal: space.lg,
      paddingVertical: ASK_LAYER.restPadY,
      borderRadius: ASK_LAYER.noticeRadius,
    },
    // 단추가 제 높이를 지므로 안쪽을 줄여 한 줄로 둔다.
    deafAsk: {paddingVertical: space.xs, paddingRight: space.xs},
    deafText: {flexShrink: 1, fontSize: font.label, lineHeight: line.label, color: color.text},
  });
