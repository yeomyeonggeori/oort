import {
  huddleRecordLiveFacts,
  type HuddleRecord,
} from '@momo/core/features/huddles/huddleModel';
import type {Directory} from '@momo/core/features/workspace/directory';
import {memberFor} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';
import {HEAD_MAX_SCALE} from '../../design/atoms';
import {HuddleCapsule} from '../../design/huddleParts';
import {usePalette, useStyles} from '../../design/theme';
import {SAFE_GUTTER, ds2Radius, font, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useNow} from '../../lib/useNow';
import {Avatar} from '../conversation/Avatar';
import {endedLineRef, formatElapsed} from './callModel';
import {useOptionalHuddleCall} from './huddleCallSession';
import {HUDDLE_ICONS} from './huddleIcons';
import {useChannelHuddle} from './useChannelHuddle';

// =============================================================================
// 대화 안 허들 기록 글 (#2768, 시안 19 U2 「폰 대화 안 카드」 · U8-5 가득 참).
//
// 서버가 허들마다 채널에 남기는 `type: system` 글 하나(D-H5)를 웹과 같은 글 · 같은 순서로 그린다. 통화 중에는 **카드**(얼굴 ≤3 · 「박도윤 님이
// 허들을 시작했어요」 · 「12:34 · 3명 참가 중」 · 「참가」), 끝나면 **같은 글이 한 줄**(「허들 · 32분」 · 「참가자 4」)로 접힌다. 모르는 종류 ·
// 더 높은 판은 코어 `huddleRecordOf`가 `null`이라 이 부품까지 오지 않고 기존 줄로 그려진다.
//
// 「참가」는 허들이 실제로 서 있고(투영이 같은 허들을 말함) 이 앱 판이 통화에 연결할 수 있을 때만 선다 — 런타임이 없는 판 · 이미 이 통화에
// 들어와 있을 때 · 서버가 이미 끝났다고 말할 때는 단추가 없다. 15명이 찼으면 단추 자리에 「가득 찼어요」(잠금)가 선다.
// =============================================================================

const FACES_SHOWN = 3;
const FACE = 28;

export function HuddleRecordRow({
  record,
  channelId,
  directory,
}: {
  record: HuddleRecord;
  channelId: string;
  directory: Directory;
}): React.JSX.Element {
  return record.state === 'ended' ? (
    <EndedLine record={record} />
  ) : (
    <LiveCard record={record} channelId={channelId} directory={directory} />
  );
}

function EndedLine({record}: {record: HuddleRecord}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const ref = endedLineRef(record);
  const line = formatMessage(ref.key, ref.values as never);
  const people = formatMessage('mobile.huddleRecord.endedParticipants', {count: record.participantCount});
  return (
    <View accessible accessibilityLabel={`${line}, ${people}`} style={styles.endedRow} testID="huddle-record-ended">
      <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.endedText}>
        {line} · {people}
      </Text>
    </View>
  );
}

function LiveCard({
  record,
  channelId,
  directory,
}: {
  record: HuddleRecord;
  channelId: string;
  directory: Directory;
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
  const here = huddle?.call !== null && huddle?.call !== undefined && uuidEq(huddle.call.channelId, channelId) && huddle.call.phase !== 'lost';
  const canJoin = huddle !== null && huddle.available && active !== null && !here && !full;
  const elapsed = formatElapsed(record.startedAtMs, now);
  const meta =
    count === null
      ? elapsed
      : full
        ? formatMessage('mobile.huddleRecord.fullMeta', {elapsed, count})
        : formatMessage('mobile.huddleRecord.liveMeta', {elapsed, count});
  const title = starter
    ? formatMessage('mobile.huddleRecord.liveTitle', {name: starter})
    : formatMessage('huddleSurface.record.startedUnknown');
  const faceIds = (active === null ? record.participantIds : active.participants.map(p => p.memberId)).slice(0, FACES_SHOWN);
  const joinLabel = formatMessage('mobile.huddleRecord.join');
  return (
    <View
      accessible={!canJoin}
      accessibilityLabel={`${title}. ${meta}`}
      style={styles.card}
      testID="huddle-record-live">
      <View style={styles.faces} importantForAccessibility="no">
        {faceIds.map((id, index) => (
          <View key={id} style={[styles.face, index > 0 && styles.faceOverlap]}>
            <Avatar directory={directory} memberId={id} size={FACE} ground="muted" />
          </View>
        ))}
        {faceIds.length === 0 ? (
          <Image source={HUDDLE_ICONS.headphones18} style={[styles.glyph, {tintColor: palette.ok}]} />
        ) : null}
      </View>
      <View style={styles.text}>
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={2} style={styles.title}>
          {title}
        </Text>
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} numberOfLines={2} style={styles.meta}>
          {meta}
        </Text>
      </View>
      {canJoin ? (
        <HuddleCapsule
          label={joinLabel}
          tone="ok"
          onPress={() => void huddle.startOrJoin(channelId, active)}
          testID="huddle-record-join"
        />
      ) : full && !here ? (
        <Text maxFontSizeMultiplier={HEAD_MAX_SCALE} style={styles.full} testID="huddle-record-full">
          {formatMessage('mobile.huddleRecord.full')}
        </Text>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    endedRow: {alignItems: 'center', paddingHorizontal: SAFE_GUTTER, paddingVertical: space.sm},
    endedText: {fontSize: font.label, lineHeight: 18, color: color.textMuted, textAlign: 'center'},
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.md,
      marginHorizontal: SAFE_GUTTER,
      marginVertical: space.sm,
      padding: space.md,
      borderRadius: radius.card,
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
    },
    faces: {flexDirection: 'row', alignItems: 'center'},
    face: {borderRadius: ds2Radius.pill, borderWidth: space.xs / 2, borderColor: color.surface},
    faceOverlap: {marginLeft: -space.sm},
    glyph: {width: FACE / 2, height: FACE / 2},
    text: {flex: 1, minWidth: 0, gap: space.xs},
    title: {fontSize: font.label, lineHeight: 18, fontWeight: '600', color: color.text},
    meta: {fontSize: font.meta, lineHeight: 16, color: color.textMuted, fontVariant: ['tabular-nums']},
    full: {fontSize: font.meta, fontWeight: '600', color: color.textMuted},
  });
