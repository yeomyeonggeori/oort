import type {AccountsDoor, PhoneAccount} from '../../src/session/accounts';

/** 지어낸 계정 하나. 시험이 보려는 것만 바꿔 쓴다. */
export const phoneAccount = (place: number, over: Partial<PhoneAccount> = {}): PhoneAccount => ({
  key: `${place}:gen-${place}`,
  workspaceId: `ws-${place}`,
  workspaceName: ['아침상자', '종이배 스튜디오', '주말 합창단'][place - 1] ?? `워크스페이스 ${place}`,
  slug: `place-${place}`,
  iconUrl: null,
  memberId: `me-${place}`,
  displayName: '한여름',
  active: place === 1,
  needsLogin: false,
  receivesPush: false,
  ...over,
});

/** 화면이 부르는 문의 가짜(`AccountsOverride`). 부른 것은 `jest.fn` 이 기억한다. */
export function accountsDoor(over: Partial<AccountsDoor> = {}): AccountsDoor & {
  switchTo: jest.Mock;
  addByLogin: jest.Mock;
  addByInvite: jest.Mock;
  signOut: jest.Mock;
} {
  return {
    accounts: [phoneAccount(1)],
    switching: null,
    canAdd: true,
    switchTo: jest.fn(async () => ({ok: true, value: undefined})),
    addByLogin: jest.fn(async () => ({ok: true, value: {key: 'new', existing: false}})),
    addByInvite: jest.fn(async () => ({ok: true, value: {key: 'new', existing: false}})),
    signOut: jest.fn(async () => ({ok: true, value: {server: Promise.resolve('revoked')}})),
    ...over,
  } as never;
}
