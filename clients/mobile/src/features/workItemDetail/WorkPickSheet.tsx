import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {matchesPickerQuery} from '@momo/core/lib/pickerSearch';
import React, {useState} from 'react';
import {StyleSheet, View} from 'react-native';

import {ErrorState, LoadingState, Sentence} from '../../design/atoms';
import {CONV_ICONS} from '../../design/icons';
import {PageSheet, usePageSheetClose} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCard, InputPill, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';

// 업무의 값 하나를 고르는 시트 (#8202). 누르면 바로 보낸다. 저장 단추는 없다. 하나를 고르는 시트는 서버가 받은 뒤 내려가고, 여럿을 고르는 시트는
// 떠 있는 채 줄마다 바뀐다. 고를 수 없는 줄은 까닭을 말하고, 거절되면 이 시트가 말한다.

export interface PickItem {
  id: string;
  label: string;
  lead?: React.ReactNode;
  /** 고를 수 없는 까닭. */
  locked?: string;
  /** 이름 아래 한 줄. */
  note?: string;
  selected: boolean;
}

interface PickProps {
  title: string;
  items: readonly PickItem[];
  /** 여럿을 고른다. 줄이 많을 수 있어 찾기가 함께 선다. */
  multiple?: boolean;
  /** 앞 표지의 폭. 표지가 있는 시트만 준다. */
  leadWidth?: number;
  reading?: boolean;
  /** 줄을 읽지 못했을 때 다시 읽기. */
  onRetry?: () => void;
  busy: boolean;
  offline: boolean;
  failure: PlainMessageKey | null;
  onPick: (id: string) => Promise<boolean>;
}

export function WorkPickSheet({onClose, testID, ...rest}: PickProps & {onClose: () => void; testID: string}): React.JSX.Element {
  return (
    <PageSheet height={rest.multiple || rest.items.length > 8 ? 'large' : 'fit'} onClose={onClose} accessibilityLabel={rest.title} testID={testID}>
      <PickBody {...rest} onClose={onClose} testID={testID} />
    </PageSheet>
  );
}

function PickBody({title, items, multiple = false, leadWidth, reading = false, onRetry, busy, offline, failure, onPick, onClose, testID}: PickProps & {onClose: () => void; testID: string}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const close = usePageSheetClose() ?? onClose;
  const [query, setQuery] = useState('');
  const shown = multiple ? items.filter(item => matchesPickerQuery(query, item.label)) : items;
  const failed = offline ? 'workItems.offline.writeBlocked' : failure;
  const pick = async (item: PickItem) => {
    if (!multiple && item.selected) return close();
    if ((await onPick(item.id)) && !multiple) close();
  };
  return (
    <>
      <SheetHeader title={title} closeLabel={formatMessage('workItems.icon.close')} onClose={onClose} />
      <SheetScroll>
        {failed === null ? null : <Sentence style={styles.failed} testID={`${testID}-failure`}>{formatMessage(failed)}</Sentence>}
        {multiple && items.length > 0 ? (
          <InputPill
            icon={CONV_ICONS.search}
            accessibilityLabel={formatMessage('workItems.icon.search')}
            placeholder={formatMessage('workItems.icon.search')}
            value={query}
            onChangeText={setQuery}
            testID={`${testID}-search`}
          />
        ) : null}
        {shown.length > 0 ? (
          <GroupCard inset={leadWidth}>
            {shown.map(item => (
              <ChoiceRow
                key={item.id}
                title={item.label}
                detail={item.locked ?? item.note}
                accessibilityLabel={[item.label, item.locked ?? item.note].filter(Boolean).join(', ')}
                many={multiple}
                selected={item.selected}
                leading={leadWidth === undefined ? undefined : item.lead ?? <View />}
                leadingWidth={leadWidth}
                leadingAlign={leadWidth === undefined ? undefined : 'center'}
                disabled={busy || offline || item.locked !== undefined}
                onPress={() => void pick(item)}
                testID={`${testID}-${item.id}`}
              />
            ))}
          </GroupCard>
        ) : reading ? (
          <LoadingState label={formatMessage('common.state.loading')} testID={`${testID}-loading`} />
        ) : onRetry ? (
          <ErrorState headline={formatMessage('workItems.error.load')} retryLabel={formatMessage('workItems.error.retry')} onRetry={onRetry} testID={`${testID}-error`} />
        ) : (
          <Sentence style={styles.empty} testID={`${testID}-empty`}>{formatMessage('workItems.project.noMatch')}</Sentence>
        )}
      </SheetScroll>
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    failed: {fontSize: font.label, lineHeight: line.label, color: color.danger},
    empty: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
  });
