import type {MemoryDigest, MemoryEvidenceLink} from '@momo/core/features/memory/model';
import React, {useState} from 'react';
import {Image, Pressable, StyleSheet, Text, View} from 'react-native';
import {Sentence} from '../../design/atoms';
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
import {evidenceOf, MISSED_MAX_EVIDENCE, summaryLines} from './model';
import {useMissedDigest} from './useMissedDigest';

// =============================================================================
// 놓친 대화 요약 카드 (plan.md §5 V1 / ADR-0196 D12) — 스레드 위, 목록 밖. 대화에서는 새 글 알약이 요약을 함께 든다(`SummaryPill`, #8097).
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
}: {
  digests: readonly MemoryDigest[];
  /** 가장 최근 대화는 아직 요약되지 않았다. */
  partial: boolean;
  onDismiss: () => void;
  onMore?: () => void;
  onOpenEvidence?: (link: MemoryEvidenceLink) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const lines = summaryLines(digests);
  const evidence = evidenceOf(digests);
  const title = (
    <Text accessibilityRole="header" style={styles.title}>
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
      <Text style={styles.action}>{MISSED_MORE}</Text>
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

/** 화면이 붙이는 카드. 규칙은 `useMissedDigest` 가 진다. */
export function MissedDigestCard({
  workspaceId,
  channelId,
  threadRootId = null,
  sinceSeq,
  unreadCount,
  headSeq,
  eligible,
  onOpenEvidence,
}: {
  workspaceId: string;
  channelId: string;
  threadRootId?: string | null;
  sinceSeq: number;
  unreadCount: number;
  headSeq: number;
  eligible?: boolean;
  onOpenEvidence?: (link: MemoryEvidenceLink) => void;
}): React.JSX.Element | null {
  const [sheetOpen, setSheetOpen] = useState(false);
  const card = useMissedDigest({workspaceId, channelId, threadRootId, sinceSeq, unreadCount, headSeq, eligible});
  if (card === null) return null;
  return (
    <>
      <MissedDigestCardView
        digests={card.digests}
        partial={card.partial}
        onDismiss={card.dismiss}
        onMore={() => setSheetOpen(true)}
        onOpenEvidence={onOpenEvidence}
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
