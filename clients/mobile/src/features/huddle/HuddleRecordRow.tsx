import {
  huddleRecordLiveFacts,
  type HuddleRecord,
} from '@momo/core/features/huddles/huddleModel';
import type {Directory} from '@momo/core/features/workspace/directory';
import {memberFor} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {HEAD_MAX_SCALE, Sentence} from '../../design/atoms';
import {HuddleCapsule} from '../../design/huddleParts';
import {usePalette, useStyles} from '../../design/theme';
import {SAFE_GUTTER, ds2Radius, font, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useNow} from '../../lib/useNow';
import {Avatar} from '../conversation/Avatar';
import {useRoomDoor} from '../conversation/roomDoor';
import {endedLineRef, formatElapsed} from './callModel';
import {useOptionalHuddleCall} from './huddleCallSession';
import {HUDDLE_ICONS, huddleIconSize} from './huddleIcons';
import {alertConfirmSwitch, confirmAndStartOrJoin, type ConfirmSwitch} from './huddleSwitch';
import {useChannelHuddle} from './useChannelHuddle';

// =============================================================================
// 대화 안 허들 기록 글 (#2768, 시안 19 U2 「폰 대화 안 카드」 · U8-5 가득 참).
//
// 서버가 허들마다 채널에 남기는 `type: system` 글 하나(D-H5)를 웹과 같은 구조 · 같은 정보로 그린다:
//   · 통화 중 — 세로로 쌓는 카드: 윗줄(초록 헤드폰 + 「박도윤 님이 허들을 시작했어요」 · 「12:34 · 3명 참가 중」) /
//     아랫줄(얼굴 ≤3 · +N + 오른쪽 끝 「참가」 · 잠긴 「가득 찼어요」 · 「참가 중」).
//   · 끝남    — 같은 글이 한 줄: 헤드폰 + 「허들 · 32분 · 참가자 4」 + 얼굴 ≤3 · +N.
// 모르는 종류 · 더 높은 판은 코어 `huddleRecordOf`가 `null`이라 이 부품까지 오지 않고 기존 줄로 그려진다.
//
// 「참가」는 허들이 실제로 서 있고 이 앱 판이 통화에 연결할 수 있을 때만 서며, 다른 채널에서 통화 중이면 머리 훅과 같은
// `confirmAndStartOrJoin`(「옮길까요?」)을 거친다. 15명이 차면 웹과 같이 작은 글은 인원 수만 말하고 단추 자리에 잠긴 「가득 찼어요」
// 한 번만 둔다(런타임 없는 판에서는 단추 없이 작은 글에만 한 번 말한다).
// =============================================================================

const FACES_SHOWN = 3;
const FACE = 24;
const LEAD_BADGE = 32;

export function HuddleRecordRow({
  record,
  channelId,
  directory,
  confirmSwitch = alertConfirmSwitch,
}: {
  record: HuddleRecord;
  channelId: string;
  directory: Directory;
  confirmSwitch?: ConfirmSwitch;
}): React.JSX.Element {
  return record.state === 'ended' ? (
    <EndedLine record={record} directory={directory} />
  ) : (
    <LiveCard
      record={record}
      channelId={channelId}
      directory={directory}
      confirmSwitch={confirmSwitch}
    />
  );
}

function Faces({
  ids,
  total,
  directory,
  ringOn,
  testID,
}: {
  ids: readonly string[];
  total: number;
  directory: Directory;
  ringOn: 'surface' | 'bg';
  testID: string;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const shown = ids.slice(0, FACES_SHOWN);
  const more = Math.max(0, total - shown.length);
  if (shown.length === 0) return null;
  return (
    <View style={styles.faces} importantForAccessibility="no" testID={testID}>
      {shown.map((id, index) => (
        <View
          key={`${id}-${index}`}
          style={[
            styles.face,
            ringOn === 'surface' ? styles.faceOnSurface : styles.faceOnBg,
            index > 0 && styles.faceOverlap,
          ]}>
          <Avatar directory={directory} memberId={id} size={FACE} ground="muted" />
        </View>
      ))}
      {more > 0 ? (
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.moreFaces}>
          {formatMessage('huddleSurface.record.moreFaces', {count: more})}
        </Text>
      ) : null}
    </View>
  );
}

function EndedLine({
  record,
  directory,
}: {
  record: HuddleRecord;
  directory: Directory;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const ref = endedLineRef(record);
  const lineText = formatMessage(ref.key, ref.values as never);
  const people = formatMessage('mobile.huddleRecord.endedParticipants', {
    count: record.participantCount,
  });
  return (
    <View
      accessible
      accessibilityLabel={`${lineText}, ${people}`}
      style={styles.endedRow}
      testID="huddle-record-ended">
      <Image
        source={HUDDLE_ICONS.headphones18}
        style={[styles.endedIcon, {tintColor: palette.textMuted}]}
        importantForAccessibility="no"
        testID="huddle-record-ended-icon"
      />
      <Sentence maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.endedText}>
        {lineText} · {people}
      </Sentence>
      <Faces
        ids={record.participantIds}
        total={record.participantCount}
        directory={directory}
        ringOn="bg"
        testID="huddle-record-ended-faces"
      />
    </View>
  );
}

