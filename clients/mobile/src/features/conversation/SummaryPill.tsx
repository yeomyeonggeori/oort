import type {MemoryEvidenceLink} from '@momo/core/features/memory/model';
import type {Directory} from '@momo/core/features/workspace/directory';
import type {Message} from '@momo/core/lib/api';
import React, {useEffect, useMemo} from 'react';
import {StyleSheet, View} from 'react-native';
import {Sentence} from '../../design/atoms';
import {GrowingPill, GrowingPillRow} from '../../design/GrowingPill';
import {CONV_ICONS} from '../../design/icons';
import {TapAway} from '../../design/TapAway';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useKeyboardShown} from '../../lib/useKeyboardShown';
import {digestLines, evidenceOf} from '../memory/model';
import type {MissedDigest} from '../memory/useMissedDigest';
import {Avatar} from './Avatar';
import {jumpUnreadAccessibilityLabel} from './jumpPills';

// =============================================================================
// 새 글 알약에 함께 선 요약 (#8097, owner 확정 2026-12-27 A). 「새 메시지 N개」는 구분선으로 가고 「요약」은 알약을 카드로 키운다.
//
// 근거는 줄이 아니라 요약 하나에 달려 온다(서버의 `mem_evidence`). 그래서 누르는 줄 하나가 요약 하나다: 그 글을 모두 담고, 누르면 안 읽은
// 글 가운데 가장 앞선 근거로 간다(일간 요약과 스레드의 원글은 이미 읽은 글도 근거로 든다). 줄마다 근거를 짝지으면 지어낸 연결이 된다.
// =============================================================================

export interface TimelineSummary extends MissedDigest {
  onOpenEvidence: (link: MemoryEvidenceLink) => void;
}

const FACE = 22;
const MAX_FACES = 3;

export function SummaryPill({count, summary, open, messages, directory, onJump, onOpen, onFold, onLeave}: {
  /** 구분선에 적힌 바로 그 수. */
  count: number;
  summary: TimelineSummary;
  open: boolean;
  /** 근거를 쓴 사람의 얼굴을 찾는다. 들고 있지 않은 글의 얼굴은 서지 않는다. */
  messages: readonly Message[];
  directory: Directory;
  onJump: () => void;
  onOpen: () => void;
  onFold: () => void;
  /** 근거로 떠난다. 구분선이 보여도 알약이 남아 나머지 줄을 다시 볼 수 있다. */
  onLeave: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {digests, partial, sinceSeq, dismiss, onOpenEvidence} = summary;
  const rows = useMemo(() => {
    const authors = new Map(messages.map(message => [message.id.toLowerCase(), message.authorMemberId]));
    return digests.map(digest => {
      const every = evidenceOf([digest]);
      const unread = every.filter(link => link.seq > sinceSeq);
      const evidence = unread.length > 0 ? unread : every;
      const faces = new Set(evidence.flatMap(link => authors.get(link.messageId.toLowerCase()) ?? []));
      return {id: digest.id, lines: digestLines(digest), to: evidence.at(0), faces: [...faces].slice(0, MAX_FACES)};
    });
  }, [digests, messages, sinceSeq]);
  return (
    <GrowingPill
      open={open}
      icon={CONV_ICONS.up}
      label={formatMessage('chat.jump.newCount', {count})}
      spoken={jumpUnreadAccessibilityLabel(count, formatMessage)}
      more={formatMessage('memory.missed.summary')}
      closeLabel={formatMessage('memory.missed.dismiss')}
      onPress={onJump}
      onMore={onOpen}
      onFold={onFold}
      onClose={dismiss}
      testID="summary-pill">
      {rows.map(({id, lines, to, faces}, index) => (
        <GrowingPillRow
          key={id}
          hint={formatMessage('memory.missed.open')}
          onPress={to === undefined ? undefined : () => {
            onLeave();
            onOpenEvidence(to);
          }}
          trailing={faces.length === 0 ? null : (
            <View style={styles.faces}>
              {faces.map((memberId, at) => (
                <View key={memberId} style={at > 0 && styles.over}>
                  <Avatar directory={directory} memberId={memberId} size={FACE} ground="muted" />
                </View>
              ))}
            </View>
          )}
          testID={`summary-pill-row-${index + 1}`}>
          {lines.map((text, at) => <Sentence key={at} style={styles.text}>{text}</Sentence>)}
        </GrowingPillRow>
      ))}
      {partial ? <Sentence style={styles.partial} testID="summary-pill-partial">{formatMessage('memory.missed.behind')}</Sentence> : null}
    </GrowingPill>
  );
}

/** 펴진 카드의 바깥. 누르면 접히고, 자판이 올라와 알약이 물러날 때도 접는다 — 보이지 않는 막이 글 위에 남지 않게. */
export function SummaryAway({onFold}: {onFold: () => void}): React.JSX.Element | null {
  const keyboard = useKeyboardShown(true);
  useEffect(() => {
    if (keyboard) onFold();
  }, [keyboard, onFold]);
  return keyboard ? null : <TapAway onPress={onFold} testID="summary-pill-away" />;
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    text: {fontSize: font.body, lineHeight: line.body, color: color.text},
    partial: {paddingHorizontal: space.md, paddingBottom: space.md, paddingTop: space.xs, fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    faces: {flexDirection: 'row'},
    over: {marginLeft: -space.sm},
  });
