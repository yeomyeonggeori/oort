import type {LocaleService} from '@momo/core/i18n/context';
import {
  uuidEq,
  type Channel,
  type WorkHost,
  type WorkSession,
} from '@momo/core/lib/api';
import {workExecutionLocation} from '@momo/core/features/work/workLocation';
import {
  channelLabel,
  memberNameParts,
  type Directory,
} from '@momo/core/features/workspace/directory';

const EXPLICIT_TIME = new Intl.DateTimeFormat('ko-KR', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** A wall-clock fact, never an elapsed value that keeps a hidden list ticking. */
export function explicitTimeLabel(atMs: number): string {
  return EXPLICIT_TIME.format(new Date(atMs));
}

interface WorkSessionPresentation {
  label: string;
  tool: string;
  channelName: string;
  ownerName: string;
  hostName: string;
  hostState: string;
  location: ReturnType<typeof workExecutionLocation>;
}

/**
 * Resolve every name through the same directory/registry reads as the rest of
 * the phone. Missing joins stay explicit instead of leaking UUIDs into UI.
 */
export function workSessionPresentation(
  formatMessage: LocaleService['formatMessage'],
  session: WorkSession,
  hosts: readonly WorkHost[] | undefined,
  channels: readonly Channel[],
  directory: Directory,
  selfMemberId: string,
): WorkSessionPresentation {
  const location = workExecutionLocation(session, hosts);
  const channel = channels.find(candidate => uuidEq(candidate.id, session.channelId));
  const owner = memberNameParts(directory, session.memberId, '담당자 확인 필요');
  return {
    label: session.label.trim() || '이름 없는 작업',
    tool: session.tool.trim() || '도구 확인 필요',
    channelName:
      channel === undefined
        ? '대화 확인 필요'
        : channelLabel(formatMessage, channel, directory, selfMemberId),
    ownerName: owner.handle ? `${owner.name} ${owner.handle}` : owner.name,
    hostName:
      location.host?.displayName.trim() ||
      (location.host === null ? '컴퓨터 확인 필요' : '이름 없는 컴퓨터'),
    hostState:
      location.host === null
        ? '상태 확인 필요'
        : location.host.online
          ? '연결됨'
          : '연결 안 됨',
    location,
  };
}
