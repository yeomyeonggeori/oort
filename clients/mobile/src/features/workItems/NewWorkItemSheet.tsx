import {createWorkItem, workItemQueryKeys} from '@momo/core/features/workItems/api';
import {useQueryClient} from '@tanstack/react-query';
import React, {useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {FailureBanner, PrimaryButton} from '../../design/atoms';
import {HOME_ICONS} from '../../design/icons';
import {PageSheet, usePageSheetClose, usePageSheetGone} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCard, GroupLabel, InputPill, RowIcon, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useOnline} from '../inbox/useOnline';
import {useChannels} from '../workspace/queries';
import {canCreateWorkItem} from './model';

// =============================================================================
// 새 업무 시트(#7268, 시안 W15): 제목 · 채널 · 상태(예정, 고정) · 「만들기」 한 단추. 아래에서 올라오는 중간 시트다.
//
// 서버의 만들기 본문은 제목 · 집 채널 둘로 닫혀 있다(모르는 칸은 400, 코어 `createWorkItem`). 그래서 기한 칸과 요청 키는
// 서버 칸(W9-A1 · A4)이 서기 전까지 보내지 않고 그리지도 않는다 — 저장되지 않는 칸을 세우지 않는다. 두 번 누름은 가는 중
// (`pending`)이 막는다. 만든 업무는 예정으로 선다(H5).
// =============================================================================

export function NewWorkItemSheet({onClose}: {onClose: () => void}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <PageSheet
      height="medium"
      onClose={onClose}
      accessibilityLabel={formatMessage('workItems.create.title')}
      scrimLabel={formatMessage('workItems.create.cancel')}
      testID="new-work-item-sheet">
      <SheetBody onClose={onClose} />
    </PageSheet>
  );
}

function SheetBody({onClose}: {onClose: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const online = useOnline();
  const client = useQueryClient();
  const slideClose = usePageSheetClose() ?? onClose;
  const sheetGone = usePageSheetGone();
  const channels = useChannels(workspaceId).groups.channels;
  const [title, setTitle] = useState('');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // 같은 틱의 두 번째 누름은 `pending` 상태가 아직 안 바뀐 그림을 본다 — 가는 중은 ref 로도 막는다.
  const inFlight = useRef(false);
  const ready = canCreateWorkItem({title, channelId, online, pending});

  const submit = async () => {
    if (!ready || channelId === null || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setFailed(false);
    try {
      await createWorkItem(workspaceId, {title: title.trim(), homeChannelId: channelId});
      void client.invalidateQueries({queryKey: workItemQueryKeys.lists(workspaceId)});
      if (!sheetGone()) slideClose();
    } catch {
      inFlight.current = false;
      setFailed(true);
      setPending(false);
    }
  };

  return (
    <>
      <SheetHeader
        title={formatMessage('workItems.create.title')}
        closeLabel={formatMessage('workItems.create.cancel')}
        onClose={slideClose}
        closeTestID="new-work-item-close"
      />
      <SheetScroll keyboardDismissMode="on-drag" testID="new-work-item-body">
        <InputPill
          value={title}
          onChangeText={setTitle}
          placeholder={formatMessage('workItems.create.titleField')}
          accessibilityLabel={formatMessage('workItems.create.titleField')}
          autoFocus
          returnKeyType="done"
          editable={!pending}
          testID="new-work-item-title"
        />
        <GroupCard label={formatMessage('workItems.field.channel')} testID="new-work-item-channels">
          {channels.map(channel => (
            <ChoiceRow
              key={channel.id}
              leading={<RowIcon source={HOME_ICONS.hash} />}
              title={channel.name ?? ''}
              selected={channelId === channel.id}
              disabled={pending}
              onPress={() => setChannelId(channel.id)}
              testID={`new-work-item-channel-${channel.id}`}
            />
          ))}
        </GroupCard>
        <View style={styles.status} testID="new-work-item-status">
          <GroupLabel>{formatMessage('workItems.field.status')}</GroupLabel>
          <Text style={styles.statusValue}>{formatMessage('workItems.group.planned')}</Text>
        </View>
        {!online ? <Text style={styles.offline}>{formatMessage('workItems.offline.writeBlocked')}</Text> : null}
        {failed ? (
          <FailureBanner
            message={formatMessage('workItems.create.failed')}
            retryLabel={formatMessage('workItems.error.retry')}
            onRetry={() => void submit()}
            testID="new-work-item-error"
          />
        ) : null}
        <PrimaryButton
          label={formatMessage('workItems.create.submit')}
          onPress={() => void submit()}
          disabled={!ready}
          busy={pending}
          testID="new-work-item-submit"
        />
      </SheetScroll>
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    status: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm},
    statusValue: {fontSize: font.label, lineHeight: line.label, color: color.text, fontWeight: '600'},
    offline: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  });
