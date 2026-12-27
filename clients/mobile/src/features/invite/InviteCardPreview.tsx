import type {InviteCardPreview as Card} from '@momo/core/features/settings/inviteCard';
import React from 'react';
import {Image, StyleSheet, View} from 'react-native';

import {Sentence} from '../../design/atoms';
import {font, INVITE_PANE, lightPalette, line, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';

/** 서버가 카드에 거는 그림 그대로(웹 `public/cards` 의 사본, 시험이 바이트로 견준다). */
const PICTURES = {
  ko: require('./cards/card-ko.jpg'),
  en: require('./cards/card-en.jpg'),
  any: require('./cards/card.jpg'),
} as const;

/**
 * 링크를 받은 사람의 메신저가 그릴 카드(ADR-0243 D13). 내 이름 · 날짜 · 사람 수가 나가는 것을 보내기 전에 안다. 메신저의 카드라서 이 앱이
 * 어두워도 밝다.
 */
export function InviteCardPreview({card, host}: {card: Card; host: string}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <View
      accessible
      accessibilityHint={formatMessage('settings.invite.previewLabel')}
      style={paper.card}
      testID="invite-card-preview">
      <Image source={PICTURES[card.picture]} style={paper.picture} testID="invite-card-picture" />
      <View style={paper.words}>
        <Sentence style={paper.title}>{card.title}</Sentence>
        <Sentence style={paper.detail}>{card.description}</Sentence>
        <Sentence style={paper.detail}>{host}</Sentence>
      </View>
    </View>
  );
}

const buildPaper = (color: Palette) =>
  StyleSheet.create({
    card: {
      width: INVITE_PANE.paper,
      borderRadius: radius.card,
      overflow: 'hidden',
      backgroundColor: color.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: color.border,
    },
    // 서버의 그림은 1200 × 630 이다.
    picture: {width: '100%', height: undefined, aspectRatio: 1200 / 630},
    words: {paddingHorizontal: space.lg, paddingVertical: space.md},
    title: {fontSize: font.body, lineHeight: line.body, fontWeight: '600', color: color.text},
    detail: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
  });
const paper = buildPaper(lightPalette);
