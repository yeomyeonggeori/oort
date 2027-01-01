import {createWorkspace as requestWorkspace, resolveServerBaseUrl} from '@momo/core/features/settings/api';
import {normalizeSlug, slugError, workspaceNameError} from '@momo/core/features/settings/model';
import {originOfBase, rowOf, type AccountLedger, type LedgerRow} from '@momo/core/lib/accountSet';
import {
  ApiError,
  authenticate,
  exchangeDeviceLink,
  redeemInvite,
  type DeviceLinkRedeemResult,
  type JoinConsents,
  type LoginResponse,
  type SignOutOutcome,
} from '@momo/core/lib/api';
import {createContext, useContext, useMemo, useSyncExternalStore} from 'react';

import {forgetDeviceKeyOnSignOut} from '../deviceKey/enrollment';
import {revokeDevice} from '../push/devices';
import {pushLeaves, ringingAccount, subscribeRinging} from '../push/pushOwner';
import {registeredPushDeviceId} from '../push/registration';
import {accountLedger, faceOf, holdsPush} from '../storage/accountLedger';
import {accountRows, getCurrentSlot, signOutSlot, subscribeSession} from '../storage/secureSession';
import {forgetAccountMemory, forgetIdlePush} from './accountMemory';
import {ADDING_OPEN} from './addingDoor';
import {accountStage, addAccount, addLinked, moveTo, no, roomForAccount, seatIssued, subscribeAccountStage, type Newcomer} from './accountMove';
import {SessionContext} from './useSession';

// =============================================================================
// 이 폰에 든 로그인들 (#4289, ADR-0227). 화면이 계정에 대해 부르는 문은 이 파일 하나다.
//
// 로그인은 1~9 의 칸에 하나씩 들고, 한 번에 한 칸만 보인다. 전환은 로그아웃이 아니다: 앞 계정은 제 칸에 그대로 있다. 같은 서버의
// 워크스페이스만 함께 든다(I-15). 다른 서버의 초대나 주소는 아무것도 보내기 전에 거절한다.
//
// 화면이 지킬 것 셋:
//   - `key` 는 이 실행 안에서만 쓴다. 칸이 비워졌다 다시 차면 바뀌므로 저장하지 않는다.
//   - 전환 · 더하기 · 지금 계정의 로그아웃이 되면 앱의 화면이 통째로 새로 선다. 부른 화면은 그때 이미 내려가 있다. 되기까지 기다리는 동안과 안 됐을 때는 그대로
//     서 있다: 까닭은 그 자리에서 말한다.
//   - 안 된 일의 말은 `reason` 으로 고른다. `refused` 의 `cause` 는 코어의 문구 함수(`signInFailureCopy` · `joinFailureCopy` · `isSlugConflict` ·
//     `isOperatorDenied`)에 그대로 넘긴다. 서버가 준 글을 화면에 옮기지 않는다.
// =============================================================================

/** 이 폰에 든 로그인 하나. */
export interface PhoneAccount {
  /** 이 계정을 가리키는 값. 로그인이 바뀐 칸을 낡은 화면이 건드리지 못하게 칸의 세대가 들어 있다. */
  readonly key: string;
  readonly workspaceId: string;
  /** 마지막으로 읽은 이름의 사본이다. 한 번도 읽지 못했으면 빈 글자다. */
  readonly workspaceName: string;
  readonly slug: string | null;
  /** 워크스페이스 그림의 경로(`/v1/workspaces/…/avatar/content?v=…`). 그 계정의 토큰으로만 받을 수 있다. */
  readonly iconUrl: string | null;
  readonly memberId: string;
  /** 그 워크스페이스에서의 내 이름. 로그인이 끝난 줄에는 남지 않는다: 빈 글자다. */
  readonly displayName: string;
  /** 지금 보고 있는 계정. 하나뿐이거나 없다. */
  readonly active: boolean;
  /** 로그인이 끝났다. 줄은 남아 있고 다시 로그인하면 제 칸으로 돌아온다. */
  readonly needsLogin: boolean;
  /**
   * 이 폰의 알림이 오는 계정. 알림은 처음 등록한 계정의 것만 오고, 다른 계정으로 바꿔도 그대로다(ADR-0227 D11). 많아야 한 줄이다. `true` 인 줄이 없으면
   * 화면은 알림에 대해 아무 말도 하지 않는다: 등록된 계정이 없거나, 이 폰의 알림이 꺼져 있다.
   */
  readonly receivesPush: boolean;
}

