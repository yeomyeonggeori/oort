import {reportScene} from '@momo/core/features/moderation/report';
import type {RosterMember} from '@momo/core/lib/api';
import React, {useState} from 'react';

import {ReportSteps} from './ReportSteps';
import {useReport} from './useReport';

/** 사람 신고: 프로필의 「더 보기」가 바뀐 한 장 (ADR-0241 D11). 글 신고와 속이 같다. 이름과 사진을 신고하는 것이라 화면에서 가려지는 글은 없다. */
export function MemberReport({member, onSending, onBlocked}: {
  member: RosterMember;
  onSending: (sending: boolean) => void;
  /** 결과를 보고 이어서 차단했다. */
  onBlocked: () => void;
}): React.JSX.Element {
  const [target] = useState({kind: 'member' as const, id: member.id});
  return <ReportSteps report={useReport(target)} scene={reportScene('member', member)} target="member" member={member} onSending={onSending} onBlocked={onBlocked} />;
}
