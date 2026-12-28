import type {ConnectFailure} from '@momo/core/features/auth/connectModel';
import {failureMessageText} from '@momo/core/features/auth/failureMessage';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {MessageService} from '@momo/core/i18n/types';
import {directionParticle} from '@momo/core/lib/koreanParticle';

import type {AccountFailure, PhoneAccount} from '../../session/accounts';

// 계정의 일이 안 된 까닭과, 바뀐 뒤의 한 줄 (#4289). 말은 `reason` 으로 고른다. 서버가 준 글은 옮기지 않는다.

type FormatMessage = MessageService['formatMessage'];

const FAILURE = {
  closed: 'mobile.workspaces.closed',
  busy: 'mobile.workspaces.busy',
  gone: 'mobile.workspaces.gone',
  needsLogin: 'mobile.workspaces.needsLogin',
  unreachable: 'mobile.workspaces.unreachable',
  locked: 'mobile.workspaces.locked',
  otherServer: 'mobile.workspaces.otherServer',
  full: 'mobile.workspaces.full',
  samePlace: 'mobile.workspaces.samePlace',
  invalid: 'mobile.workspaces.invalid',
  refused: 'mobile.workspaces.refused',
} as const satisfies Record<AccountFailure, PlainMessageKey>;

/** `refusedCopy` 는 서버가 거절했을 때의 문장을 고르는 코어 함수다(`signInFailureCopy` · `joinFailureCopy`). */
export function accountFailureText(
  formatMessage: FormatMessage,
  failure: {readonly reason: AccountFailure; readonly cause?: unknown},
  refusedCopy?: (cause: unknown) => ConnectFailure,
): string {
  if (failure.reason !== 'refused' || refusedCopy === undefined) return formatMessage(FAILURE[failure.reason]);
  const copy = refusedCopy(failure.cause);
  const reason = failureMessageText(formatMessage, copy.message);
  return copy.inviteOver === true ? formatMessage('connect.phoneJoin.inviteOver', {reason}) : reason;
}

/** 이름을 한 번도 읽지 못한 곳은 일반 낱말로 부른다. */
export const placeName = (formatMessage: FormatMessage, account: Pick<PhoneAccount, 'workspaceName'>): string =>
  account.workspaceName.trim() || formatMessage('workspace.menu.fallbackTitle');

/** 「○○로 바꿨어요」 · 「○○에 들어왔어요」. 조사는 한국어에서만 갈린다. */
export function arrivalText(formatMessage: FormatMessage, how: 'switched' | 'entered', name: string): string {
  if (how === 'entered') return formatMessage('mobile.workspaces.entered', {name});
  return formatMessage(directionParticle(name) === '로' ? 'mobile.workspaces.switchedOpen' : 'mobile.workspaces.switchedClosed', {name});
}
