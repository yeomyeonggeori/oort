import React, {useEffect, useMemo, useState} from 'react';
import {
  AccessibilityInfo,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  BUBBLE_CORNER_IDS,
  BUBBLE_CORNER_RADIUS,
  BUBBLE_MINE_TOKEN_IDS,
  BUBBLE_OTHER_TOKEN_IDS,
  bubbleCornerIdForRadius,
  hasCustomBubbleStyle,
  matchBubbleMineToken,
  matchBubbleOtherToken,
  patchBubbleCorner,
  patchBubbleMine,
  patchBubbleOther,
  resetBubbleStyle,
  resolveBubbleMine,
  resolveBubbleOther,
  type BubbleCornerId,
  type BubbleMineRejection,
  type BubbleMineTokenColors,
  type BubbleMineTokenId,
  type BubbleOtherRejection,
  type BubbleOtherTokenColors,
  type BubbleOtherTokenId,
} from '@momo/core/design/bubble';

import {
  conversationFloor,
  otherBubbleFill,
  resolveBubbleTokens,
} from '../features/conversation/bubble';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {OutlineButton, STACK_PILL_SCALE, Sentence} from './atoms';
import {GroupCard, GroupLabel, ListRow} from './sheetParts';
import {
  normalizeCustomHex,
  useKeyboardAppearance,
  usePalette,
  useStyles,
  useTheme,
} from './theme';
import {
  DISABLED_OPACITY,
  SAFE_GUTTER,
  TOUCH_TARGET,
  font,
  line,
  radius,
  slopTo,
  space,
  type Palette,
} from './tokens';

// =============================================================================
// 말풍선 꾸미기 (시안 8 C6, #6591, ADR-0186 증보 v10 C10-18, ADR-0174).
//
// 폰 설정 › 보기 › 테마의 「말풍선」 묶음이다.
// - 미리보기 (실제 대화 바닥 위 남·내 말풍선)
// - 내 말풍선: ① 테마를 따라감(강조색) ② 에이전트 ③ 정상 ④ 주의 ⑤ 위험 ⑥ 직접 고른 색
//   + 도움말 + 「직접 입력」 줄
// - 남 말풍선: ① 테마를 따라감(기본 옅은 면) ② 에이전트 ③ 정상 ④ 주의 ⑤ 강조색
//   + 도움말 (직접 입력 없음)
// - 모서리: 둥글게(22) · 보통(18) · 각지게(8) + 「처음 값으로」 줄(늘 보임)
//
// 색 칸 ②~⑤는 지금 테마·모드의 토큰 색을 그대로 쓴다(새 hex 정의 0).
// 저장은 코어 외양 레코드의 기존 `bubble` 칸(이 기기)이고 새 저장 칸 · 서버 요청은 0이다.
// 배치(말풍선/줄) 선택지는 열지 않으며, 기존 배치 값이 있더라도 건드리지 않는다.
// =============================================================================

/** 시안 `.bsw` 지름 28pt. 눌림 영역은 `slopTo(28)` = 8pt를 더해 44pt(`TOUCH_TARGET`)를 지킨다. */
const SWATCH_SIZE = 28;
/** 시안 `.bsw.sel`: 색 원 밖으로 surface 2pt 틈 + ink 2pt 링 = 4pt. */
const SWATCH_RING_OUTSET = 4;
const SWATCH_HIT_SLOP = slopTo(SWATCH_SIZE);

/** 시안 `.crn i`: 44 × 26pt 모서리 표본 도형. */
const CORNER_SAMPLE_HEIGHT = 26;

const MINE_TOKEN_KEY = {
  agent: 'settings.bubble.tokenAgent',
  ok: 'settings.bubble.tokenOk',
  warn: 'settings.bubble.tokenWarn',
  danger: 'settings.bubble.tokenDanger',
} as const satisfies Record<BubbleMineTokenId, string>;

const OTHER_TOKEN_KEY = {
  agent: 'settings.bubble.tokenAgent',
  ok: 'settings.bubble.tokenOk',
  warn: 'settings.bubble.tokenWarn',
  signal: 'settings.bubble.tokenSignal',
} as const satisfies Record<BubbleOtherTokenId, string>;