/** 일이 안 된 까닭. 닫힌 목록이다. 어느 까닭이든 지금 계정은 그대로다. */
export type AccountFailure =
  /** 계정을 더하는 문이 닫혀 있다(`addingDoor.ts`). 아무것도 보내지 않았다. */
  | 'closed'
  /** 다른 전환이나 더하기가 도는 중이다. */
  | 'busy'
  /** 그 `key` 의 계정이 이 폰에 더는 없다. */
  | 'gone'
  /** 그 계정의 로그인이 끝났다. 다시 로그인해야 한다. */
  | 'needsLogin'
  /** 서버에 닿지 못했다. */
  | 'unreachable'
  /** 이 폰의 보안 저장소를 지금 읽지 못한다. 로그인이 사라진 것은 아니다. */
  | 'locked'
  /** 다른 서버의 것이다. 아무것도 보내지 않았다(I-15). */
  | 'otherServer'
  /** 아홉 칸이 다 찼다. 초대는 보내지 않았다. 로그인을 기다리는 줄이 있으면 로그인은 보내 보고, 그 사람이 아니면 받은 것을 서버에서 끝낸 뒤다. */
  | 'full'
  /** 이 워크스페이스에는 다른 멤버로 이미 들어와 있다. 그 계정에서 먼저 로그아웃해야 한다(D1). */
  | 'samePlace'
  /** 적은 값이 쓸 수 없는 모양이다. 아무것도 보내지 않았다. */
  | 'invalid'
  /** 서버가 거절했다. 까닭은 `cause` 에 있다. */
  | 'refused';

export type Result<T = undefined> =
  | {readonly ok: true; readonly value: T}
  | {readonly ok: false; readonly reason: AccountFailure; readonly cause?: unknown};

export interface AddByLoginInput {
  /** 워크스페이스의 영문 이름 또는 번호. 비우면 서버의 기본 워크스페이스다. */
  readonly workspace?: string;
  readonly email: string;
  readonly password: string;
  /** 링크나 QR 이 서버를 말했으면 그 주소. 지금 서버와 다르면 비밀번호를 보내기 전에 거절한다. */
  readonly server?: string;
}

export interface AddByInviteInput {
  readonly aiConsents?: JoinConsents;
  readonly code: string;
  readonly email: string;
  readonly password: string;
  /** 팀에서 보일 이름. */
  readonly displayName?: string;
  /** 초대가 가리키는 서버. 지금 서버와 다르면 초대 코드를 보내기 전에 거절한다. */
  readonly server?: string;
}

export interface AddedAccount {
  readonly key: string;
  /** 이 폰에 이미 있던 계정이다. 늘지 않고 그 계정으로 바뀌었다. */
  readonly existing: boolean;
}

export interface SignedOut {
  /** 이 폰에서 지우는 일은 이미 끝났다. 서버가 무엇이라 답했는지는 뒤에 온다. `unconfirmed` 면 알림 등록이 서버에 남아 있을 수 있다(D7). */
  readonly server: Promise<SignOutOutcome>;
}

export interface CreatedWorkspace {
  /** 들어갈 때 `addByLogin({workspace: workspaceId, …})` 에 넘긴다. 비밀번호는 한 번 물어야 한다(O-3). */
  readonly workspaceId: string;
  readonly name: string;
  readonly slug: string;
}

export interface AccountsDoor {
  /** 더한 차례대로. 로그인 전이면 비어 있거나 다시 로그인할 줄만 있다. */
  readonly accounts: readonly PhoneAccount[];
  /** 옮겨 가려는 계정의 `key`. 그 계정의 로그인을 되살리는 동안이다. 도는 전환이 없으면 `null`. */
  readonly switching: string | null;
  /** 그 계정으로 바꾼다. 안 되면 지금 계정에 그대로 있다. */
  readonly switchTo: (key: string) => Promise<Result>;
  /** 로그인해서 더하고 그 계정으로 바꾼다. `needsLogin` 인 계정의 다시 로그인도 이 문이다. */
  readonly addByLogin: (input: AddByLoginInput) => Promise<Result<AddedAccount>>;
  /** 초대로 참여해서 더하고 그 계정으로 바꾼다. */
  readonly addByInvite: (input: AddByInviteInput) => Promise<Result<AddedAccount>>;
  /** 이 폰에서 그 계정만 뺀다. 서버가 꺼져 있어도 바로 끝난다. 지금 계정이면 남은 계정으로, 없으면 로그인 화면으로 간다. */
  readonly signOut: (key: string) => Promise<Result<SignedOut>>;
  /** 계정을 더 넣을 빈 칸이 있다. 거짓이면 「추가」 를 누를 수 없게 둔다. 로그인을 기다리는 줄은 그 줄에서 다시 들어간다. */
  readonly canAdd: boolean;
}

