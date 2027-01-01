import {canBlockMember} from '@momo/core/features/moderation/blocks';
import type {ReportScene, ReportTargetKind} from '@momo/core/features/moderation/report';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useState} from 'react';
import {View} from 'react-native';

import {space} from '../../design/tokens';
import {useSession} from '../../session/useSession';
import {BlockAsk, BlockDone, BlockOffer} from './BlockParts';
import {isBlocked, useHidden} from './hiddenContext';
import {ReportForm, ReportResult} from './ReportForm';
import type {Report} from './useReport';

/**
 * 신고 → 「○○ 님 차단하기」 → 차단할까요 → 차단했어요 (ADR-0241 D11). 한 장 안에서 이어진다. 그릇은 부르는 쪽의 메뉴다.
 *
 * 차단을 물렀으면 신고한 결과로 돌아온다. 에이전트와 나, 이미 차단한 사람에게는 권하지 않는다.
 */
export function ReportSteps({report, scene, target, member, onSending, onBlocked}: {
  report: Report;
  scene: ReportScene;
  target: ReportTargetKind;
  /** 신고한 사람이거나 신고한 글을 쓴 사람. */
  member: RosterMember | null;
  /** 보내는 동안에는 바깥을 눌러도 닫히지 않는다. */
  onSending: (sending: boolean) => void;
  /** 있으면 차단한 뒤의 결과를 여기서 말하지 않는다(프로필이 스스로 말한다). */
  onBlocked?: () => void;
}): React.JSX.Element {
  const {member: me} = useSession();
  const {canBlock, blocks} = useHidden();
  const [step, setStep] = useState<'report' | 'ask' | 'done'>('report');
  const {sending, outcome} = report;
  useEffect(() => onSending(sending), [onSending, sending]);
  if (member !== null && step === 'ask') {
    return <BlockAsk member={member} onSending={onSending} onCancel={() => setStep('report')} onDone={onBlocked ?? (() => setStep('done'))} />;
  }
  if (member !== null && step === 'done') return <BlockDone member={member} onSending={onSending} />;
  const offered = outcome !== null && member !== null && canBlock && canBlockMember(member, me.id) && !isBlocked(blocks, member.id);
  return (
    <View testID="report-card">
      <View style={CARD}>{outcome !== null ? <ReportResult outcome={outcome} target={target} /> : <ReportForm report={report} scene={scene} />}</View>
      {offered ? <BlockOffer name={member.displayName} onPress={() => setStep('ask')} /> : null}
    </View>
  );
}

const CARD = {padding: space.md} as const;
