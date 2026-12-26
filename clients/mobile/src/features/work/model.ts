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

/** 언어를 아는 화면은 이 모양을 언어 서비스에 넘긴다(`formatDate(atMs, EXPLICIT_TIME)`). */
export const EXPLICIT_TIME = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
} as const satisfies Intl.DateTimeFormatOptions;

const KOREAN_EXPLICIT_TIME = new Intl.DateTimeFormat('ko-KR', EXPLICIT_TIME);

/** A wall-clock fact, never an elapsed value that keeps a hidden list ticking. */
export function explicitTimeLabel(atMs: number): string {
  return KOREAN_EXPLICIT_TIME.format(new Date(atMs));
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
  const owner = memberNameParts(directory, session.memberId, formatMessage('work.name.ownerUnknown'));
  return {
    label: session.label.trim() || formatMessage('work.name.untitled'),
    tool: session.tool.trim() || formatMessage('work.name.toolUnknown'),
    channelName:
      channel === undefined
        ? formatMessage('work.name.channelUnknown')
        : channelLabel(formatMessage, channel, directory, selfMemberId),
    ownerName: owner.handle ? `${owner.name} ${owner.handle}` : owner.name,
    hostName:
      location.host?.displayName.trim() ||
      formatMessage(location.host === null ? 'work.name.hostUnknown' : 'work.name.hostUntitled'),
    hostState:
      location.host === null
        ? formatMessage('work.name.hostStateUnknown')
        : location.host.online
          ? formatMessage('common.state.connected')
          : formatMessage('common.state.notConnected'),
    location,
  };
}
