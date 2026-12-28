import type {Directory} from '@momo/core/features/workspace/directory';
import React from 'react';
import {StyleSheet, View} from 'react-native';
import {Sentence} from '../../design/atoms';
import {PageSheet, usePageSheetAction} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {GroupCard, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {DM_AGENTS, font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {AgentPickList} from '../agents/AgentPickList';
import type {DmAgentCalls} from './useDmAgents';

/** 대화 정보의 「에이전트 추가」가 여는 고르는 시트(#8126). 줄은 머리의 판과 같은 목록이고 고르면 끝이다. */
export interface DmAgentAdd {
  calls: DmAgentCalls;
  /** 글 없이 부르는 길이 없는 서버라 입력창에 @이름을 넣었고 시트도 내려갔다 — 대화로 돌아가 입력창에 초점을 준다. */
  onWritten: () => void;
}

export function DmAgentAddSheet({
  add,
  directory,
  onClose,
}: {
  add: DmAgentAdd;
  directory: Directory;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={formatMessage('hostedAgents.quickAdd.mentionAddRow')}
      scrimLabel={formatMessage('mobile.profile.addAgentClose')}
      scrimTestID="dm-agent-add-backdrop"
      testID="dm-agent-add-sheet">
      <SheetHeader
        title={formatMessage('hostedAgents.quickAdd.mentionAddRow')}
        closeLabel={formatMessage('mobile.profile.addAgentClose')}
        closeTestID="dm-agent-add-close"
      />
      <Candidates add={add} directory={directory} />
    </PageSheet>
  );
}

function Candidates({add, directory}: {add: DmAgentAdd; directory: Directory}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const afterClose = usePageSheetAction();
  const {calls} = add;
  return (
    <SheetScroll testID="dm-agent-add-scroll" scrollToTopWhen={calls.error !== null}>
      {calls.error === null ? null : (
        <Sentence accessibilityRole="alert" style={styles.error} testID="dm-agent-add-error">
          {calls.error}
        </Sentence>
      )}
      <GroupCard testID="dm-agent-add-list">
        <View style={styles.list}>
          <AgentPickList
            picks={calls.picks}
            directory={directory}
            actionLabel={formatMessage('chat.dmAgents.call')}
            actionSpoken={name => formatMessage('chat.dmAgents.callAria', {name})}
            pendingId={calls.pendingId}
            onPick={agent => {
              void calls.call(agent).then(outcome => {
                if (outcome === 'written') afterClose(add.onWritten);
              });
            }}
          />
        </View>
      </GroupCard>
    </SheetScroll>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 목록의 줄은 판 안에 서게 그려졌다. 카드에서도 같은 안쪽을 준다.
    list: {padding: DM_AGENTS.panelPad},
    error: {fontSize: font.label, lineHeight: line.label, color: color.dangerText},
  });
