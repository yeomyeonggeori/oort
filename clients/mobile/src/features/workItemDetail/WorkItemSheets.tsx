import type {WorkItem} from '@momo/core/features/workItems/model';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useRef} from 'react';
import {StyleSheet} from 'react-native';

import {Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCard, ListRow, SheetScroll} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useOnline} from '../inbox/useOnline';
import {
  assigneeCandidates,
  isCurrentAssignee,
  STATUS_CHOICES,
  statusChoiceEnabled,
  statusChoiceKey,
  type StatusChoice,
} from './detailModel';
import {useWorkItemChange, type WorkItemChange} from './useWorkItemDetail';

// =============================================================================
// 폰 업무 상세의 바꾸기 시트(#7267, 시안 W15 「상태 바꾸기」 · W10 담당). 아래에서 올라오는 공용 시트(`PageSheet`)다.
//
// 상태: 예정 · 진행 중 · 완료 + 「취소하기」. 계약이 있는 쓰기는 닫기(완료 · 취소) 하나라 예정 ↔ 진행 중 줄은 잠겨 있다(H10 하위 상태
// 칸이 서면 연다). 완료 · 취소를 누가 할 수 있는지 한 줄로 알린다(F1.1 · R61) — 판정은 서버가 하고, 거절되면 실패 줄이 선다.
// 담당: 집 채널의 활성 사람만(게스트 · 에이전트 없음). 연결이 없으면 바꾸지 않는다.
// =============================================================================

function useApply(item: WorkItem, onClose: () => void) {
  const {workspaceId} = useSession();
  const change = useWorkItemChange(workspaceId, item.number);
  const online = useOnline();
  // 같은 틱의 두 번째 누름을 거르는 동기 문 — `isPending`은 다음 렌더에야 바뀐다(#7268이 잡은 두 번 POST).
  const inFlight = useRef(false);
  const apply = (next: WorkItemChange) => {
    if (!online || inFlight.current) return;
    inFlight.current = true;
    change.mutate(next, {
      onSuccess: onClose,
      onSettled: () => {
        inFlight.current = false;
      },
    });
  };
  return {apply, busy: change.isPending, failed: change.isError, online};
}

export function WorkItemStatusSheet({item, onClose}: {item: WorkItem; onClose: () => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {apply, busy, failed, online} = useApply(item, onClose);
  const current: StatusChoice = item.status === 'cancelled' ? 'done' : item.status;
  const title = formatMessage('workItems.status.change');
  return (
    <PageSheet height="fit" onClose={onClose} accessibilityLabel={title} testID="work-item-status-sheet">
      <SheetHeader title={title} closeLabel={formatMessage('workItems.icon.close')} onClose={onClose} />
      <SheetScroll>
        <GroupCard>
          {STATUS_CHOICES.map(choice => (
            <ChoiceRow
              key={choice}
              title={formatMessage(statusChoiceKey(choice))}
              selected={choice === current}
              disabled={!statusChoiceEnabled(choice) || busy || !online}
              onPress={() => apply({kind: 'close', state: 'done'})}
              testID={`work-item-status-${choice}`}
            />
          ))}
        </GroupCard>
        <GroupCard>
          <ListRow
            title={formatMessage('workItems.status.cancel')}
            tone="danger"
            disabled={busy || !online}
            onPress={() => apply({kind: 'close', state: 'cancelled'})}
            testID="work-item-status-cancel"
          />
        </GroupCard>
        <Sentence style={styles.note} testID="work-item-status-rule">
          {formatMessage('workItems.status.closeRule')}
        </Sentence>
        {failed ? (
          <Sentence style={styles.failure} testID="work-item-change-failed">
            {formatMessage('workItems.detail.saveFailed')}
          </Sentence>
        ) : null}
      </SheetScroll>
    </PageSheet>
  );
}

export function WorkItemAssigneeSheet({
  item,
  roster,
  channelName,
  onClose,
}: {
  item: WorkItem;
  roster: readonly RosterMember[];
  channelName: string;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {apply, busy, failed, online} = useApply(item, onClose);
  const people = assigneeCandidates(roster, item.homeChannelId);
  const title = formatMessage('workItems.field.assignee');
  return (
    <PageSheet onClose={onClose} accessibilityLabel={title} testID="work-item-assignee-sheet">
      <SheetHeader title={title} closeLabel={formatMessage('workItems.icon.close')} onClose={onClose} />
      <SheetScroll>
        {people.length === 0 ? (
          <Sentence style={styles.note} testID="work-item-assignee-empty">
            {formatMessage('workItems.field.participantsNone')}
          </Sentence>
        ) : (
          <GroupCard label={formatMessage('workItems.picker.channelPeople', {channel: channelName})}>
            {people.map(person => (
              <ChoiceRow
                key={person.id}
                title={person.displayName}
                selected={isCurrentAssignee(item, person.id)}
                disabled={busy || !online}
                onPress={() => {
                  if (isCurrentAssignee(item, person.id)) return onClose();
                  apply({kind: 'assignee', memberId: person.id});
                }}
                testID={`work-item-assignee-${person.id}`}
              />
            ))}
          </GroupCard>
        )}
        {failed ? (
          <Sentence style={styles.failure} testID="work-item-change-failed">
            {formatMessage('workItems.detail.saveFailed')}
          </Sentence>
        ) : null}
      </SheetScroll>
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    note: {fontSize: font.label, color: color.textMuted, marginTop: space.md},
    failure: {fontSize: font.label, color: color.danger, marginTop: space.sm},
  });
