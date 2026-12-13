import {
  claimActions,
  CLAIM_ACTION_KEY,
  planActions,
  PLAN_ACTION_KEY,
  type ClaimAction,
  type PlanAction,
} from '@momo/core/features/workItems/cards';
import type {WorkItem} from '@momo/core/features/workItems/model';
import {takesFinalForm} from '@momo/core/lib/koreanParticle';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';

import {OutlineButton, PrimaryButton, QuietButton, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {font, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {WORK_ITEM_CARDS_ENABLED, type WorkItemDetailExtras} from './detailModel';

// =============================================================================
// 업무 상세 맨 위의 세로 카드 둘(#7267, ADR-0222 증보 H3 · H4, 시안 W1c · W1d · 폰 W14 셋째).
//   ① 담당 없는 업무: 「제가 맡아도 될까요?」 — 「허락」은 결정자 누구나, 「아니요」는 등록한 사람만(서버가 내려 준 칸).
//   ② 허락 뒤: 「작업 계획 초안」 — 「진행 · 고치기 · 그만」. 판 상한을 넘으면 「진행 · 그만」만. 결정자가 아니면 단추가 없다.
// 단추는 한 줄에 하나씩 가득(시안 `.ph-qbtns`). 계획 글은 출처 `agent` — 「에이전트 보고」로, 링크 · 명령이 아닌 일반 글로 그린다.
// 서버 길(W9-A4)이 서기 전에는 `WORK_ITEM_CARDS_ENABLED`가 가린다. 누름은 부르는 쪽(`onClaim` · `onPlan`)이 결정 행에 잇는다.
// =============================================================================

const CLAIM_FACE = {allow: PrimaryButton, deny: OutlineButton} as const;
const PLAN_FACE = {proceed: PrimaryButton, revise: OutlineButton, stop: QuietButton} as const;

export function WorkItemDetailCards({
  item,
  extras,
  nameOf,
  onClaim,
  onPlan,
}: {
  item: Pick<WorkItem, 'assigneeMemberId'>;
  /** 에이전트 이름(명부). 모르면 빈 글자. */
  nameOf: (memberId: string) => string;
  extras: Pick<WorkItemDetailExtras, 'claim' | 'plan'>;
  onClaim?: (action: ClaimAction) => void;
  onPlan?: (action: PlanAction) => void;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  if (!WORK_ITEM_CARDS_ENABLED) return null;
  const agentName = nameOf;
  const josa = (name: string) => (takesFinalForm(name) ? 'final' : 'other');
  const claim = item.assigneeMemberId === null ? extras.claim : null;
  const plan = extras.plan;
  if (claim === null && plan === null) return null;
  return (
    <View style={styles.stack}>
      {claim ? (
        <View style={styles.card} testID="work-item-claim-card">
          <Text style={styles.head}>
            {formatMessage('workItems.claim.title', {agent: agentName(claim.agentMemberId), josa: josa(agentName(claim.agentMemberId))})}
          </Text>
          <Sentence style={styles.question}>{formatMessage('workItems.claim.question')}</Sentence>
          <Sentence style={styles.detail}>{formatMessage('workItems.claim.detail')}</Sentence>
          {onClaim
            ? claimActions(claim).map(action => {
                const Face = CLAIM_FACE[action];
                return (
                  <Face
                    key={action}
                    label={formatMessage(CLAIM_ACTION_KEY[action] as PlainMessageKey)}
                    onPress={() => onClaim(action)}
                  />
                );
              })
            : null}
        </View>
      ) : null}
      {plan ? (
        <View style={styles.card} testID="work-item-plan-card">
          <View style={styles.headRow}>
            <Text style={[styles.head, styles.grow]}>{formatMessage('workItems.plan.title', {agent: agentName(plan.agentMemberId)})}</Text>
            <Text style={styles.tag}>{formatMessage('workItems.origin.agentReport')}</Text>
          </View>
          <PlanPart label={formatMessage('workItems.plan.goal')} lines={[plan.goal]} />
          <PlanPart label={formatMessage('workItems.plan.steps')} lines={plan.steps.map((s, i) => `${i + 1}. ${s}`)} />
          <PlanPart
            label={formatMessage('workItems.plan.sources')}
            lines={plan.sources.map(s =>
              s.kind === 'memory'
                ? formatMessage('workItems.plan.sourceMemory', {title: s.label})
                : s.kind === 'channel'
                  ? s.label
                  : formatMessage('workItems.plan.sourceRepo', {name: s.label}),
            )}
          />
          <PlanPart label={formatMessage('workItems.plan.deliverables')} lines={[plan.deliverables]} />
          <PlanPart label={formatMessage('workItems.plan.ifBlocked')} lines={[plan.ifBlocked]} />
          {onPlan
            ? planActions(plan).map(action => {
                const Face = PLAN_FACE[action];
                return (
                  <Face
                    key={action}
                    label={formatMessage(PLAN_ACTION_KEY[action] as PlainMessageKey)}
                    onPress={() => onPlan(action)}
                  />
                );
              })
            : null}
        </View>
      ) : null}
    </View>
  );
}

function PlanPart({label, lines}: {label: string; lines: readonly string[]}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.part}>
      <Text style={styles.partLabel}>{label}</Text>
      {lines.map((line, index) => (
        <Sentence key={index} style={styles.partLine}>
          {line}
        </Sentence>
      ))}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    stack: {gap: space.md},
    card: {gap: space.sm, padding: space.lg, borderRadius: radius.card, backgroundColor: color.surface},
    headRow: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    grow: {flex: 1},
    head: {fontSize: font.meta, fontWeight: '600', color: color.textMuted},
    tag: {fontSize: font.meta, fontWeight: '600', color: color.textMuted, backgroundColor: color.surfaceMuted, borderRadius: radius.badge, paddingHorizontal: space.xs, overflow: 'hidden'},
    question: {fontSize: font.body, fontWeight: '600', color: color.text},
    detail: {fontSize: font.label, color: color.textMuted},
    part: {gap: space.xs},
    partLabel: {fontSize: font.meta, fontWeight: '600', color: color.textMuted},
    partLine: {fontSize: font.label, color: color.text},
  });
