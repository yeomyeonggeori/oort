import {reportScene} from '@momo/core/features/moderation/report';
import {memberFor} from '@momo/core/features/workspace/directory';
import {uuidEq, type Message} from '@momo/core/lib/api';
import React, {useLayoutEffect, useState} from 'react';

import {useSession} from '../../session/useSession';
import {useChannels, useDirectory} from '../workspace/queries';
import {BlockAsk, BlockDone} from './BlockParts';
import {useHidden} from './hiddenContext';
import {ReportSteps} from './ReportSteps';
import {useReport} from './useReport';

// 글 신고와 글쓴이 차단: 꾹 눌러 떠오른 글 바로 아래의 한 장 (ADR-0241 D11, 시안 「신고와 차단」 물음 1의 B와 물음 3). 그릇(자리 · 자판 · 닫기)은
// `PressMenu`다.
//
// 신고하거나 차단하면 내 화면에서는 바로 가려지는데, 이 한 장은 그 글의 줄이 들고 있다. 서 있는 동안 그 줄만 붙잡아 두고, 결과를 다 읽고 닫는 순간에
// 가린다.

function useHeldMessage(message: Message): Message {
  const {hold} = useHidden();
  const [held] = useState(message);
  useLayoutEffect(() => {
    hold(held);
    return () => hold(null);
  }, [hold, held]);
  return held;
}

export function MessageReport({message, onSending, onReported}: {
  message: Message;
  /** 보내는 동안에는 바깥을 눌러도 닫히지 않는다. */
  onSending: (sending: boolean) => void;
  onReported: () => void;
}): React.JSX.Element {
  const {workspaceId} = useSession();
  const {hide} = useHidden();
  const {directory} = useDirectory(workspaceId);
  const channels = useChannels(workspaceId).data;
  const held = useHeldMessage(message);
  const [target] = useState({kind: 'message' as const, id: held.id});
  // 볼 사람이 없었어도 내 화면에서는 가린다(D2).
  const report = useReport(target, () => {
    hide(message.id);
    onReported();
  });
  const author = memberFor(directory, message.authorMemberId);
  return (
    <ReportSteps
      report={report}
      scene={reportScene('message', author, channels?.find(channel => uuidEq(channel.id, message.channelId)))}
      target="message"
      member={author}
      onSending={onSending}
    />
  );
}

/** 글의 메뉴에서 바로 차단한다. 무르면 메뉴로 돌아간다. */
export function AuthorBlock({message, onSending, onCancel, onBlocked}: {
  message: Message;
  onSending: (sending: boolean) => void;
  onCancel: () => void;
  onBlocked: () => void;
}): React.JSX.Element | null {
  const {workspaceId} = useSession();
  const {directory} = useDirectory(workspaceId);
  const held = useHeldMessage(message);
  // 차단하는 사이 명부가 바뀌어도 한 장은 그대로 선다.
  const found = memberFor(directory, held.authorMemberId);
  const [author, setAuthor] = useState(found);
  if (author === null && found !== null) setAuthor(found);
  const [done, setDone] = useState(false);
  if (author === null) return null;
  if (done) return <BlockDone member={author} onSending={onSending} />;
  return (
    <BlockAsk
      member={author}
      onSending={onSending}
      onCancel={onCancel}
      onDone={() => {
        setDone(true);
        onBlocked();
      }}
    />
  );
}
