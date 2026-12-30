import {ACCOUNT_SLOT_MAX, FIRST_SLOT, isAccountSlot, originOfBase, slotScopedName, type LedgerRow} from '@momo/core/lib/accountSet';
import {parsePersistedSession, type PersistedSession} from '@momo/core/lib/sessionModel';
import {ACCESSIBLE, getGenericPassword, resetGenericPassword, setGenericPassword} from 'react-native-keychain';

import {keychainAccessGroup} from '../push/native';
import {appOnlyGroupFrom} from './keychainGroups';

// =============================================================================
// 칸마다의 보안 항목 (#4289, ADR-0227 D2 · I-1 · I-5).
//
//   첫 칸          지금 항목 그대로다(`secureSession.ts`, `KEYCHAIN_SERVICE`). 앞 판이 읽는 항목이라 모양도 값도 바꾸지 않는다. 더하는 것은 그 토큰이
//                  갈 수 있는 서버와 그 사람의 표이고 따로 된 항목에 둔다(`….origin`).
//   둘째 칸부터    토큰 · 서버 주소 · 신원을 항목 하나에 함께 둔다(`….slot2` …). 토큰이 어느 서버의 것인지가 토큰과 떨어질 일이 없다.
//
// 서버 주소를 기기 저장소가 아니라 여기서 읽는 까닭: 토큰이 어디로 가는지는 토큰만큼 지켜야 한다. 기기 저장소의 주소는 비밀이 아니고 백업에 실리므로 토큰이 갈 곳을
// 정하지 않는다(D2).
//
// 항목마다 서비스 이름이 다르다. 라이브러리는 쓰기 전에 그 서비스의 것을 모두 지우므로, 이름을 나눠 쓰면 하나를 적을 때 다른 하나가 사라진다.
// =============================================================================

/** 첫 칸의 항목. 화면 밖의 시험대(`gate/harness.tsx`)가 이 이름으로 직접 읽는다. */
export const KEYCHAIN_SERVICE = 'app.momo.ios.rn.session';
/** 첫 칸의 토큰을 받은 사람의 표(서버 · 워크스페이스 · 멤버). */
export const ORIGIN_SERVICE = `${KEYCHAIN_SERVICE}.origin`;

/**
 * Two independent choices, both load-bearing:
 *
 *   AFTER_FIRST_UNLOCK rather than WHEN_UNLOCKED — the app can be started in the
 *   background while the phone is locked, and a token it cannot read there would
 *   look like a session that is gone.
 *
 *   THIS_DEVICE_ONLY — the refresh token is device-scoped and single-use. Left
 *   syncable it would ride an iCloud keychain backup to a second device, where
 *   the two copies would rotate against each other and revoke one another's
 *   session. It also must not survive into an encrypted device backup.
 */
export const KEYCHAIN_ACCESSIBLE = ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY;

/** 읽은 결과 셋. **읽지 못함은 없음이 아니다**(I-5): 잠긴 저장소를 「로그인이 없다」 로 읽으면 멀쩡한 로그인을 지운다. */
export type VaultRead = {readonly kind: 'present'; readonly secret: string} | {readonly kind: 'absent'} | {readonly kind: 'unreadable'};

export async function readItem(service: string, accessGroup?: string): Promise<VaultRead> {
  try {
    // 네이티브는 항목이 없을 때만 `false` 로 답하고, 그 밖의 모든 실패(잠김 포함)는 거절한다.
    const found = await getGenericPassword({service, ...(accessGroup ? {accessGroup} : {})});
    return found === false ? {kind: 'absent'} : {kind: 'present', secret: found.password};
  } catch {
    return {kind: 'unreadable'};
  }
}

/** 알림 확장이 읽을 수 없는 앱 전용 묶음. 이름을 모르는 빌드(시뮬레이터 · 시험)에서는 묶음을 적지 않는다. */
function appOnly(): {accessGroup?: string} {
  const accessGroup = appOnlyGroupFrom(keychainAccessGroup());
  return accessGroup ? {accessGroup} : {};
}

async function writeItem(service: string, account: string, secret: string): Promise<boolean> {
  try {
    return (await setGenericPassword(account, secret, {service, accessible: KEYCHAIN_ACCESSIBLE, ...appOnly()})) !== false;
  } catch {
    return false;
  }
}

/** 지워졌거나 처음부터 없으면 참. 지우지 못했으면 거짓이고, 그 칸은 「지우는 중」 으로 남아 다음에 켤 때 마저 지운다. */
export async function clearItem(service: string): Promise<boolean> {
  try {
    if (await resetGenericPassword({service})) return true;
    return (await readItem(service)).kind === 'absent';
  } catch {
    return false;
  }
}

export const firstOwner = (origin: string, member: Pick<PersistedSession['member'], 'id' | 'workspaceId'>): string =>
  JSON.stringify([origin, member.workspaceId.toLowerCase(), member.id.toLowerCase()]);

export const readOrigin = (): Promise<VaultRead> => readItem(ORIGIN_SERVICE, appOnly().accessGroup);

/** 적고, 적힌 것을 다시 읽어 같을 때만 참. */
export async function writeOrigin(origin: string): Promise<boolean> {
  if (!(await writeItem(ORIGIN_SERVICE, 'origin', origin))) return false;
  const kept = await readOrigin();
  return kept.kind === 'present' && kept.secret === origin;
}

/** 둘째 칸부터의 항목 이름. 첫 칸이나 칸이 아닌 값으로는 이름을 만들지 않는다. */
export function slotService(slot: number): string {
  if (slot === FIRST_SLOT) throw new RangeError(`slots 2..${ACCOUNT_SLOT_MAX} only`);
  return slotScopedName(KEYCHAIN_SERVICE, slot);
}

export interface SlotItem extends PersistedSession {
  /** 이 토큰이 가는 서버 주소. */
  readonly base: string;
  /** 장부 줄의 세대. 비웠다 다시 찬 칸이 앞 계정의 항목을 제 것으로 읽지 않는다. */
  readonly generation: string;
}

export const readSlot = (slot: number): Promise<VaultRead> => readItem(slotService(slot), appOnly().accessGroup);
export const writeSlot = (slot: number, item: SlotItem): Promise<boolean> => writeItem(slotService(slot), 'account', JSON.stringify(item));
export const clearSlot = (slot: number): Promise<boolean> => clearItem(slotService(slot));

/** 장부의 줄과 한 글자라도 어긋나는 항목은 쓰지 않는다. 장부의 주소만 바뀐 것도 어긋난 것이다. */
export function slotItemOf(secret: string, row: LedgerRow): SlotItem | null {
  const session = parsePersistedSession(secret);
  if (session === null || !isAccountSlot(row.slot)) return null;
  const {base, generation} = session as Partial<SlotItem>;
  if (typeof base !== 'string' || typeof generation !== 'string') return null;
  const {id, workspaceId} = session.member;
  const fits =
    generation === row.generation &&
    originOfBase(base) === row.origin &&
    workspaceId.toLowerCase() === row.workspaceId.toLowerCase() &&
    id.toLowerCase() === row.memberId.toLowerCase();
  return fits ? {...session, base, generation} : null;
}
