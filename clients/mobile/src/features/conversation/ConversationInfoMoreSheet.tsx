import type {ChannelActionItem, ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {channelActionClusterTitleKey} from '@momo/core/features/channels/actionModel';
import type {Channel} from '@momo/core/lib/api';
import React from 'react';
import {StyleSheet} from 'react-native';
import {Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {conversationMenuTitle} from './conversationMenu';

/**
 * 대화 · 채널 정보의 「더 보기」 (#8126) — 자주 쓰지 않는 것들: 이름 · 링크 · ID 복사, 목록에서 숨기기 · 채널 나가기, 대화 나가기.
 *
 * 항목은 정보 페이지와 같은 코어 표의 답이고 여기는 그리기만 한다. 복사는 시트가 남아 「복사됨」을 그 줄에서 말하고, 떠나는 행동은 시트가 **먼저
 * 내려간 뒤** 부른다(`closesSheet`) — 확인 단계와 실패 문장은 정보 페이지가 이미 갖고 있어 두 벌을 두지 않는다.
 */
export function ConversationInfoMoreSheet({
  title,
  kind,
  items,
  isPending,
  error,
  onRun,
  onClose,
}: {
  title: string;
  kind: Channel['kind'];
  items: readonly ChannelActionItem[];
  isPending: (key: ChannelActionKey) => boolean;
  error: string | null;
  onRun: (key: ChannelActionKey) => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const copyTitleKey = channelActionClusterTitleKey('copy');
  const copies = items.filter(item => item.key.startsWith('copy-'));
  const leaving = items.filter(item => item.key === 'close-dm' || item.key === 'leave');
  // 되돌릴 수 없는 「대화 나가기」는 숨기기와 카드를 나눠 맨 아래에 선다(ADR-0177 증보 D21).
  const leavingDm = items.filter(item => item.key === 'leave-dm');

  const row = (item: ChannelActionItem, copy: boolean) => {
    const busy = isPending(item.key);
    return (
      <ListRow
        key={item.key}
        title={busy && item.busyLabel ? item.busyLabel : item.label}
        tone={item.tone === 'danger' ? 'danger' : 'default'}
        accessory={copy ? 'copy' : 'none'}
        busy={busy}
        closesSheet={!copy}
        onPress={() => onRun(item.key)}
        testID={`conversation-info-${item.testKey}`}
      />
    );
  };

  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={formatMessage('mobile.profile.more')}
      scrimLabel={formatMessage('mobile.profile.moreClose')}
      scrimTestID="conversation-info-more-backdrop"
      testID="conversation-info-more-sheet">
      <SheetHeader
        title={conversationMenuTitle(title, kind)}
        closeLabel={formatMessage('mobile.profile.moreClose')}
        closeTestID="conversation-info-more-close"
      />
      <SheetScroll testID="conversation-info-more-scroll">
        {error !== null ? (
          <Sentence accessibilityRole="alert" style={styles.error} testID="conversation-info-more-error">
            {error}
          </Sentence>
        ) : null}
        {copies.length > 0 ? (
          <GroupCard
            label={copyTitleKey === undefined ? undefined : formatMessage(copyTitleKey)}
            testID="conversation-info-copy">
            {copies.map(item => row(item, true))}
          </GroupCard>
        ) : null}
        {leaving.length > 0 ? <GroupCard>{leaving.map(item => row(item, false))}</GroupCard> : null}
        {leavingDm.length > 0 ? <GroupCard>{leavingDm.map(item => row(item, false))}</GroupCard> : null}
      </SheetScroll>
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    error: {fontSize: font.label, lineHeight: line.label, color: color.danger},
  });