const CORNER_KEY = {
  round: 'settings.bubble.cornerRound',
  regular: 'settings.bubble.cornerRegular',
  square: 'settings.bubble.cornerSquare',
} as const satisfies Record<BubbleCornerId, string>;

const REJECT_KEY = {
  'invalid-hex': 'settings.bubble.rejectInvalidHex',
  'near-other': 'settings.bubble.rejectNearOther',
  unreachable: 'settings.bubble.rejectUnreachable',
} as const satisfies Record<BubbleMineRejection | BubbleOtherRejection, string>;

/** 시안 `.crn i`의 둥글게(13)·보통(11)·각지게(5)를 폰 반경/간격 토큰에 맞춘 표본 반경. */
const cornerSampleRadius: Readonly<Record<BubbleCornerId, number>> = {
  round: radius.row,
  regular: radius.badge,
  square: space.xs,
};

function ColorSwatch({
  hex,
  selected,
  disabled = false,
  empty = false,
  accessibilityLabel,
  onPress,
  testID,
}: {
  hex: string;
  selected: boolean;
  disabled?: boolean;
  empty?: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{selected, disabled}}
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      hitSlop={SWATCH_HIT_SLOP}
      onPress={onPress}
      style={[styles.swatchHit, disabled && styles.swatchDisabled]}
      testID={testID}>
      {selected ? (
        <View
          pointerEvents="none"
          style={styles.swatchRing}
          testID={`${testID}-ring`}
        />
      ) : null}
      <View
        pointerEvents="none"
        style={[
          styles.swatchCircle,
          {backgroundColor: hex},
          empty && styles.swatchEmpty,
        ]}
      />
    </Pressable>
  );
}

