import {AGENTS_START_STAGES, type ProjectDetail, type StageHandler} from '@momo/core/features/projects/model';
import {chooseStageHandler, holderNow, moveToStage, setWorkNeed, type WorkSteps} from '@momo/core/features/projects/steps';
import {isPersonStage, mayAssign, moveLock, stageOf} from '@momo/core/features/projects/words';
import {priorityOf, reachOfMove, splitProposals} from '@momo/core/features/projects/work';
import {setWorkItemAssignee, updateWorkItem} from '@momo/core/features/workItems/api';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {WORK_PRIORITIES, WORK_PRIORITY_KEY, WORK_STATE_KEY, type WorkPriority} from '@momo/core/features/workItems/workState';
import {idKey, memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import React, {useState} from 'react';
import {Image, StyleSheet} from 'react-native';

import {Sentence} from '../../design/atoms';
import {HOME_ICONS} from '../../design/icons';
import {GroupCard, ListRow} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useLocaleService} from '../../i18n/useLocaleService';
import {useSession} from '../../session/useSession';
import {Avatar} from '../conversation/Avatar';
import {dateFilterToEpochMs} from '../conversation/conversationSearchModel';
import type {WorkWords} from '../workItems/useWorkWords';
import type {WorkMoveKind, WorkMoves} from './useWorkMoves';
import {useProjectWork} from './useWorkItemDetail';
import {calendarDayOf, WorkDateSheet} from './WorkDateSheet';
import {WorkPickSheet, type PickItem} from './WorkPickSheet';

// =============================================================================
// 업무의 값 (#8202, 확정 시안 B). 줄을 누르면 고르는 시트가 뜬다. 누가 무엇을 바꿀 수 있는지는 웹의 판과 같다(코어 `mayAssign` · `moveLock` ·
// `reachOfMove`): 바꿀 수 없는 줄은 자물쇠이고, 까닭은 낭독 이름에 든다. 판정의 정본은 서버다.
// =============================================================================

/** 옆 줄의 셰브론과 무게가 맞는 크기. */
const LOCK = 18;
const DAY = {month: 'short', day: 'numeric'} as const;
const FACE = 32;
const END = 'end';
const BY_FLOW = 'flow';
const ANY = 'any';
const NONE = 'none';

type Field = 'assignee' | 'agent' | 'reviewer' | 'stage' | 'priority' | 'milestone' | 'date' | 'needs';

interface Property {
  field: Field;
  label: string;
  /** 비면 「고르기」이고, 바꿀 수 없으면 「비어 있음」이다. */
  value: string | undefined;
  locked?: string;
}

