import type {Directory} from '@momo/core/features/workspace/directory';
import React, {forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState} from 'react';
import {Animated, Pressable, ScrollView, StyleSheet, useWindowDimensions, View} from 'react-native';

import {FailureBanner, Sentence} from '../../design/atoms';
import {ASK_SHIFT_MS, EASE_OUT} from '../../design/motion';
import {BubblesOnly, useStyles} from '../../design/theme';
import {ASK_LAYER, font, homeLook, line, radius, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {EdgeFade, type EdgeFadeHandle} from '../../lib/edgeFade';
import {DEFAULT_DURATION_MS, KEYBOARD_EASING} from '../../lib/useKeyboard';
import type {KeyboardTravel} from '../../lib/useKeyboardHeight';
import {RespondingDots} from '../agents/RespondingDots';
import {RaisedBubbleContext} from '../conversation/rowContexts';
import type {AskBook, AskDecision, AskReceipts} from './askBook';
import type {AskPlace} from './askGeometry';
import type {AskSay} from './askSay';
import {QuickAskTurns, UnsentAsks} from './QuickAskTurns';
import type {AskTurns} from './useAskTurns';
import {useVeiled} from './useVeiled';

/** 누름을 제가 받고 아무것도 하지 않는다: 읽던 글을 누른다고 층이 닫히지 않는다. */
const claim = () => true;

/**
 * 답이 올 자리의 말풍선. 답하는 중이면 점 셋뿐이고, 서버가 더 아는 것이 있을 때만(받았어요 · 앞에 남은 수 · 하는 일 · 까닭) 그 말이 선다.
 * 화면을 읽어 주는 기능은 점뿐일 때도 「답하는 중」을 듣는다.
 */
function AskState({say, waiting, after, paused}: {
  say: AskSay;
  waiting: boolean;
  /** 앞에 글이 있다. */
  after: boolean;
  paused: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const bare = say.dots && !say.told;
  return (
    <View
      accessible
      accessibilityLabel={[say.text, say.sub].filter(Boolean).join(', ')}
      onStartShouldSetResponder={claim}
      style={[styles.state, bare && styles.stateDots, after && styles.restAfter]}
      testID={waiting ? 'quick-ask-waiting' : 'quick-ask-state'}>
      {bare ? null : (
        <View style={styles.stateWords}>
          <Sentence numberOfLines={say.told ? 2 : undefined} style={styles.stateText}>{say.text}</Sentence>
          {say.sub === null ? null : <Sentence style={styles.stateSub}>{say.sub}</Sentence>}
        </View>
      )}
      {say.dots ? <RespondingDots large={bare} paused={paused} /> : null}
    </View>
  );
}

/** 자리가 바뀐 까닭이 자판이면 자판의 길이와 곡선으로, 아니면 말이 옮겨 가는 길이로 간다. 입력칸은 자판이 직접 밀기 때문에 함께 가려면 같아야 한다. */
export function usePace(keyboard: KeyboardTravel): () => {duration: number; easing: (at: number) => number} {
  const last = useRef(keyboard);
  return () => {
    const pushed = last.current !== keyboard;
    last.current = keyboard;
    return pushed
      ? {duration: keyboard.ms > 0 ? keyboard.ms : DEFAULT_DURATION_MS, easing: KEYBOARD_EASING}
      : {duration: ASK_SHIFT_MS, easing: EASE_OUT};
  };
}

export interface AskTalkHandle {
  /** 넘쳐서 굴러가는가. 그 위에서 시작한 손짓은 닫기가 아니라 굴리기다. */
  long: () => boolean;
}

/**
 * 말이 이어지는 자리 하나 (#8126): 시킨 말 → 답 → 승인 카드, 쉬는 까닭, 못 연 까닭. 넘치면 안에서 구르고 잘리는 끝이 옅어진다.
 * **에이전트마다 새로 선다**(부르는 쪽이 `key` 를 준다): 앞 에이전트의 굴린 자리 · 높이 · 이미 선 글의 기억이 다음 에이전트로 새지 않는다.
 *
 * ## 보이는 높이가 바뀌어도 글은 이어서 움직인다
 *
 * 자판이 오르면 보이는 높이가 반으로 준다. 그때 굴러가는 상자의 높이와 굴린 자리를 바꾸면 글이 한 장에 수백 pt 를 건너뛰고, 자판을 따라 천천히 오르는
 * 입력칸과의 사이가 빈다. 그래서 둘 다 그대로 두고 **상자를 옮긴다**(`lift`, 네이티브가 돌린다). 굴릴 수 있는 끝은 `contentInset` 이 옮긴 만큼 맞춘다 —
 * 보이는 것이 바뀌지 않는 값이라 언제 적용되어도 튀지 않는다.
 *
 *   보이는 맨 위 = 굴린 자리 + lift          (창의 위 끝은 바깥 그릇이 자른다)
 *   보이는 높이  = place.talkHeight          (상자의 높이는 자판과 상관없이 `room` 까지다)
 */
export const AskTalk = forwardRef<AskTalkHandle, {
  book: AskBook;
  data: AskTurns | null;
  directory: Directory;
  viewerMemberId: string;
  nowMs: number;
  place: AskPlace;
  /** 이 창에서 말이 이어지는 자리가 가장 클 때의 높이. */
  room: number;
  keyboard: KeyboardTravel;
  /** 못 연 까닭 · 고르지 못한 까닭. */
  trouble: string | null;
  /** 대화를 열지 못해 나가지 못한 말. */
  unsent: readonly string[];
  onResend: (at: number) => void;
  onDiscard: (at: number) => void;
  /** 지금 하는 일. 말이 이어지는 자리의 맨 끝에 선다. */
  say: AskSay | null;
  waiting: boolean;
  /** 점을 세워 둔다(앱이 뒤에 있다). */
  paused: boolean;
  /** 쉬는 까닭. */
  rest: string | null;
  /** 화면을 읽어 주는 기능이 층 안에서 시작할 자리. */
  spoken: React.Ref<View>;
  receipts: AskReceipts;
  deciding: ReadonlyMap<string, AskDecision>;
  heldKey: string | null;
  shake: Animated.AnimatedInterpolation<number>;
  calm: boolean;
  onDecided: (approved: boolean) => void;
  onRolling: (rolling: boolean) => void;
  onBlank: () => void;
}>(function AskTalkView(
  {book, data, directory, viewerMemberId, nowMs, place, room, keyboard, trouble, unsent, onResend, onDiscard, say, waiting, paused, rest, spoken, receipts, deciding, heldKey, shake, calm, onDecided, onRolling, onBlank},
  ref,
) {
  const styles = useStyles(buildStyles);
  const veiled = useVeiled();
  const {width, fontScale} = useWindowDimensions();
  const scroll = useRef<ScrollView>(null);
  const spots = useRef(new Map<string, {y: number; height: number}>());
  const [contentHeight, setContentHeight] = useState(0);
  const {talkHeight} = place;
  const long = contentHeight > talkHeight + 1;
  useImperativeHandle(ref, () => ({long: () => long}), [long]);
  const edges = useRef<EdgeFadeHandle>(null);
  const offset = useRef(0);
  const [lift, setLift] = useState(0);
  const lifted = useRef(0);
  const rise = useRef(new Animated.Value(0)).current;
  // 이어 보는 일의 글은 처음부터 서 있고, 이 자리가 서 있는 동안 온 글만 움직여 들어온다.
  const caughtUp = useRef(data === null);
  const ready = data?.ready === true;
  useEffect(() => {
    if (ready) caughtUp.current = true;
  }, [ready]);
  // 손으로 올려 읽는 중이면 그대로 둔다. 아니면 새 글을 따라간다. 새로 시키면 늘 내 말로 간다.
  //   넘치는 글 답   시킨 말부터 보이게 멈춘다: 끝부터 보이면 거슬러 올라가 읽어야 한다. 시킨 말이 자리를 다 차지하면 답부터다
  //   서버의 한 줄   그 줄의 처음부터
  //   카드           단추가 보이게 끝까지
  const following = useRef(true);
  const dragging = useRef(false);
  const tall = useRef(0);
  const turns = data?.turns ?? [];
  const last = turns[turns.length - 1];
  const said = turns.map(turn => turn.kind).lastIndexOf('said');
  const prose = last?.kind === 'answer' && !last.card;
  const top = last?.kind === 'notice' ? last.key : prose ? turns[said]?.key : undefined;
  const under = prose ? turns[said + 1]?.key : undefined;
  /** 따라가는 동안 보이는 맨 위에 와야 하는 자리. */
  const aim = () => {
    const end = Math.max(0, tall.current - talkHeight);
    const asking = spots.current.get(top ?? '');
    const reply = spots.current.get(under ?? '');
    const spot = asking !== undefined && reply !== undefined && asking.height > talkHeight / 2 ? reply : asking;
    return spot === undefined ? end : Math.min(spot.y, end);
  };
  /**
   * 보이는 맨 위를 `top` 으로 가져간다. 옮길 때는(`glide`) 굴린 자리를 두고 상자를 옮기되, 상자가 창을 다 덮는 만큼만이다. 나머지는 함께 굴린다. 더 옮기면
   * 상자가 닿지 않는 곳이 비어 마지막 카드가 보이지 않는다.
   */
  const show = (seen: number, glide: {duration: number; easing: (at: number) => number} | null) => {
    const most = Math.max(0, Math.min(tall.current, room) - talkHeight);
    const next = Math.min(Math.max(0, glide === null ? lifted.current : seen - offset.current), most);
    const smooth = glide !== null && !calm;
    if (next !== lifted.current) {
      lifted.current = next;
      setLift(next);
      if (smooth) Animated.timing(rise, {...glide, toValue: -next, useNativeDriver: true}).start();
      else rise.setValue(-next);
    }
    const y = seen - next;
    if (glide !== null && Math.abs(y - offset.current) < 1) return;
    scroll.current?.scrollTo({y, animated: smooth});
    // 굴린 소식은 조금 뒤에 온다. 그 사이에 자판이 움직이면 옛 자리로 셈하게 된다.
    if (!smooth) offset.current = y;
  };
  const follow = () => {
    if (!following.current) return;
    dragging.current = false;
    show(aim(), null);
  };
  const latest = useRef(follow);
  latest.current = follow;
  useEffect(() => latest.current(), [top, under]);

  // 보이는 높이가 바뀌었다(자판 · 입력칸 줄). 굴린 자리는 두고 상자를 옮긴다.
  const pace = usePace(keyboard);
  const height = useRef(talkHeight);
  /** 자르는 창의 높이. 줄 때는 글이 다 옮겨 간 뒤에 준다: 먼저 줄이면 아래의 카드가 사라졌다가 다시 올라온다. */
  const [cutAt, setCutAt] = useState(talkHeight);
  const moved = () => {
    const glide = pace();
    const seen = Math.min(Math.max(0, offset.current + lifted.current), Math.max(0, tall.current - talkHeight));
    show(following.current ? aim() : seen, glide);
    return calm ? 0 : glide.duration;
  };
  const move = useRef(moved);
  move.current = moved;
  useLayoutEffect(() => {
    if (height.current === talkHeight) return undefined;
    height.current = talkHeight;
    const settle = setTimeout(() => {
      setCutAt(talkHeight);
      latest.current();
    }, move.current());
    return () => clearTimeout(settle);
  }, [talkHeight]);
  const cut = Math.max(cutAt, talkHeight);

  useEffect(() => edges.current?.follow(offset.current + lift, contentHeight, talkHeight), [contentHeight, talkHeight, lift]);
  const asked = data?.session.asks.length ?? 0;
  useEffect(() => {
    following.current = true;
    dragging.current = false;
    latest.current();
  }, [asked]);
  // 붙잡은 카드를 보이는 곳으로 민다. 막 돌아온 자리면 자리를 잰 뒤다.
  useEffect(() => {
    if (heldKey === null) return undefined;
    const wait = requestAnimationFrame(() => {
      const spot = spots.current.get(heldKey);
      const over = spot === undefined ? 0 : spot.y + spot.height + 2 * ASK_LAYER.talkPadY - (offset.current + lifted.current + talkHeight);
      if (over > 0) scroll.current?.scrollTo({y: offset.current + over, animated: !calm});
    });
    return () => cancelAnimationFrame(wait);
  }, [heldKey, talkHeight, calm]);

  return (
    <EdgeFade ref={edges} length={ASK_LAYER.fade}>
      <View style={long && [styles.window, {height: cut}]} testID="quick-ask-window">
        <Animated.View style={{transform: [{translateY: rise}]}}>
          <ScrollView
            ref={scroll}
            // 넘치면 높이를 적어 준다. 적지 않으면 창이 줄 때 상자도 창만큼 줄어서, 옮긴 만큼 아래가 비고 카드의 단추가 사라진다.
            style={[styles.scroll, {maxHeight: room}, long ? {height: Math.min(contentHeight, room)} : styles.loose]}
            contentInset={{top: lift, bottom: Math.min(contentHeight, room) - Math.min(contentHeight, talkHeight) - lift}}
            scrollToOverflowEnabled
            keyboardShouldPersistTaps="handled"
            scrollEnabled={long}
            scrollEventThrottle={16}
            showsVerticalScrollIndicator={false}
            onTouchStart={() => onRolling(long)}
            onTouchEnd={() => onRolling(false)}
            onTouchCancel={() => onRolling(false)}
            onScrollBeginDrag={() => {
              dragging.current = true;
            }}
            onScroll={({nativeEvent: {contentOffset, contentSize}}) => {
              offset.current = contentOffset.y;
              const seen = contentOffset.y + lifted.current;
              // 스스로 옮긴 것은 손이 아니다.
              if (dragging.current) following.current = contentSize.height - seen - talkHeight <= space.xl;
              edges.current?.follow(seen, contentSize.height, talkHeight);
            }}
            onContentSizeChange={(_, size) => {
              tall.current = size;
              setContentHeight(size);
              follow();
              // 막 선 글의 자리는 조금 뒤에 잰다.
              requestAnimationFrame(() => latest.current());
            }}
            testID="quick-ask-scroll">
            {/* 말풍선과 카드 사이의 빈 곳도 「빈 곳」이다: 누르면 닫힌다. 말풍선과 카드는 누름을 제가 받는다. */}
            <Pressable accessible={false} onPress={onBlank} style={styles.talkBody} testID="quick-ask-blank">
              {trouble === null ? null : (
                <View onStartShouldSetResponder={claim} style={styles.trouble}>
                  <FailureBanner message={trouble} testID="quick-ask-error" />
                </View>
              )}
              {unsent.length === 0 ? null : (
                <BubblesOnly>
                  <UnsentAsks bodies={unsent} directory={directory} viewerMemberId={viewerMemberId} onResend={onResend} onDiscard={onDiscard} />
                </BubblesOnly>
              )}
              {data === null ? null : (
                <BubblesOnly>
                  <RaisedBubbleContext.Provider value>
                    <QuickAskTurns
                      book={book}
                      data={data}
                      directory={directory}
                      viewerMemberId={viewerMemberId}
                      nowMs={nowMs}
                      fresh={caughtUp.current}
                      sayRise={Math.max(0, place.boxTop - place.talkTop - Math.min(contentHeight, talkHeight))}
                      top={`${place.talkTop} ${talkHeight}`}
                      receipts={receipts}
                      deciding={deciding}
                      spots={spots}
                      heldKey={heldKey}
                      shake={shake}
                      onDecided={onDecided}
                    />
                  </RaisedBubbleContext.Provider>
                </BubblesOnly>
              )}
              {say === null ? null : <AskState say={say} waiting={waiting} after={turns.length > 0} paused={paused} />}
              {rest === null ? null : (
                <View
                  ref={spoken}
                  accessible
                  onStartShouldSetResponder={claim}
                  style={[
                    styles.rest,
                    data !== null && styles.restAfter,
                    // 글자가 커지면 폭도 함께 커진다. 한 줄에 한 낱말씩 서지 않게.
                    {maxWidth: Math.min(width - 2 * SAFE_GUTTER, ASK_LAYER.restMaxWidth * Math.max(1, fontScale)), backgroundColor: veiled},
                  ]}>
                  <Sentence style={styles.restText} testID="quick-ask-resting">
                    {rest}
                  </Sentence>
                </View>
              )}
            </Pressable>
          </ScrollView>
        </Animated.View>
      </View>
    </EdgeFade>
  );
});

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    window: {overflow: 'hidden'},
    // 바깥 그릇이 보이는 높이로 자른다. 상자는 그보다 커도 줄어들지 않는다.
    scroll: {flexGrow: 0, flexShrink: 0},
    // 넘치지 않는 동안에는 자르지 않는다 — 내 말이 입력칸에서 올라오는 길이 이 상자 밖이다.
    loose: {overflow: 'visible'},
    talkBody: {paddingVertical: ASK_LAYER.talkPadY},
    trouble: {paddingHorizontal: SAFE_GUTTER, paddingBottom: ASK_LAYER.cardGap},
    rest: {
      alignSelf: 'center',
      paddingHorizontal: space.lg,
      paddingVertical: ASK_LAYER.restPadY,
      borderRadius: radius.card,
    },
    restAfter: {marginTop: ASK_LAYER.turnGap},
    state: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: space.sm,
      maxWidth: ASK_LAYER.noticeMaxWidth,
      marginHorizontal: SAFE_GUTTER,
      paddingHorizontal: ASK_LAYER.waitPadX,
      paddingVertical: ASK_LAYER.waitPadY,
      borderRadius: ASK_LAYER.waitRadius,
      backgroundColor: homeLook(color).lift,
      boxShadow: color.elevationRest,
    },
    stateDots: {paddingHorizontal: ASK_LAYER.waitDotsX, paddingVertical: ASK_LAYER.waitDotsY},
    stateWords: {flexShrink: 1},
    stateText: {fontSize: font.label, lineHeight: line.label, fontVariant: ['tabular-nums'], color: color.text},
    stateSub: {fontSize: font.caption, lineHeight: line.caption, color: color.textMuted},
    restText: {fontSize: font.body, lineHeight: line.body, textAlign: 'center', color: color.text},
  });