export function BubbleControl(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const keyboardAppearance = useKeyboardAppearance();
  const formatMessage = useFormatMessage();
  const {fontScale} = useWindowDimensions();
  const stackWide = fontScale >= STACK_PILL_SCALE;
  const {bubble, setBubble, signal} = useTheme();

  const resolved = useMemo(
    () => resolveBubbleTokens(palette, bubble, signal),
    [palette, bubble, signal],
  );
  const {tokens, mineState, otherState} = resolved;
  const floor = conversationFloor(palette);
  const inks = useMemo(
    (): [string, string] => [palette.text, palette.onPrimary],
    [palette.text, palette.onPrimary],
  );

  // 지금 테마 · 지금 모드의 토큰 색 (새 hex 정의 없음).
  const mineTokens = useMemo<BubbleMineTokenColors>(
    () => ({
      agent: palette.agent,
      ok: palette.ok,
      warn: palette.warn,
      danger: palette.danger,
    }),
    [palette.agent, palette.ok, palette.warn, palette.danger],
  );
  const otherTokens = useMemo<BubbleOtherTokenColors>(
    () => ({
      agent: palette.agentSurface,
      ok: palette.okSurface,
      warn: palette.warnSurface,
      signal: palette.accentSurface,
    }),
    [palette.agentSurface, palette.okSurface, palette.warnSurface, palette.accentSurface],
  );

  const mineHex = bubble?.mine?.bg;
  const otherHex = bubble?.other?.bg;
  const mineToken = matchBubbleMineToken(mineHex, mineTokens);
  const mineCustomSelected = mineHex !== undefined && mineToken === null;
  const otherToken = matchBubbleOtherToken(otherHex, otherTokens, signal);
  const cornerId = bubbleCornerIdForRadius(bubble?.radius);
  const hasCustom = hasCustomBubbleStyle(bubble);

  const [customOpen, setCustomOpen] = useState(false);
  const [draft, setDraft] = useState(mineCustomSelected && mineHex ? mineHex : '');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mineCustomSelected && mineHex) {
      setDraft(mineHex);
    } else if (!mineHex) {
      setDraft('');
    }
  }, [mineCustomSelected, mineHex]);

  const announce = (message: string) => {
    AccessibilityInfo.announceForAccessibility?.(message);
  };

  const reject = (reason: BubbleMineRejection) => {
    const message = formatMessage(REJECT_KEY[reason]);
    setError(message);
    announce(message);
  };

  const formatAdjusted = (inputHex: string, usedHex: string) =>
    formatMessage('settings.bubble.adjustedNotice', {
      input: inputHex.toUpperCase(),
      used: usedHex.toUpperCase(),
    });

  const selectMineDefault = () => {
    setError(null);
    setDraft('');
    setBubble(patchBubbleMine(bubble, null));
  };

  const selectMineToken = (id: BubbleMineTokenId) => {
    const hex = mineTokens[id];
    const check = resolveBubbleMine(hex, {floor, otherBg: tokens.other.bg, inks});
    if (!check.ok) {
      reject(check.reason);
      return;
    }
    setError(null);
    setDraft('');
    setBubble(patchBubbleMine(bubble, hex));
    if (check.adjusted) {
      announce(formatAdjusted(hex, check.bg));
    }
  };

  const pressMineCustomSwatch = () => {
    setCustomOpen(true);
  };

  const applyCustomMine = () => {
    const hex = normalizeCustomHex(draft);
    if (hex == null) {
      reject('invalid-hex');
      return;
    }
    const check = resolveBubbleMine(hex, {floor, otherBg: tokens.other.bg, inks});
    if (!check.ok) {
      reject(check.reason);
      return;
    }
    setDraft(hex);
    setError(null);
    setBubble(patchBubbleMine(bubble, hex));
    if (check.adjusted) {
      announce(formatAdjusted(hex, check.bg));
    }
  };

  const selectOtherDefault = () => {
    setError(null);
    setBubble(patchBubbleOther(bubble, null));
  };

  const selectOtherToken = (id: BubbleOtherTokenId) => {
    const hex = otherTokens[id];
    const check = resolveBubbleOther(hex, {floor, inks});
    if (!check.ok) return;
    setError(null);
    setBubble(patchBubbleOther(bubble, hex));
    if (check.adjusted) {
      announce(formatAdjusted(hex, check.bg));
    }
  };

  const selectCorner = (id: BubbleCornerId) => {
    setBubble(patchBubbleCorner(bubble, BUBBLE_CORNER_RADIUS[id]));
  };

  const resetAll = () => {
    setError(null);
    setDraft('');
    setCustomOpen(false);
    setBubble(resetBubbleStyle(bubble));
  };

  const adjustedNotice =
    mineState.kind === 'custom' && mineState.adjusted
      ? formatAdjusted(mineState.hex, tokens.mine.bg)
      : null;
  const notice = error ?? adjustedNotice;
  const standing =
    mineState.kind === 'rejected'
      ? formatMessage('settings.bubble.standingRejected', {
          reason: formatMessage(REJECT_KEY[mineState.reason]),
        })
      : null;

  const otherAdjustedNotice =
    otherState.kind === 'custom' && otherState.adjusted
      ? formatAdjusted(otherState.hex, tokens.other.bg)
      : null;
  const otherStanding =
    otherState.kind === 'rejected'
      ? formatMessage('settings.bubble.otherStandingRejected', {
          reason: formatMessage(REJECT_KEY[otherState.reason]),
        })
      : null;

  const mineLabel = formatMessage('settings.bubble.mineLabel');
  const otherLabel = formatMessage('settings.bubble.otherLabel');
  const cornerLabel = formatMessage('settings.bubble.cornerLabel');
  const followThemeLabel = formatMessage('settings.bubble.followTheme');
  const mineCustomSwatchHex =
    mineCustomSelected && mineHex
      ? mineState.kind === 'custom'
        ? tokens.mine.bg
        : mineHex
      : palette.surfaceMuted;

  return (
    <View style={styles.section} testID="appearance-bubble-section">
      {/* 1. 미리보기 — 실제 대화와 같은 바닥·색·글자색·모서리 */}
      <View style={styles.group}>
        <GroupLabel testID="appearance-bubble-title">
          {formatMessage('settings.bubble.title')}
        </GroupLabel>
        <GroupCard testID="appearance-bubble-preview-group">
          <View
            style={[styles.previewStage, {backgroundColor: floor}]}
            accessibilityLabel={formatMessage('settings.bubble.previewLabel')}
            testID="appearance-bubble-preview">
            <View style={styles.previewRowOther}>
              <View
                style={[
                  styles.previewBubble,
                  {backgroundColor: tokens.other.bg, borderRadius: tokens.radius},
                ]}
                testID="appearance-bubble-preview-other">
                <Sentence style={[styles.previewText, {color: tokens.other.fg}]}>
                  {formatMessage('settings.bubble.previewOther')}
                </Sentence>
              </View>
            </View>
            <View style={styles.previewRowMine}>
              <View
                style={[
                  styles.previewBubble,
                  {backgroundColor: tokens.mine.bg, borderRadius: tokens.radius},
                ]}
                testID="appearance-bubble-preview-mine">
                <Sentence style={[styles.previewText, {color: tokens.mine.fg}]}>
                  {formatMessage('settings.bubble.previewMine')}
                </Sentence>
              </View>
            </View>
          </View>
        </GroupCard>
      </View>

      {/* 2. 내 말풍선: 여섯 칸(테마·에이전트·정상·주의·위험·직접 고른 색) + 도움말 + 「직접 입력」 줄 */}
      <View style={styles.group} testID="appearance-bubble-mine-section">
        <GroupLabel>{mineLabel}</GroupLabel>
        <GroupCard testID="appearance-bubble-mine-card">
          <View style={styles.block} testID="appearance-bubble-mine-block">
            <View
              style={styles.swatches}
              accessibilityRole="radiogroup"
              accessibilityLabel={mineLabel}
              testID="appearance-bubble-mine-group">
              <ColorSwatch
                hex={palette.accent}
                selected={mineHex === undefined}
                accessibilityLabel={formatMessage('settings.bubble.swatchLabel', {
                  group: mineLabel,
                  name: followThemeLabel,
                })}
                onPress={selectMineDefault}
                testID="appearance-bubble-mine-default"
              />
              {BUBBLE_MINE_TOKEN_IDS.map(id => {
                const tokenHex = mineTokens[id];
                const solved = resolveBubbleMine(tokenHex, {
                  floor,
                  otherBg: tokens.other.bg,
                  inks,
                });
                const displayHex = solved.ok ? solved.bg : tokenHex;
                return (
                  <ColorSwatch
                    key={id}
                    hex={displayHex}
                    selected={mineToken === id}
                    disabled={!solved.ok}
                    accessibilityLabel={formatMessage('settings.bubble.swatchLabel', {
                      group: mineLabel,
                      name: formatMessage(MINE_TOKEN_KEY[id]),
                    })}
                    onPress={() => selectMineToken(id)}
                    testID={`appearance-bubble-mine-${id}`}
                  />
                );
              })}
              <ColorSwatch
                hex={mineCustomSwatchHex}
                selected={mineCustomSelected}
                empty={!mineCustomSelected}
                accessibilityLabel={formatMessage('settings.bubble.swatchLabel', {
                  group: mineLabel,
                  name: formatMessage('settings.bubble.mineCustomLabel'),
                })}
                onPress={pressMineCustomSwatch}
                testID="appearance-bubble-mine-custom-swatch"
              />
            </View>
            <Sentence style={styles.hint} testID="appearance-bubble-mine-hint">
              {formatMessage('settings.bubble.mineHint')}
            </Sentence>
            {notice && !customOpen ? (
              <Sentence
                style={[styles.notice, error != null && styles.noticeError]}
                accessibilityLiveRegion="polite"
                testID="appearance-bubble-mine-notice">
                {notice}
              </Sentence>
            ) : null}
            {standing ? (
              <Sentence style={styles.notice} testID="appearance-bubble-mine-state">
                {standing}
              </Sentence>
            ) : null}
          </View>

          <ListRow
            title={formatMessage('settings.bubble.mineCustomRowTitle')}
            detail={mineCustomSelected && mineHex ? mineHex : undefined}
            accessory="expand"
            expanded={customOpen}
            onPress={() => setCustomOpen(open => !open)}
            testID="appearance-bubble-mine-custom-row"
          />

          {customOpen ? (
            <View style={styles.customArea} testID="appearance-bubble-mine-custom">
              <View style={[styles.customRow, stackWide && styles.customRowStacked]}>
                <TextInput
                  value={draft}
                  onChangeText={text => {
                    setDraft(text);
                    setError(null);
                  }}
                  onSubmitEditing={applyCustomMine}
                  placeholder={formatMessage('settings.bubble.hexPlaceholder')}
                  placeholderTextColor={palette.textMuted}
                  keyboardAppearance={keyboardAppearance}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  maxLength={7}
                  returnKeyType="done"
                  accessibilityLabel={formatMessage(
                    mineCustomSelected
                      ? 'settings.bubble.mineCustomInputSelectedLabel'
                      : 'settings.bubble.mineCustomInputLabel',
                  )}
                  style={[
                    styles.input,
                    mineCustomSelected && styles.inputSelected,
                    error != null && styles.inputError,
                  ]}
                  testID="appearance-bubble-mine-input"
                />
                <OutlineButton
                  onCard
                  label={formatMessage('settings.bubble.apply')}
                  onPress={applyCustomMine}
                  testID="appearance-bubble-mine-apply"
                />
              </View>
              {notice ? (
                <Sentence
                  style={[styles.notice, error != null && styles.noticeError]}
                  accessibilityLiveRegion="polite"
                  testID="appearance-bubble-mine-notice">
                  {notice}
                </Sentence>
              ) : null}
            </View>
          ) : null}
        </GroupCard>
      </View>

      {/* 3. 남 말풍선: 옅은 색 다섯(테마·에이전트·정상·주의·강조색) + 도움말 (직접 입력 없음) */}
      <View style={styles.group} testID="appearance-bubble-other-section">
        <GroupLabel>{otherLabel}</GroupLabel>
        <GroupCard testID="appearance-bubble-other-card">
          <View style={styles.block} testID="appearance-bubble-other-block">
            <View
              style={styles.swatches}
              accessibilityRole="radiogroup"
              accessibilityLabel={otherLabel}
              testID="appearance-bubble-other-group">
              <ColorSwatch
                hex={otherBubbleFill(palette)}
                selected={otherHex === undefined}
                accessibilityLabel={formatMessage('settings.bubble.swatchLabel', {
                  group: otherLabel,
                  name: followThemeLabel,
                })}
                onPress={selectOtherDefault}
                testID="appearance-bubble-other-default"
              />
              {BUBBLE_OTHER_TOKEN_IDS.map(id => {
                const tokenHex = otherTokens[id];
                const solved = resolveBubbleOther(tokenHex, {floor, inks});
                const displayHex = solved.ok ? solved.bg : tokenHex;
                return (
                  <ColorSwatch
                    key={id}
                    hex={displayHex}
                    selected={otherToken === id}
                    disabled={!solved.ok}
                    accessibilityLabel={formatMessage('settings.bubble.swatchLabel', {
                      group: otherLabel,
                      name: formatMessage(OTHER_TOKEN_KEY[id]),
                    })}
                    onPress={() => selectOtherToken(id)}
                    testID={`appearance-bubble-other-${id}`}
                  />
                );
              })}
            </View>
            <Sentence style={styles.hint} testID="appearance-bubble-other-hint">
              {formatMessage('settings.bubble.otherHint')}
            </Sentence>
            {otherAdjustedNotice ? (
              <Sentence
                style={styles.notice}
                accessibilityLiveRegion="polite"
                testID="appearance-bubble-other-notice">
                {otherAdjustedNotice}
              </Sentence>
            ) : null}
            {otherStanding ? (
              <Sentence style={styles.notice} testID="appearance-bubble-other-state">
                {otherStanding}
              </Sentence>
            ) : null}
          </View>
        </GroupCard>
      </View>

      {/* 4. 모서리(둥글게 · 보통 · 각지게) + 「처음 값으로」 줄(늘 보임) */}
      <View style={styles.group} testID="appearance-bubble-corner-section">
        <GroupLabel>{cornerLabel}</GroupLabel>
        <GroupCard testID="appearance-bubble-corner-card">
          <View style={styles.block} testID="appearance-bubble-corner-block">
            <View
              style={[styles.cornerRow, stackWide && styles.cornerRowStacked]}
              accessibilityRole="radiogroup"
              accessibilityLabel={cornerLabel}
              testID="appearance-bubble-corner-group">
              {BUBBLE_CORNER_IDS.map(id => {
                const selected = cornerId === id;
                const label = formatMessage(CORNER_KEY[id]);
                return (
                  <Pressable
                    key={id}
                    accessibilityRole="radio"
                    accessibilityState={{selected}}
                    accessibilityLabel={formatMessage('settings.bubble.swatchLabel', {
                      group: cornerLabel,
                      name: label,
                    })}
                    onPress={() => selectCorner(id)}
                    style={[
                      styles.cornerChip,
                      stackWide && styles.cornerChipStacked,
                      selected && styles.cornerChipSelected,
                    ]}
                    testID={`appearance-bubble-corner-${id}`}>
                    <View
                      style={[
                        styles.cornerSample,
                        {
                          backgroundColor: tokens.mine.bg,
                          borderRadius: cornerSampleRadius[id],
                        },
                      ]}
                      accessibilityElementsHidden
                      importantForAccessibility="no"
                    />
                    <Sentence
                      style={[
                        styles.cornerLabel,
                        selected && styles.cornerLabelSelected,
                      ]}>
                      {label}
                    </Sentence>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <ListRow
            title={formatMessage('settings.bubble.reset')}
            disabled={!hasCustom}
            onPress={resetAll}
            testID="appearance-bubble-reset"
          />
        </GroupCard>
      </View>
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    section: {gap: space.lg},
    group: {gap: space.sm},
    previewStage: {
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
      gap: space.sm,
    },
    previewRowOther: {
      alignItems: 'flex-start',
    },
    previewRowMine: {
      alignItems: 'flex-end',
    },
    previewBubble: {
      maxWidth: '85%',
      paddingHorizontal: space.md,
      paddingVertical: space.sm,
    },
    previewText: {
      fontSize: font.body,
    },
    block: {
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
      gap: space.sm,
    },
    swatches: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: space.md,
      paddingVertical: space.xs,
    },
    swatchHit: {
      width: SWATCH_SIZE,
      height: SWATCH_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
    },
    swatchDisabled: {
      opacity: DISABLED_OPACITY,
    },
    swatchRing: {
      position: 'absolute',
      top: -SWATCH_RING_OUTSET,
      left: -SWATCH_RING_OUTSET,
      right: -SWATCH_RING_OUTSET,
      bottom: -SWATCH_RING_OUTSET,
      borderRadius: radius.pill,
      borderWidth: 2,
      borderColor: color.text,
      backgroundColor: color.surface,
    },
    swatchCircle: {
      width: SWATCH_SIZE,
      height: SWATCH_SIZE,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: color.textFaint,
    },
    swatchEmpty: {
      borderStyle: 'dashed',
    },
    hint: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
    customArea: {
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
      gap: space.sm,
    },
    customRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
    },
    customRowStacked: {
      flexDirection: 'column',
      alignItems: 'stretch',
    },
    input: {
      flex: 1,
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.md,
      borderRadius: radius.row,
      borderWidth: 1,
      borderColor: color.textFaint,
      backgroundColor: color.surfaceMuted,
      color: color.text,
      fontSize: font.body,
      fontFamily: 'Menlo',
    },
    inputSelected: {borderColor: color.accent},
    inputError: {borderColor: color.danger},
    notice: {fontSize: font.meta, color: color.textMuted},
    noticeError: {color: color.dangerText, fontWeight: '600'},
    cornerRow: {
      flexDirection: 'row',
      gap: space.sm,
    },
    cornerRowStacked: {
      flexDirection: 'column',
    },
    cornerChip: {
      flex: 1,
      minHeight: TOUCH_TARGET,
      paddingHorizontal: space.xs,
      paddingVertical: space.sm,
      borderRadius: radius.row,
      borderWidth: 2,
      borderColor: 'transparent',
      backgroundColor: color.surfaceMuted,
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.xs,
    },
    cornerChipStacked: {
      flex: 0,
      flexDirection: 'row',
      justifyContent: 'flex-start',
      paddingHorizontal: space.md,
      gap: space.sm,
    },
    cornerChipSelected: {
      borderColor: color.text,
    },
    cornerSample: {
      width: TOUCH_TARGET,
      height: CORNER_SAMPLE_HEIGHT,
    },
    cornerLabel: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    cornerLabelSelected: {
      fontWeight: '600',
    },
  });