export function WorkProperties({item, detail, steps, moves, words, directory}: {
  item: WorkItem;
  detail: ProjectDetail;
  steps: WorkSteps | undefined;
  moves: WorkMoves;
  words: WorkWords;
  directory: Directory;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {formatDate} = useLocaleService();
  const {workspaceId, member} = useSession();
  const [open, setOpen] = useState<Field | null>(null);
  const me = member.id;
  const {project, stages, milestones} = detail;
  const lead = project.myRole === 'lead';
  const closed = project.archived ? formatMessage('workItems.project.archivedNow')
    : item.status === 'done' ? formatMessage(WORK_STATE_KEY.done)
      : item.status === 'cancelled' ? formatMessage('workItems.state.cancelled') : undefined;
  const leadOnly = formatMessage('workItems.project.leadOnly');

  const assignee = item.assigneeMemberId;
  const at = stages.findIndex(stage => uuidEq(stage.id, item.flow?.stageId ?? ''));
  const stage = stageOf(detail, item.flow?.stageId);
  const running = stage !== undefined && item.status !== 'done' && item.status !== 'cancelled';
  // 지금이 에이전트의 단계면 그 단계의 에이전트와, 다음에 확인할 사람이 함께 선다.
  const agentStage = running && !isPersonStage(stage) ? stage : undefined;
  const personStage = !running ? undefined : isPersonStage(stage) ? stage : stages.slice(at + 1).find(isPersonStage);
  const choiceOf = (stageId: string) => steps?.choices.get(idKey(stageId));
  const agentHandler = agentStage && (choiceOf(agentStage.id) ?? agentStage.handler);
  const holder = holderNow({...item, doerMemberId: null}, steps) ?? (agentHandler?.kind === 'agent' ? agentHandler.memberId : null);
  // 맡을 쪽이 누군가의 도구면, 쥔 때와 같은 말이다(「○○ 님의 도구」).
  const agent = holder ?? (agentHandler?.kind === 'connection' ? agentHandler.ownerMemberId : null);
  const reviewHandler = personStage && (choiceOf(personStage.id) ?? personStage.handler);
  const reviewer = (personStage === stage ? item.flow?.reviewerMemberId : null) ?? (reviewHandler?.kind === 'person' ? reviewHandler.memberId ?? assignee : null);

  const moving = moveLock(item, me, lead);
  const priority = priorityOf(item);
  const milestone = milestones.find(one => item.milestoneId && uuidEq(one.id, item.milestoneId));
  const due = calendarDayOf(item.dueDate);
  const needs = steps?.needs ?? [];

  const rows: Property[] = [
    {
      field: 'assignee',
      label: formatMessage('workItems.field.assignee'),
      value: assignee === null ? undefined : words.nameOf(assignee),
      // 담당이 확인할 차례면, 담당을 바꾸는 것은 확인할 사람을 바꾸는 일이라 이끄는 사람만 한다.
      locked: closed ?? (mayAssign(item, me, lead) ? undefined : item.flow?.reviewerMemberId && assignee !== null && uuidEq(assignee, me) ? leadOnly : formatMessage('workItems.flow.steersOnly')),
    },
    ...(agentStage && agentHandler ? [{
      field: 'agent' as const,
      label: formatMessage('workItems.property.agent'),
      value: agent ? words.holderName(agent) : words.handlerName(agentHandler),
      locked: closed,
    }] : []),
    ...(personStage && reviewHandler ? [{
      field: 'reviewer' as const,
      label: formatMessage('workItems.flow.reviewer'),
      value: reviewer ? words.nameOf(reviewer) : words.handlerName(reviewHandler),
      locked: closed ?? (lead ? undefined : leadOnly),
    }] : []),
    {
      field: 'stage',
      label: formatMessage('workItems.property.stage'),
      value: item.status === 'done' ? formatMessage(WORK_STATE_KEY.done) : stage?.name,
      // 끝난 업무도 앞 단계로 옮겨 다시 연다.
      locked: project.archived || item.status === 'cancelled' ? closed : moving === null ? undefined : formatMessage(moving),
    },
    {field: 'priority', label: formatMessage('workItems.property.priority'), value: priority === 'none' ? undefined : formatMessage(WORK_PRIORITY_KEY[priority]), locked: closed},
    {field: 'milestone', label: formatMessage('workItems.property.milestone'), value: milestone?.name, locked: closed},
    {field: 'date', label: formatMessage('workItems.property.date'), value: due === null ? undefined : formatDate(dateFilterToEpochMs(due), DAY), locked: closed},
    ...(steps === undefined ? [] : [{
      field: 'needs' as const,
      label: formatMessage('workItems.property.predecessors'),
      value: needs.length === 0 ? undefined : needs.map(need => need.title).join(', '),
      locked: closed,
    }]),
  ];
  const editing = rows.find(row => row.field === open && row.locked === undefined);

  const run = (kind: WorkMoveKind, call: () => Promise<WorkItem | null>) => moves.run(kind, call).then(result => result !== false);
  const edit = (change: Parameters<typeof updateWorkItem>[2]) => run('edit', () => updateWorkItem(workspaceId, item.number, change));
  const face = (memberId: string) => <Avatar directory={directory} memberId={memberId} size={FACE} ground="muted" />;
  const seats = (kind: 'human' | 'agent', selected: string | null): PickItem[] =>
    detail.members.flatMap(seat => {
      const name = seat.kind === kind ? memberFor(directory, seat.memberId)?.displayName : undefined;
      return name === undefined ? [] : [{
        id: seat.memberId,
        label: uuidEq(seat.memberId, me) ? formatMessage('workItems.person.me', {name}) : name,
        lead: face(seat.memberId),
        locked: kind === 'agent' && !AGENTS_START_STAGES ? formatMessage('workItems.project.agentCannotStart')
          : seat.available ? undefined : formatMessage(kind === 'agent' ? 'workItems.project.agentUnavailable' : 'workItems.project.personUnavailable'),
        selected: selected !== null && uuidEq(seat.memberId, selected),
      }];
    });
  const handlerPick = (stageId: string, kind: 'human' | 'agent', items: PickItem[]) => ({
    items: [
      ...(choiceOf(stageId) ? [{id: BY_FLOW, label: formatMessage('workItems.flow.byFlow'), selected: false}] : []),
      ...(kind === 'agent' ? [{id: ANY, label: formatMessage('workItems.project.anySide'), selected: !items.some(one => one.selected)}] : []),
      ...items,
    ],
    leadWidth: FACE,
    onPick: (id: string) => {
      const next: StageHandler | null = id === BY_FLOW ? null : id === ANY ? {kind: 'any'} : kind === 'human' ? {kind: 'person', memberId: id} : {kind: 'agent', memberId: id};
      return run('handler', () => chooseStageHandler(workspaceId, item.number, stageId, next));
    },
  });
  const pickFor = (field: Exclude<Field, 'date' | 'needs'>): {items: PickItem[]; leadWidth?: number; onPick: (id: string) => Promise<boolean>} => {
    switch (field) {
      case 'assignee':
        return {items: seats('human', assignee), leadWidth: FACE, onPick: id => run('edit', () => setWorkItemAssignee(workspaceId, item.number, id))};
      case 'agent':
        return handlerPick(agentStage?.id ?? '', 'agent', seats('agent', holder));
      case 'reviewer':
        return handlerPick(personStage?.id ?? '', 'human', seats('human', reviewer));
      case 'stage': {
        const reach = reachOfMove(item, stages.map(one => ({id: one.id, person: isPersonStage(one)})));
        const first = formatMessage('workItems.flow.confirmFirst');
        // 멈춘 업무는 같은 단계를 다시 골라 이어 간다. 그래서 고른 줄로 세우지 않는다.
        const here = item.flow?.halt == null && item.status !== 'done';
        return {
          items: [
            ...stages.map((one, i) => ({id: one.id, label: one.name, locked: i >= reach.stages ? first : undefined, selected: here && i === at})),
            ...(item.status === 'done' ? [] : [{id: END, label: formatMessage(WORK_STATE_KEY.done), locked: reach.end ? undefined : first, selected: false}]),
          ],
          onPick: id => run('move', () => moveToStage(workspaceId, item.number, id === END ? null : id)),
        };
      }
      case 'priority':
        return {
          items: WORK_PRIORITIES.map(one => ({id: one, label: formatMessage(WORK_PRIORITY_KEY[one]), selected: one === priority})),
          onPick: id => edit({priority: id as WorkPriority}),
        };
      case 'milestone':
        return {
          items: [
            {id: NONE, label: formatMessage('workItems.flow.noMilestone'), selected: milestone === undefined},
            ...milestones.map(one => ({id: one.id, label: one.name, selected: one === milestone})),
          ],
          onPick: id => edit({milestoneId: id === NONE ? null : id}),
        };
    }
  };
  const sheet = {
    title: editing?.label ?? '',
    busy: moves.busy !== null,
    offline: moves.offline,
    failure: moves.failure?.key ?? null,
    onClose: () => {
      setOpen(null);
      moves.dismiss();
    },
  };
  return (
    <>
      <GroupCard testID="work-properties">
        {rows.map(({field, label, value, locked}) => {
          const fixed = locked !== undefined;
          const shown = value ?? formatMessage(fixed ? 'workItems.property.empty' : 'workItems.property.choose');
          return (
            <ListRow
              key={field}
              title={label}
              value={shown}
              accessory={fixed ? 'none' : 'chevron'}
              trailing={fixed ? <Image source={HOME_ICONS.lock} style={styles.lock} accessibilityElementsHidden testID={`work-property-${field}-lock`} /> : undefined}
              onPress={fixed ? undefined : () => {
                moves.dismiss();
                setOpen(field);
              }}
              disabled={!fixed && (moves.offline || moves.busy !== null)}
              accessibilityLabel={[label, shown, locked].filter(Boolean).join(', ')}
              testID={`work-property-${field}`}
            />
          );
        })}
      </GroupCard>
      {needs.some(need => need.state === 'cancelled') && closed === undefined ? (
        <Sentence style={styles.warning} testID="work-cancelled-need">{formatMessage('workItems.flow.cancelledNeed')}</Sentence>
      ) : null}
      {editing === undefined ? null : editing.field === 'date' ? (
        <WorkDateSheet {...sheet} value={item.dueDate ?? null} onPick={dueDate => edit({dueDate})} />
      ) : editing.field === 'needs' ? (
        <NeedsSheet
          {...sheet}
          item={item}
          projectId={project.id}
          needs={needs}
          onPick={(number, wanted) => run('need', () => setWorkNeed(workspaceId, item.number, number, wanted))}
        />
      ) : (
        <WorkPickSheet {...sheet} {...pickFor(editing.field)} testID={`work-pick-${editing.field}`} />
      )}
    </>
  );
}

/** 먼저 할 업무. 지금 걸린 것이 먼저 서고, 그 아래로 프로젝트의 열린 업무다. 고리는 서버가 막는다. */
function NeedsSheet({item, projectId, needs, onPick, ...sheet}: {
  item: WorkItem;
  projectId: string;
  needs: WorkSteps['needs'];
  onPick: (number: number, wanted: boolean) => Promise<boolean>;
} & Pick<React.ComponentProps<typeof WorkPickSheet>, 'title' | 'busy' | 'offline' | 'failure' | 'onClose'>): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {workspaceId} = useSession();
  const work = useProjectWork(workspaceId, projectId);
  const chosen = new Set(needs.map(need => need.number));
  const others = splitProposals(work.data ?? []).work.filter(one => one.number !== item.number && !chosen.has(one.number));
  const items: PickItem[] = [
    ...needs.map(need => ({id: String(need.number), label: need.title, note: need.state === 'cancelled' ? formatMessage('workItems.state.cancelled') : undefined, selected: true})),
    ...others.map(one => ({id: String(one.number), label: one.title, selected: false})),
  ];
  return (
    <WorkPickSheet
      {...sheet}
      multiple
      items={items}
      reading={work.isPending}
      onRetry={work.isError ? () => void work.refetch() : undefined}
      onPick={id => onPick(Number(id), !chosen.has(Number(id)))}
      testID="work-pick-needs"
    />
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    lock: {width: LOCK, height: LOCK, tintColor: color.icon},
    warning: {fontSize: font.label, lineHeight: line.label, color: color.danger, paddingHorizontal: space.xs},
  });
