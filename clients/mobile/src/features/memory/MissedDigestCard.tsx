import {
  memoryIsOff,
  type MemoryDigest,
  type MemoryEvidenceLink,
} from '@momo/core/features/memory/model';
import React, {useState} from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';
import {BAR_CONTROL_MAX_SCALE, Sentence} from '../../design/atoms';
import {SHEET_ICON_SIZE, SHEET_ICONS} from '../../design/icons';
import {
  font,
  line,
  PRESSED_OPACITY,
  radius,
  SAFE_GUTTER,
  slopTo,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {MISSED_DISMISS_A11Y, MISSED_MORE, MISSED_PARTIAL, MISSED_TITLE} from './copy';
import {EvidencePills, PILL_HEIGHT} from './EvidencePills';
import {MemoryDigestSheet} from './MemoryDigestSheet';
import {
  evidenceOf,
  MISSED_MAX_EVIDENCE,
  MISSED_MIN_UNREAD,
  missedCard,
  summaryLines,
} from './model';
import {useMemorySettings, useMissedDigests} from './queries';

// =============================================================================
// 놓친 대화 요약 카드 (plan.md §5 V1 / ADR-0196 D12) — 채널·스레드 위, 목록 밖.
//
// 안 읽은 대화로 돌아왔고(`MISSED_MIN_UNREAD`) **보여 줄 요약이 있을 때만** 서고(`missedCard`,
// ADR-0196 증보 2026-12-26), 닫을 수 있다. 읽는 중 · 실패 · 꺼짐 · 요약 전에는 아무것도 그리지 않는다.
// 근거를 누르면 부른 쪽이 그 메시지로 데려가고(채널의 점프 기계), 여기서는 길을 만들지
// 않는다.
// =============================================================================

export function MissedDigestCardView({
  digests,
  partial,
  onDismiss,
  onMore,
  onOpenEvidence,
  compact = false,
}: {
  digests: readonly MemoryDigest[];
  /** 가장 최근 대화는 아직 요약되지 않았다. */
  partial: boolean;
  onDismiss: () => void;
  onMore?: () => void;
  onOpenEvidence?: (link: MemoryEvidenceLink) => void;
  /** 한 줄 띠(#5436): 머리 밑에 떠서 서는 자리용. 전문·근거는 「더 보기」 시트가 든다. 스레드 패널의 카드는 그대로(`false`). */
  compact?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const lines = summaryLines(digests);
  const evidence = evidenceOf(digests);
  // 한 줄 띠의 글자는 다른 막대처럼 상한까지만 커진다. 상한이 없으면 가장 큰 글자에서 ✕ 가 화면 밖으로 밀려 띠를 닫을 수 없다. 전문은 「더 보기」 시트가 제 크기로 든다.
  const title = (
    <Text accessibilityRole="header" maxFontSizeMultiplier={compact ? BAR_CONTROL_MAX_SCALE : undefined} style={styles.title}>
      {MISSED_TITLE}
    </Text>
  );
  const more = onMore === undefined ? null : (
    <Pressable
      accessibilityRole="button"
      // 보이는 높이는 알약(`PILL_HEIGHT` 28)이지만 눌림은 44 다 — 위아래만 넓히므로 오른쪽 ✕ 의 눌림 상자(`dismiss`, 44×44)와 가로로 겹치지 않는다(재검수 H2).
      hitSlop={{top: slopTo(PILL_HEIGHT), bottom: slopTo(PILL_HEIGHT)}}
      onPress={onMore}
      style={({pressed}) => [styles.more, pressed && styles.pressed]}
      testID="missed-digest-more">
      <Text maxFontSizeMultiplier={compact ? BAR_CONTROL_MAX_SCALE : undefined} style={styles.action}>{MISSED_MORE}</Text>
    </Pressable>
  );
  const dismiss = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={MISSED_DISMISS_A11Y}
      onPress={onDismiss}
      style={({pressed}) => [styles.dismiss, pressed && styles.pressed]}
      testID="missed-digest-dismiss">
      {/* 글자 「닫기」가 아니라 시트·페이지와 같은 X 글리프다(#4458). 카드이므로 원은 없다. */}
      <Image source={SHEET_ICONS.close} style={styles.dismissGlyph} />
    </Pressable>
  );
  if (compact) {
    // 한 줄 띠 (#5436): 「안 읽은 동안」 · 요약 한 줄(말줄임) · 더 보기 · ✕. 요약이 길어도 한 줄(`TOUCH_TARGET`)이라 밑의 글을 가리는 양이 가장 작다.
    // 요약 전문·근거 알약은 이미 있는 「더 보기」 시트(`MemoryDigestSheet`)로 간다.
    return (
      <View style={[styles.card, styles.cardCompact]} testID="missed-digest-card">
        <View style={styles.head}>
          {title}
          <Sentence
            ellipsizeMode="tail"
            maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            numberOfLines={1}
            style={[styles.muted, styles.compactText]}
            testID="missed-digest-ready">
            {lines.shown[0]}
          </Sentence>
          {more}
          {dismiss}
        </View>
      </View>
    );
  }
  return (
    <View style={styles.card} testID="missed-digest-card">
      <View style={styles.head}>
        {title}
        {dismiss}
      </View>
      <View style={styles.stack} testID="missed-digest-ready">
        {lines.shown.map((row, index) => (
          <Sentence key={index} style={styles.body}>
            {row}
          </Sentence>
        ))}
        {partial ? (
          <Sentence style={styles.muted} testID="missed-digest-partial">
            {MISSED_PARTIAL}
          </Sentence>
        ) : null}
        <View style={styles.foot}>
          <View style={styles.footPills}>
            <EvidencePills
              links={evidence}
              max={MISSED_MAX_EVIDENCE}
              onOpen={onOpenEvidence}
              testID="missed-digest-evidence"
            />
          </View>
          {lines.hidden > 0 || digests.length > 1 || evidence.length > MISSED_MAX_EVIDENCE ? more : null}
        </View>
      </View>
    </View>
  );
}

/**
 * 화면이 붙이는 카드. 방문이 얼린 경계(`sinceSeq`)를 받아 요약과 설정을 읽는다.
 *
 * 닫기는 「이 방문·이 경계」에 걸린다: 같은 방을 다시 열어 경계가 움직이면 새 카드다.
 */
export function MissedDigestCard({
  workspaceId,
  channelId,
  threadRootId = null,
  sinceSeq,
  unreadCount,
  headSeq,
  eligible = true,
  onOpenEvidence,
  compact = false,
}: {
  workspaceId: string;
  channelId: string;
  threadRootId?: string | null;
  sinceSeq: number;
  unreadCount: number;
  headSeq: number;
  eligible?: boolean;
  onOpenEvidence?: (link: MemoryEvidenceLink) => void;
  /** 한 줄 띠로 그린다(#5436) — 대화 화면의 머리 밑. */
  compact?: boolean;
}): React.JSX.Element | null {
  const visitId = `${channelId}:${threadRootId ?? '-'}:${sinceSeq}`;
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  // 문턱 밑에서는 요청도 보내지 않는다(카드가 없으니 답을 쓸 곳이 없다).
  const wanted =
    eligible && unreadCount >= MISSED_MIN_UNREAD && dismissedId !== visitId;
  const settings = useMemorySettings(workspaceId, wanted);
  const digests = useMissedDigests({
    workspaceId,
    channelId,
    threadRootId,
    sinceSeq,
    headSeq,
    // 설정이 답한 뒤에 묻는다: 꺼진 방에는 요청을 보내지 않는다. 설정을 못 읽었으면 그대로 묻는다.
    enabled:
      wanted &&
      !settings.isPending &&
      (settings.data === undefined || !memoryIsOff(settings.data, channelId)),
  });
  const card = wanted
    ? missedCard({
        channelId,
        unreadCount,
        eligible,
        headSeq,
        settingsPending: settings.isPending,
        settings: settings.data,
        page: digests.data,
      })
    : null;
  if (card === null) return null;
  return (
    <>
      <MissedDigestCardView
        digests={card.digests}
        partial={card.partial}
        onDismiss={() => setDismissedId(visitId)}
        onMore={() => setSheetOpen(true)}
        onOpenEvidence={onOpenEvidence}
        compact={compact}
      />
      {sheetOpen ? (
        <MemoryDigestSheet
          title={MISSED_TITLE}
          digests={card.digests}
          withheld={null}
          listShorter={false}
          onClose={() => setSheetOpen(false)}
          onOpenEvidence={link => {
            setSheetOpen(false);
            onOpenEvidence?.(link);
          }}
          testID="missed-digest-sheet"
        />
      ) : null}
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {
      marginHorizontal: SAFE_GUTTER,
      marginVertical: space.sm,
      paddingHorizontal: space.md,
      paddingBottom: space.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: color.border,
      backgroundColor: color.surface,
    },
    // 한 줄 띠(#5436): 안쪽 줄은 카드의 `head`(가로·가운데·최소 `TOUCH_TARGET`)를 그대로 쓰고, 아래 여백만 뺀다.
    cardCompact: {paddingBottom: 0},
    compactText: {flex: 1, flexShrink: 1, marginHorizontal: space.sm},
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: TOUCH_TARGET,
    },
    title: {fontSize: font.label, color: color.text, fontWeight: '700'},
    dismiss: {
      minHeight: TOUCH_TARGET,
      minWidth: TOUCH_TARGET,
      alignItems: 'flex-end',
      justifyContent: 'center',
    },
    pressed: {opacity: PRESSED_OPACITY},
    dismissGlyph: {
      width: SHEET_ICON_SIZE.close,
      height: SHEET_ICON_SIZE.close,
      tintColor: color.icon,
    },
    action: {fontSize: font.label, color: color.accentText, fontWeight: '600'},
    stack: {gap: space.xs},
    body: {fontSize: font.label, lineHeight: line.label, color: color.text},
    muted: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    more: {minHeight: PILL_HEIGHT, justifyContent: 'center'},
    foot: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: space.sm,
      paddingTop: space.sm,
    },
    footPills: {flex: 1},
  });
