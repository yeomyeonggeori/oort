import React from 'react';
import {StyleSheet, View} from 'react-native';

import {QuietButton} from '../../design/atoms';
import {HOME_ICONS} from '../../design/icons';
import {PageSheet, usePageSheetClose} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCard, RowIcon, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {space} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {filterActive, NO_FILTER, type WorkItemFilter} from './model';

// =============================================================================
// 거르기 시트(#7268, 시안 W4의 폰 몫 · ADR-0222 증보 H9): 하는 쪽(사람 · 에이전트 — 종류만, 특정 사람을 고르지 않는다) ·
// 채널 · 점(진행 중 · 승인 요청) 셋으로 시작한다. 값 이름은 서버 거르기(#7266)와 같다(person · agent, working · approval). 담당 · 기한은 다음 칸이다. 묶음마다 하나를 고르고, 고른 줄을 다시
// 누르면 풀린다. 고르면 바로 목록에 걸린다(확정 단추가 없다).
// =============================================================================

export function WorkItemFilterSheet({
  filter,
  channels,
  onChange,
  onClose,
}: {
  filter: WorkItemFilter;
  /** 받은 업무의 집 채널 가운데 이름을 아는 것. */
  channels: readonly {id: string; name: string}[];
  onChange: (next: WorkItemFilter) => void;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <PageSheet
      height="medium"
      onClose={onClose}
      accessibilityLabel={formatMessage('workItems.icon.filter')}
      scrimLabel={formatMessage('workItems.icon.close')}
      testID="work-item-filter-sheet">
      <Body filter={filter} channels={channels} onChange={onChange} onClose={onClose} />
    </PageSheet>
  );
}

function Body({
  filter,
  channels,
  onChange,
  onClose,
}: {
  filter: WorkItemFilter;
  channels: readonly {id: string; name: string}[];
  onChange: (next: WorkItemFilter) => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const slideClose = usePageSheetClose() ?? onClose;
  const pick = <K extends keyof WorkItemFilter>(key: K, value: WorkItemFilter[K]) =>
    onChange({...filter, [key]: filter[key] === value ? null : value});
  const doers = [
    {value: 'person' as const, key: 'workItems.filter.doerPerson' as const},
    {value: 'agent' as const, key: 'workItems.filter.doerAgent' as const},
  ];
  const dots = [
    {value: 'working' as const, key: 'workItems.dot.inProgress' as const},
    {value: 'approval' as const, key: 'workItems.dot.approvalRequested' as const},
  ];
  return (
    <>
      <SheetHeader
        title={formatMessage('workItems.icon.filter')}
        closeLabel={formatMessage('workItems.icon.close')}
        onClose={slideClose}
        closeTestID="work-item-filter-close"
      />
      <SheetScroll testID="work-item-filter-body">
        <GroupCard label={formatMessage('workItems.filter.doer')}>
          {doers.map(d => (
            <ChoiceRow
              key={d.value}
              title={formatMessage(d.key)}
              selected={filter.doer === d.value}
              onPress={() => pick('doer', d.value)}
              testID={`work-item-filter-doer-${d.value}`}
            />
          ))}
        </GroupCard>
        {channels.length > 0 ? (
          <GroupCard label={formatMessage('workItems.filter.channel')}>
            {channels.map(channel => (
              <ChoiceRow
                key={channel.id}
                leading={<RowIcon source={HOME_ICONS.hash} />}
                title={channel.name}
                selected={filter.channelId === channel.id}
                onPress={() => pick('channelId', channel.id)}
                testID={`work-item-filter-channel-${channel.id}`}
              />
            ))}
          </GroupCard>
        ) : null}
        <GroupCard label={formatMessage('workItems.filter.dot')}>
          {dots.map(d => (
            <ChoiceRow
              key={d.value}
              title={formatMessage(d.key)}
              selected={filter.dot === d.value}
              onPress={() => pick('dot', d.value)}
              testID={`work-item-filter-dot-${d.value}`}
            />
          ))}
        </GroupCard>
        {filterActive(filter) ? (
          <View style={styles.clear}>
            <QuietButton
              label={formatMessage('workItems.filter.clearAll')}
              onPress={() => onChange(NO_FILTER)}
              testID="work-item-filter-clear"
            />
          </View>
        ) : null}
      </SheetScroll>
    </>
  );
}

const buildStyles = () => StyleSheet.create({clear: {alignItems: 'flex-start', paddingTop: space.xs}});
