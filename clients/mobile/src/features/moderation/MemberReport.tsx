import {reportScene} from '@momo/core/features/moderation/report';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useState} from 'react';
import {View} from 'react-native';

import {space} from '../../design/tokens';
import {ReportForm, ReportResult} from './ReportForm';
import {useReport} from './useReport';

/** 사람 신고: 프로필의 「더 보기」가 바뀐 한 장 (ADR-0241 D11). 글 신고와 속이 같다. 이름과 사진을 신고하는 것이라 화면에서 가려지는 글은 없다. */
export function MemberReport({member, onSending}: {
  member: RosterMember;
  /** 보내는 동안에는 바깥을 눌러도 닫히지 않는다. */
  onSending: (sending: boolean) => void;
}): React.JSX.Element {
  const [target] = useState({kind: 'member' as const, id: member.id});
  const report = useReport(target);
  const {sending, outcome} = report;
  useEffect(() => onSending(sending), [onSending, sending]);
  return (
    <View style={CARD} testID="report-card">
      {outcome !== null ? <ReportResult outcome={outcome} target="member" /> : <ReportForm report={report} scene={reportScene('member', member)} />}
    </View>
  );
}

const CARD = {padding: space.md} as const;