const NO_ACCOUNTS: readonly PhoneAccount[] = [];

interface Snapshot {
  readonly accounts: readonly PhoneAccount[];
  readonly switching: string | null;
}

const keyOf = (row: LedgerRow): string => `${row.slot}:${row.generation}`;
const rowFor = (key: string): LedgerRow | undefined => accountRows().find(row => keyOf(row) === key);

let cached: {ledger: AccountLedger | null; slot: number; moving: number | null; ringing: string | null; value: Snapshot} | null = null;

/** 장부는 바뀔 때마다 새 물건이다: 그대로면 같은 답을 돌려준다. */
function snapshot(): Snapshot {
  const ledger = accountLedger();
  const slot = getCurrentSlot();
  const {moving} = accountStage();
  const ringing = ringingAccount()?.generation ?? null;
  if (cached === null || cached.ledger !== ledger || cached.slot !== slot || cached.moving !== moving || cached.ringing !== ringing) {
    const rows = accountRows();
    const target = moving === null ? null : rowOf(ledger, moving);
    cached = {
      ledger,
      slot,
      moving,
      ringing,
      value: {
        accounts: rows.length === 0 ? NO_ACCOUNTS : rows.map(row => accountOf(row, slot, ringing)),
        switching: target === null ? null : keyOf(target),
      },
    };
  }
  return cached.value;
}

function accountOf(row: LedgerRow, current: number, ringing: string | null): PhoneAccount {
  const {name, slug, iconUrl} = faceOf(row);
  return {
    key: keyOf(row),
    workspaceId: row.workspaceId,
    workspaceName: name,
    slug,
    iconUrl,
    memberId: row.memberId,
    displayName: (row.state === 'ok' ? row.displayName : undefined) ?? '',
    active: row.slot === current,
    needsLogin: row.state === 'reauth',
    receivesPush: row.generation === ringing,
  };
}

function subscribe(listener: () => void): () => void {
  const stopSession = subscribeSession(listener);
  const stopStage = subscribeAccountStage(listener);
  const stopRinging = subscribeRinging(listener);
  return () => {
    stopSession();
    stopStage();
    stopRinging();
  };
}

/** 화면이 서 있지 않은 계정을 뺀다. 그 사람의 것은 그 줄이 나가는 자리에서 지워진다(`accountMove.ts`). */
function signOutIdle(row: LedgerRow): Promise<SignOutOutcome> {
  // 지금 칸의 줄이 나가면 알림 쪽은 그 화면이 지우는데, 로그인 화면에서 빼는 것이라 그 화면은 이미 내려가 있다.
  if (row.slot === getCurrentSlot() && holdsPush(row)) forgetIdlePush(row, true);
  const deviceId = registeredPushDeviceId();
  const server = signOutSlot(
    row.slot,
    deviceId === null ? {} : {beforeRevoke: (token, base) => revokeDevice(row.workspaceId, deviceId, token, base)},
  );
  if (accountRows().length === 0) {
    // 로그인 화면에서 마지막 줄을 뺐다. 지시 기기 키도 이 폰에 남을 까닭이 없다(D13).
    forgetAccountMemory(row.workspaceId, row.memberId);
    forgetDeviceKeyOnSignOut();
  }
  return server;
}

async function switchTo(key: string): Promise<Result> {
  const row = rowFor(key);
  return row === undefined ? no('gone') : moveTo(row.slot);
}

async function add(
  server: string | undefined,
  issue: (base: string) => Promise<LoginResponse>,
  room?: () => boolean,
): Promise<Result<AddedAccount>> {
  if (!ADDING_OPEN) return no('closed');
  const added = await addAccount(server, issue, undefined, room);
  if (!added.ok) return added;
  const row = rowOf(accountLedger(), added.value.slot);
  return row === null ? no('gone') : {ok: true, value: {key: keyOf(row), existing: added.value.existing}};
}

const addByLogin = ({workspace, email, password, server}: AddByLoginInput) =>
  add(server, base => authenticate(email, password, workspace, base));

// 초대는 보내면 쓰인다: 들 칸이 없는데 보내면 초대만 없어진다.
const addByInvite = ({code, email, password, displayName, server, aiConsents}: AddByInviteInput) =>
  add(server, base => redeemInvite(code, email, password, displayName, base, aiConsents), roomForAccount);

/** 링크나 QR 이 말한 서버가 지금 서버인가. 주소가 적히지 않은 초대는 지금 서버의 것이다. */
export const sameServer = (serverUrl: string): boolean =>
  serverUrl === '' || originOfBase(serverUrl) === originOfBase(resolveServerBaseUrl());

