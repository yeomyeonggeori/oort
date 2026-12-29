import {joinFailureCopy, type ConnectFailure} from '@momo/core/features/auth/connectModel';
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

/**
 * 다른 계정 곁에서 참여한 초대가 이미 쓰였다: 참여는 됐는데 답을 놓친 것이다. 「로그인하세요」 만으로는 갈 곳이 없다: 어느 워크스페이스였는지를 초대도 서버의 답도 말해
 * 주지 않고, 비워 보내면 서버의 기본 워크스페이스로 간다.
 */
export function joinBesideCopy(cause: unknown): ConnectFailure {
  const copy = joinFailureCopy(cause);
  return copy.suggestSignIn ? {...copy, message: {key: 'mobile.workspaces.joinedBefore'}} : copy;
}

/** 같은 까닭을 로그인 화면이 드는 모양으로. 서버의 답이 있으면(거절했거나 끊겼거나) 코어의 문장 그대로다. */
export function accountFailureCopy(
  {reason, cause}: {readonly reason: AccountFailure; readonly cause?: unknown},
  refusedCopy: (cause: unknown) => ConnectFailure,
): ConnectFailure {
  if (cause !== undefined && (reason === 'refused' || reason === 'unreachable')) return refusedCopy(cause);
  return {
    message: {key: FAILURE[reason]},
    suggestSignIn: false,
    // 잠깐 뒤 같은 것을 다시 누르면 될 수 있는 것만.
    retryable: reason === 'busy' || reason === 'locked' || reason === 'unreachable',
  };
}

/** 이름을 한 번도 읽지 못한 곳은 일반 낱말로 부른다. */
export const placeName = (formatMessage: FormatMessage, account: Pick<PhoneAccount, 'workspaceName'>): string =>
  account.workspaceName.trim() || formatMessage('workspace.menu.fallbackTitle');

/** 「○○로 바꿨어요」 · 「○○에 들어왔어요」. 조사는 한국어에서만 갈린다. */
export function arrivalText(formatMessage: FormatMessage, how: 'switched' | 'entered', name: string): string {
  if (how === 'entered') return formatMessage('mobile.workspaces.entered', {name});
  return formatMessage(directionParticle(name) === '로' ? 'mobile.workspaces.switchedOpen' : 'mobile.workspaces.switchedClosed', {name});
}