function LiveCard({
  record,
  channelId,
  directory,
  confirmSwitch,
}: {
  record: HuddleRecord;
  channelId: string;
  directory: Directory;
  confirmSwitch: ConfirmSwitch;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const formatMessage = useFormatMessage();
  const huddle = useOptionalHuddleCall();
  const projection = useChannelHuddle(channelId);
  const now = useNow(1_000);
  const starter =
    record.startedBy !== null ? memberFor(directory, record.startedBy)?.displayName : undefined;
  // 목록(투영)이 아는 사람 수가 기록 글의 수보다 새롭다 — 기록 글은 시작할 때 쓴 뒤 끝날 때만 고친다(D-H5).
  // 투영을 못 읽은 동안에는 오래된 「시작할 때 값」으로 떨어지지 않고 인원 수를 말하지 않는다.
  const facts = huddleRecordLiveFacts(record, projection);
  const active = facts?.huddle ?? null;
  const count = facts?.count ?? null;
  const full = facts?.full ?? false;
  const here =
    huddle?.call !== null &&
    huddle?.call !== undefined &&
    uuidEq(huddle.call.channelId, channelId) &&
    huddle.call.phase !== 'lost';
  const available = huddle !== null && huddle.available;
  const {locked} = useRoomDoor();
  const canJoin = available && active !== null && !here && !full && !locked;
  const showFullLock = available && active !== null && !here && full;
  const elapsed = formatElapsed(record.startedAtMs, now);
  const meta =
    count === null
      ? elapsed
      : full && !showFullLock
        ? formatMessage('mobile.huddleRecord.fullMeta', {elapsed, count})
        : formatMessage('mobile.huddleRecord.liveMeta', {elapsed, count});
  const title = starter
    ? formatMessage('mobile.huddleRecord.liveTitle', {name: starter})
    : formatMessage('huddleSurface.record.startedUnknown');
  const faceIds = active === null ? record.participantIds : active.participants.map(p => p.memberId);
  const joinLabel = formatMessage('mobile.huddleRecord.join');
  const hasFooter = faceIds.length > 0 || here || canJoin || showFullLock;

  return (
    <View
      accessible={!canJoin}
      accessibilityLabel={`${title}. ${meta}`}
      style={styles.card}
      testID="huddle-record-live">
      <View style={styles.cardTop}>
        <View style={styles.leadBadge} importantForAccessibility="no">
          <Image
            source={HUDDLE_ICONS.headphones18}
            style={[styles.leadGlyph, {tintColor: palette.ok}]}
          />
        </View>
        <View style={styles.text}>
          <Sentence maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.title}>
            {title}
          </Sentence>
          <Sentence maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.meta}>
            {meta}
          </Sentence>
        </View>
      </View>
      {hasFooter ? (
        <View style={styles.cardFooter} testID="huddle-record-footer">
          <Faces
            ids={faceIds}
            total={count ?? faceIds.length}
            directory={directory}
            ringOn="surface"
            testID="huddle-record-faces"
          />
          <View style={styles.footerEnd}>
            {here ? (
              <Text
                maxFontSizeMultiplier={HEAD_MAX_SCALE}
                style={styles.joined}
                testID="huddle-record-joined">
                {formatMessage('huddleSurface.record.joined')}
              </Text>
            ) : canJoin && huddle !== null ? (
              <HuddleCapsule
                label={joinLabel}
                tone="ok"
                onPress={() =>
                  void confirmAndStartOrJoin({
                    huddle,
                    channelId,
                    active,
                    formatMessage,
                    confirmSwitch,
                  })
                }
                testID="huddle-record-join"
              />
            ) : showFullLock ? (
              <HuddleCapsule
                label={formatMessage('mobile.huddleRecord.full')}
                tone="muted"
                disabled
                testID="huddle-record-full"
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    endedRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.sm,
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.sm,
    },
    endedIcon: {
      width: huddleIconSize('headphones18'),
      height: huddleIconSize('headphones18'),
    },
    endedText: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
    },
    card: {
      flexDirection: 'column',
      gap: space.sm,
      marginHorizontal: SAFE_GUTTER,
      marginVertical: space.sm,
      padding: space.md,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
    },
    cardTop: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    leadBadge: {
      width: LEAD_BADGE,
      height: LEAD_BADGE,
      borderRadius: radius.badge,
      backgroundColor: color.okSurface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    leadGlyph: {
      width: huddleIconSize('headphones18'),
      height: huddleIconSize('headphones18'),
    },
    text: {flex: 1, minWidth: 0, gap: space.xs},
    title: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.text},
    meta: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    cardFooter: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    footerEnd: {marginLeft: 'auto', flexShrink: 0},
    faces: {flexDirection: 'row', alignItems: 'center'},
    face: {borderRadius: ds2Radius.pill, borderWidth: 2},
    faceOnSurface: {borderColor: color.surface},
    faceOnBg: {borderColor: color.bg},
    faceOverlap: {marginLeft: -space.xs},
    moreFaces: {
      marginLeft: space.xs,
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
      fontVariant: ['tabular-nums'],
    },
    joined: {
      fontSize: font.meta,
      lineHeight: line.meta,
      fontWeight: '600',
      color: color.ok,
    },
  });
