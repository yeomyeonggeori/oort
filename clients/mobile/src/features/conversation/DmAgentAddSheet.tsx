import type {Directory} from '@momo/core/features/workspace/directory';
import {AVATAR_SIZE} from '@momo/core/features/workspace/avatar';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useState} from 'react';
import {StyleSheet} from 'react-native';
import {Sentence} from '../../design/atoms';
import {PageSheet, usePageSheetAction} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {Avatar} from './Avatar';

/** DM 정보의 「에이전트 추가」가 여는 고르는 시트(#8126). 고르면 시트가 내려가고 입력창에 @이름이 들어가 있다 — 까닭은 `dmAgentAdd.ts`. */
export interface DmAgentAdd {
  candidates: readonly RosterMember[];
  /** 입력창에 @이름을 넣는다. 쓰던 글이 있어 넣지 못했으면 거짓이다. */
  onPick: (agent: RosterMember) => boolean;
  /** 넣었고 시트도 내려갔다 — 대화로 돌아가 입력창에 초점을 준다. */
  onPicked: () => void;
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
  const [blocked, setBlocked] = useState(false);
  return (
    <SheetScroll testID="dm-agent-add-scroll" scrollToTopWhen={blocked}>
      {blocked ? (
        <Sentence accessibilityRole="alert" style={styles.blocked} testID="dm-agent-add-blocked">
          {formatMessage('mobile.profile.addAgentBlocked')}
        </Sentence>
      ) : (
        <Sentence style={styles.lead} testID="dm-agent-add-lead">
          {formatMessage('mobile.profile.addAgentLead')}
        </Sentence>
      )}
      <GroupCard inset={AVATAR_SIZE} testID="dm-agent-add-list">
        {add.candidates.map(agent => (
          <ListRow
            key={agent.id}
            title={agent.displayName}
            detail={`@${agent.handle}`}
            leading={<Avatar directory={directory} memberId={agent.id} />}
            leadingWidth={AVATAR_SIZE}
            onPress={() => {
              if (add.onPick(agent)) afterClose(add.onPicked);
              else setBlocked(true);
            }}
            testID={`dm-agent-add-${agent.id}`}
          />
        ))}
      </GroupCard>
    </SheetScroll>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    lead: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    blocked: {fontSize: font.label, lineHeight: line.label, color: color.dangerText},
  });
