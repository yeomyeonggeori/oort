import type {Directory} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Animated, Easing, Image, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE} from '../../design/atoms';
import {CONV_ICONS} from '../../design/icons';
import {useKeyboardAppearance, usePalette, useStyles} from '../../design/theme';
import {ds2Radius, font, line, slopTo, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {Avatar} from './Avatar';
import {CONV} from './convDesign';
import {SearchGlass, searchGlassEdge} from './searchGlass';

// =============================================================================
// 대화 머리가 찾는 칸으로 바뀐 모습 (#5364 · #6028 · #7515 → #8126, 확정 시안 4판 A) — 뒤로 원과 유리 칸 하나.
//
// 칸 안에는 고른 조건(사람 얼굴 · 날짜), 입력, 건수(접힌 대화일 때), 비우기가 한 줄로 선다. 좁히기 알약은 자판 위에 있다(`ConversationSearchBar`).
//
// 안전 영역 · 연결 띠 · 요약 줄은 머리(`ConversationHeader`)가 그대로 진다. 줄의 높이가 머리 줄과 같아 찾기를 열어도 목록 위 여백이 움직이지 않는다.
//
// 입력값은 **동기**다(`useConversationSearch` 머리말) — 한글 조합이 끊기지 않게 키 입력마다 그 자리에서 바뀐다.
// =============================================================================

/** 비우기의 눈에 보이는 원. 엄지 44 는 `slopTo` 가 채운다. */
const CLEAR_SIZE = 20;
const CLEAR_SLOP = slopTo(CLEAR_SIZE);
const TOKEN_SIZE = 26;
const TOKEN_SLOP = {top: slopTo(TOKEN_SIZE), bottom: slopTo(TOKEN_SIZE), left: 2, right: 2};
/** 칸이 자라기 시작하는 폭 — 머리의 단추 묶음이 서 있던 자리다. */
const FIELD_START = 92;
const GROW_MS = 400;

export interface SearchCount {
  total: number;
  more: boolean;
}

export function ConversationSearchRow({
  query,
  onChangeQuery,
  onSubmit,
  onFocus,
  onClose,
  onWipe,
  isDm,
  directory,
  personId = null,
  personLabel = null,
  dateLabel = null,
  onClearPerson,
  onClearDate,
  searching = false,
  tooShort = false,
  count = null,
}: {
  query: string;
  onChangeQuery: (next: string) => void;
  onSubmit: () => void;
  onFocus?: () => void;
  onClose: () => void;
  /** 찾을 말과 두 조건을 한 번에 비운다. */
  onWipe: () => void;
  /** 범위를 말하는 안내문이 갈린다 — 채널은 「이 채널에서 찾기」, DM 은 「이 대화에서 찾기」. 입력칸의 낭독 이름이기도 하다. */
  isDm: boolean;
  directory: Directory;
  personId?: string | null;
  personLabel?: string | null;
  dateLabel?: string | null;
  onClearPerson: () => void;
  onClearDate: () => void;
  searching?: boolean;
  tooShort?: boolean;
  /** 접힌 대화의 결과 수. 펼친 동안에는 넘기기 알약이 말한다. */
  count?: SearchCount | null;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  const formatMessage = useFormatMessage();
  const inputRef = useRef<TextInput | null>(null);
  const scope = formatMessage(isDm ? 'mobile.convSearch.placeholderDm' : 'mobile.convSearch.placeholderChannel');
  const filtered = personId !== null || dateLabel !== null;
  const suggestion = filtered ? formatMessage('mobile.convSearch.placeholderTerm') : scope;

  // 단추 묶음이 있던 자리에서 왼쪽으로 자라며 이름 알약의 자리를 채운다. 폭만 움직인다.
  const {width} = useWindowDimensions();
  const reduceMotion = useReduceMotionRef();
  const [grown] = useState(() => new Animated.Value(reduceMotion.current ? 1 : 0));
  useEffect(() => {
    const run = Animated.timing(grown, {toValue: 1, duration: reduceMotion.current ? 0 : GROW_MS, easing: Easing.bezier(0.22, 1, 0.36, 1), useNativeDriver: false});
    run.start();
    return () => run.stop();
  }, [grown, reduceMotion]);
  const room = Math.max(0, width - 2 * CONV.headPadX - CONV.circle - CONV.headGap - FIELD_START);
  const marginLeft = grown.interpolate({inputRange: [0, 1], outputRange: [room, 0]});

  return (
    <View pointerEvents="box-none" style={styles.row} testID="conversation-search-row">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={formatMessage('mobile.convSearch.close')}
        onPress={onClose}
        hitSlop={slopTo(CONV.circle)}
        style={({pressed}) => [styles.circle, pressed && styles.pressed]}
        testID="conversation-search-close">
        <SearchGlass radius={CONV.circle / 2} testID="conversation-search-close-glass" />
        <Image source={CONV_ICONS.left} style={[styles.glyph, {tintColor: palette.text}]} />
      </Pressable>
      <Animated.View style={[styles.field, {marginLeft}]} testID="conversation-search-field">
        <SearchGlass radius={CONV.circle / 2} testID="conversation-search-field-glass" />
        <Image accessibilityElementsHidden source={CONV_ICONS.search} style={[styles.glyph, {tintColor: palette.text}]} />
        {personId !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('mobile.convSearch.clearFilter', {label: personLabel ?? ''})}
            onPress={onClearPerson}
            hitSlop={TOKEN_SLOP}
            style={({pressed}) => (pressed ? styles.tokenPressed : null)}
            testID="conversation-search-token-person">
            <Avatar directory={directory} memberId={personId} size={TOKEN_SIZE} ground="muted" />
          </Pressable>
        ) : null}
        {dateLabel !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('mobile.convSearch.clearFilter', {label: dateLabel})}
            onPress={onClearDate}
            hitSlop={TOKEN_SLOP}
            style={({pressed}) => [styles.token, pressed && styles.tokenPressed]}
            testID="conversation-search-token-date">
            <Text style={styles.tokenText} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
              {dateLabel}
            </Text>
          </Pressable>
        ) : null}
        <View style={styles.inputBox}>
          {/* 권하는 말은 글자로 따로 그린다 — iOS 는 접근성 글자 크기에서 입력칸의 제 것을 작게 가라앉히거나 아예 그리지 않는다(iOS 27.2 실측). */}
          {query === '' ? (
            <Text style={styles.suggestion} numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} accessible={false} testID="conversation-search-suggestion">
              {suggestion}
            </Text>
          ) : null}
          <TextInput
            ref={inputRef}
            style={styles.input}
            // 동기. `useConversationSearch` 머리말 — 늦는 것은 요청뿐이다.
            value={query}
            onChangeText={onChangeQuery}
            onSubmitEditing={onSubmit}
            // 자판은 결과가 펼쳐질 때 화면이 내린다 — 여기서 먼저 내리면 대화가 두 번 움직인다.
            submitBehavior="submit"
            onFocus={onFocus}
            placeholder={suggestion}
            placeholderTextColor="transparent"
            keyboardAppearance={keyboardAppearance}
            accessibilityLabel={scope}
            autoFocus
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            testID="conversation-search-input"
          />
        </View>
        {searching ? (
          <ActivityIndicator
            size="small"
            color={palette.text}
            accessibilityLabel={formatMessage('mobile.convSearch.searching')}
            testID="conversation-search-searching"
          />
        ) : tooShort ? (
          <Text style={styles.say} accessibilityLiveRegion="polite" maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} testID="conversation-search-too-short">
            {formatMessage('mobile.convSearch.tooShortShort')}
          </Text>
        ) : count !== null ? (
          <Text
            style={styles.say}
            accessibilityLabel={formatMessage(count.more ? 'mobile.convSearch.countSpokenMore' : 'mobile.convSearch.countSpoken', {count: count.total})}
            accessibilityLiveRegion="polite"
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            testID="conversation-search-count">
            {count.more ? `${count.total}+` : count.total}
          </Text>
        ) : null}
        {query !== '' || filtered ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('mobile.convSearch.clearInput')}
            onPress={() => {
              onWipe();
              inputRef.current?.focus();
            }}
            hitSlop={CLEAR_SLOP}
            style={styles.clear}
            testID="conversation-search-clear">
            <Image source={CONV_ICONS.cross} style={[styles.clearIcon, {tintColor: palette.surface}]} />
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 머리 줄과 같은 높이 · 여백 · 간격이라 줄이 바뀌어도 뒤로 원이 제자리다(`ConversationHeader` 의 `row`).
    row: {
      minHeight: CONV.headHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: CONV.headGap,
      paddingHorizontal: CONV.headPadX,
    },
    circle: {
      width: CONV.circle,
      height: CONV.circle,
      borderRadius: CONV.circle / 2,
      alignItems: 'center',
      justifyContent: 'center',
      ...searchGlassEdge(color),
    },
    pressed: {borderColor: color.textFaint},
    glyph: {width: CONV.glyph, height: CONV.glyph},
    field: {
      flex: 1,
      minWidth: 0,
      height: CONV.circle,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingLeft: space.md,
      paddingRight: space.sm,
      borderRadius: CONV.circle / 2,
      ...searchGlassEdge(color),
    },
    token: {
      height: TOKEN_SIZE,
      maxWidth: '40%',
      justifyContent: 'center',
      paddingHorizontal: space.sm,
      borderRadius: ds2Radius.pill,
      backgroundColor: color.accent,
    },
    tokenPressed: {transform: [{scale: 0.9}]},
    tokenText: {fontSize: font.label, lineHeight: line.label, fontWeight: '700', color: color.onAccent},
    inputBox: {flex: 1, minWidth: 0, alignSelf: 'stretch', justifyContent: 'center'},
    // 위아래 여백은 알약이 진다.
    input: {flex: 1, paddingVertical: 0, fontSize: font.body, color: color.text},
    suggestion: {position: 'absolute', left: 0, right: 0, fontSize: font.body, color: color.text},
    say: {fontSize: font.label, lineHeight: line.label, fontWeight: '700', color: color.text, fontVariant: ['tabular-nums']},
    clear: {
      width: CLEAR_SIZE,
      height: CLEAR_SIZE,
      borderRadius: CLEAR_SIZE / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: color.text,
    },
    clearIcon: {width: 10, height: 10},
  });
