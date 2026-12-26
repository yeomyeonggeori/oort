import {reportScene} from '@momo/core/features/moderation/report';
import {memberFor} from '@momo/core/features/workspace/directory';
import {uuidEq, type Message} from '@momo/core/lib/api';
import React, {useEffect, useLayoutEffect, useState} from 'react';
import {View} from 'react-native';

import {space} from '../../design/tokens';
import {useSession} from '../../session/useSession';
import {useChannels, useDirectory} from '../workspace/queries';
import {useHidden} from './hiddenContext';
import {ReportForm, ReportResult} from './ReportForm';
import {useReport} from './useReport';

/**
 * 글 신고: 꾹 눌러 떠오른 글 바로 아래의 한 장 (ADR-0241 D11, 시안 「신고와 차단」 물음 1의 B). 그릇(자리 · 자판 · 닫기)은 `PressMenu`다.
 *
 * 보내면 내 화면에서는 바로 가려지는데, 이 한 장은 그 글의 줄이 들고 있다. 서 있는 동안 그 줄만 붙잡아 두고, 결과를 다 읽고 닫는 순간에 가린다.
 */
export function MessageReport({message, onSending, onReported}: {
  message: Message;
  /** 보내는 동안에는 바깥을 눌러도 닫히지 않는다. */
  onSending: (sending: boolean) => void;
  onReported: () => void;
}): React.JSX.Element {
  const {workspaceId} = useSession();
  const {hide, hold} = useHidden();
  const {directory} = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).data;
  const [target] = useState({kind: 'message' as const, id: message.id});
  // 볼 사람이 없었어도 내 화면에서는 가린다(D2).
  const report = useReport(target, () => {
    hide(message.id);
    onReported();
  });
  useLayoutEffect(() => {
    hold(target.id);
    return () => hold(null);
  }, [hold, target]);
  const {sending, outcome} = report;
  useEffect(() => onSending(sending), [onSending, sending]);
  return (
    <View style={CARD} testID="report-card">
      {outcome !== null ? (
        <ReportResult outcome={outcome} target="message" />
      ) : (
        <ReportForm
          report={report}
          scene={reportScene('message', memberFor(directory, message.authorMemberId), channels?.find(channel => uuidEq(channel.id, message.channelId)))}
        />
      )}
    </View>
  );
}

const CARD = {padding: space.md} as const;