// ---- 로그인 화면 ------------------------------------------------------------------------
//
// 다른 계정이 이 폰에 남아 있는 동안 선 로그인 화면이 부른다. 서버 주소를 바꾸지 않고(바꾸면 남은 계정까지 모두 로그아웃된다), 다른 서버의 것이면 아무것도 보내기
// 전에 거절하고(I-15), 들어온 사람은 제 칸에 든다. 위의 더하는 문과는 따로다: 여기는 로그인이 끝난 사람이 돌아오는 자리라 그 문이 닫혀 있어도 선다.

/**
 * 로그인 화면 뒤에 다른 계정이 남아 있는가. 지금 칸의 것 하나뿐이면 로그인이 하나인 폰이고 아무것도 달라지지 않는다(I-6). 로그인이 끝난 줄도 센다: 그 사람이
 * 쓰던 글이 아직 여기 있다.
 */
export const othersRemain = (accounts: readonly PhoneAccount[]): boolean =>
  accounts.length > 1 || accounts.some(account => !account.active && !account.needsLogin);

/** `newcomer` 가 있으면 이미 든 워크스페이스에 다른 멤버로 들어온 것이다. 먼저 묻고 그 둘 가운데 하나를 부른다(D1). */
export type Entered = Result<unknown> & {readonly newcomer?: Newcomer};

function letGo(row: LedgerRow): void {
  const rang = holdsPush(row);
  const server = signOutIdle(row);
  // 새 사람의 화면은 곧바로 이 폰의 알림을 등록하려 한다. 서버는 앞사람의 등록이 살아 있으면 받지 않는다.
  if (rang) pushLeaves(server);
}

export const signInBeside = ({workspace, email, password, server}: AddByLoginInput): Promise<Entered> =>
  addAccount(server, base => authenticate(email, password, workspace, base), letGo);

export const joinBeside = ({code, email, password, displayName, server, aiConsents}: AddByInviteInput): Promise<Entered> =>
  addAccount(server, base => redeemInvite(code, email, password, displayName, base, aiConsents), letGo, roomForAccount);

/** 기기 연결. 확인 번호를 기다려야 하면 받은 것을 `held` 로 돌려준다: 확인된 뒤 `seatHeld` 로 넣는다. */
export const linkBeside = ({token, server, device}: {
  readonly token: string;
  readonly server: string;
  readonly device: {name: string; platform: string};
}): Promise<Entered & {readonly held?: DeviceLinkRedeemResult}> =>
  addLinked(server, base => exchangeDeviceLink(token, device, base), letGo);

export const seatHeld = (session: LoginResponse, server: string): Promise<Entered> => seatIssued(session, server, letGo);

/** 시험과 캡처가 진짜 저장소 대신 세우는 문. 앱은 쓰지 않는다. */
export const AccountsOverride = createContext<AccountsDoor | null>(null);

/** 로그인된 트리 안에서도, 로그인 화면에서도 부를 수 있다. */
export function useAccounts(): AccountsDoor {
  const override = useContext(AccountsOverride);
  const {accounts, switching} = useSyncExternalStore(subscribe, snapshot);
  const here = useContext(SessionContext);
  const door = useMemo<AccountsDoor>(
    () => ({
      accounts,
      switching,
      switchTo,
      addByLogin,
      addByInvite,
      signOut: async key => {
        const row = rowFor(key);
        if (row === undefined) return no('gone');
        // 보고 있는 계정이면 설정의 「로그아웃」과 같은 길이다.
        const server = here !== null && row.slot === getCurrentSlot() ? here.leave() : signOutIdle(row);
        return {ok: true, value: {server}};
      },
      canAdd: ADDING_OPEN && roomForAccount(),
    }),
    [accounts, switching, here],
  );
  return override ?? door;
}

/** 새 워크스페이스를 만든다. 서버 운영자만 할 수 있고, 아닌 사람에게는 서버가 거절한다. 지금 계정은 그대로다. */
export async function createWorkspace(input: {
  readonly name: string;
  readonly slug: string;
}): Promise<Result<CreatedWorkspace>> {
  if (workspaceNameError(input.name) !== null || slugError(input.slug) !== null) return no('invalid');
  try {
    const {workspaceId, name, slug} = await requestWorkspace(normalizeSlug(input.slug), input.name.trim());
    return {ok: true, value: {workspaceId, name, slug}};
  } catch (cause) {
    return no(cause instanceof ApiError ? 'refused' : 'unreachable', cause);
  }
}
