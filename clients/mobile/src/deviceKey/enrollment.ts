import {
  DEVICE_KEY_REFUSAL,
  DeviceKeyRebindError,
  keyNeedsRebind,
  listDeviceKeys,
  registerPhoneDeviceKey,
  type DeviceKey,
} from '@momo/core/features/auth/deviceKeys';
import {ApiError} from '@momo/core/lib/api';

import {rebindPhoneKey, RebindUnavailableError} from './deviceRebind';
import {deviceKeyFingerprint} from './fingerprint';
import {
  createDeviceKey,
  deleteDeviceKey,
  DeviceKeyError,
  deviceKeyPublicKey,
  deviceKeyStatus,
  type DeviceKeyStatus,
} from './native';

// =============================================================================
// 「지시 기기」 — the phone's key, registered and waiting for the root Mac
// (#3026 stage 2; ADR-0146 개정 2026-09-28 D-2 · D-6 ② · D-7).
//
//   QR 연결 ─> 키 생성(Face ID 불필요) ─> 서버 등록(「지시 불가」 unendorsed)
//          ─> 맥이 지문을 보여 주고 `device_endorse.v1` 서명 ─> endorsed(승인됨)
//
// Two rules this file carries:
//
// 1. **Nothing here deletes a key on its own.** `invalidated` is shown, and the
//    person presses 「새 키로 다시 등록」 (`replaceInvalidatedKey`), which checks
//    the status again first. A quiet re-registration would hand the Mac a key it
//    has never seen under a label it trusts. The only other deletion is the last
//    sign-out on this phone (`forgetDeviceKeyOnSignOut`): the server ends the key
//    with the lineage (D-7), and a key no row honours must not outlive the person
//    on a shared phone. While another account stays, its row honours this same key
//    (#4289, ADR-0227 D13).
// 2. **The server row is found by public key**, not by `current`: a key whose
//    lineage ended (the Mac unlinking this phone, a sign-out) still has a
//    row — `revoked` — and that is what the person needs to see.
// 3. **A live row on an ended sign-in is moved, not re-registered** (#3103,
//    ADR-0146 D-7 증보 #3097). A refresh reuse or an expiry ends the sign-in
//    but not the key: the row keeps its id and the Mac's approval and signs
//    nothing (`lineageLive: false`) until the key signs its own
//    `device_rebind.v1` letter (Face ID; `deviceRebind.ts`). Enrolling does
//    that — after a QR re-link it runs on its own, so Face ID asks then.
// =============================================================================

/** What the 「지시 기기」 surfaces show. */
export type DeviceKeyView =
  | {kind: 'loading'}
  /** No Secure Enclave (every simulator), or the module is not in this build. */
  | {kind: 'unsupported'}
  /** The build lacks the keychain group entitlement. */
  | {kind: 'misconfigured'}
  /** No key, and Face ID is not set up or is off for this app. */
  | {kind: 'biometryOff'}
  /** Face ID re-enrolled — the key can never sign again (D-2). */
  | {kind: 'invalidated'}
  /** #3145 (#3127 「계보당 폰 키 1개」, ADR-0146 증보 2026-09-29): a new key
   *  cannot be registered while this sign-in still holds a live phone key.
   *  `oldKey` — the server row of the invalidated key is still live (found
   *  before anything is deleted; `fingerprint` is the OLD key's, the one the
   *  Mac lists); `registerRefused` — the server said 409
   *  `device_key_lineage_has_phone_key` on the new key (`fingerprint` is null:
   *  it is the OTHER key that holds the place). Either way the Mac revokes the
   *  old key, or the phone links by QR again. */
  | {kind: 'replaceBlocked'; reason: 'oldKey' | 'registerRefused'; fingerprint: string | null}
  /** No key yet, or a key the server has no row for. */
  | {kind: 'unregistered'; fingerprint: string | null}
  | {kind: 'pending'; fingerprint: string; row: DeviceKey; biometryOff: boolean}
  | {kind: 'approved'; fingerprint: string; row: DeviceKey; biometryOff: boolean}
  | {kind: 'revoked'; fingerprint: string; row: DeviceKey; biometryOff: boolean}
  /** Live and still approved (or pending), but its sign-in ended: it signs
   *  nothing until it moves onto this one (#3103). */
  | {kind: 'reconnect'; fingerprint: string; row: DeviceKey; biometryOff: boolean}
  /** The key is here but the server list did not load. */
  | {kind: 'serverError'; fingerprint: string}
  | {kind: 'localError'}
  /** #3129 (ADR-0146 D-6 증보 「QR 연결로만」, #3119): this sign-in cannot
   *  make the phone an instruction device. `address` — the sign-in did not
   *  come from a QR link (address login, invite); `notFromMac` — the QR was
   *  not issued from a Mac, so no root may approve it. Either way the one way
   *  forward is a QR the Mac makes. */
  | {kind: 'unlinked'; reason: UnlinkedReason; fingerprint: string | null};

export type UnlinkedReason = 'address' | 'notFromMac';

export interface LocalDeviceKey {
  status: DeviceKeyStatus;
  /** Compressed SEC1, base64 — null when there is no readable key. */
  publicKey: string | null;
}

/** Reads the enclave side. A module absent from this build is `unsupported`. */
export async function readLocalDeviceKey(): Promise<LocalDeviceKey> {
  const status = await deviceKeyStatus();
  if (status === 'invalidated') {
    // #3145: an invalidated handle usually still opens, and its public key is
    // how the server's row for it is found (a replacement may be blocked by
    // that row). A handle that will not open has no readable key: null.
    return {status, publicKey: await invalidatedPublicKey()};
  }
  if (status !== 'ready' && status !== 'biometryUnavailable') {
    return {status, publicKey: null};
  }
  const key = await deviceKeyPublicKey();
  return {status, publicKey: key?.publicKey ?? null};
}

async function invalidatedPublicKey(): Promise<string | null> {
  try {
    return (await deviceKeyPublicKey())?.publicKey ?? null;
  } catch {
    return null;
  }
}

/** The row for `publicKey`: the live one when there is one, otherwise the
 *  newest revoked one. Several rows can share a key — a re-registration after a
 *  revoke makes a new row (the server's uniqueness is live-only). */
function rowForPublicKey(
  rows: readonly DeviceKey[],
  publicKey: string,
): DeviceKey | undefined {
  const mine = rows
    .filter(row => row.platform === 'ios' && row.publicKey === publicKey)
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
  return mine.find(row => row.state !== 'revoked') ?? mine[0];
}

export function deriveDeviceKeyView(input: {
  local: LocalDeviceKey | undefined;
  localError: unknown;
  rows: readonly DeviceKey[] | undefined;
  rowsError: unknown;
  /**
   * #3129: this sign-in is known not to be a QR link — the connect screen's
   * route this run (`signIn`, `join`), or the server's
   * `device_key_requires_linked_session` on the last try. Only a key with no
   * live row reads it: registering would be refused. Unknown after an app
   * restart, until the server says so.
   */
  signInUnlinked?: boolean;
  /** #3145: the server answered 409 `device_key_lineage_has_phone_key` on the
   *  last registration of a key it has no row for. */
  lineageHasPhoneKey?: boolean;
}): DeviceKeyView {
  const view = deriveFromSources(input);
  if (
    input.lineageHasPhoneKey &&
    (view.kind === 'unregistered' || view.kind === 'revoked')
  ) {
    return {kind: 'replaceBlocked', reason: 'registerRefused', fingerprint: null};
  }
  if (!input.signInUnlinked) return view;
  if (view.kind === 'unregistered' || view.kind === 'revoked') {
    return {kind: 'unlinked', reason: 'address', fingerprint: view.fingerprint};
  }
  return view;
}

/** A live phone row on a live sign-in: the one the server counts against the
 *  lineage (#3127). A row on an ended sign-in is another lineage's. */
export function holdsThePlace(row: DeviceKey): boolean {
  return row.state !== 'revoked' && row.lineageLive;
}

function deriveFromSources(input: {
  local: LocalDeviceKey | undefined;
  localError: unknown;
  rows: readonly DeviceKey[] | undefined;
  rowsError: unknown;
}): DeviceKeyView {
  const {local, localError, rows, rowsError} = input;
  if (localError) {
    const code = localError instanceof DeviceKeyError ? localError.code : null;
    if (code === 'DEVICE_KEY_NOT_LINKED' || code === 'DEVICE_KEY_UNSUPPORTED') {
      return {kind: 'unsupported'};
    }
    if (code === 'DEVICE_KEY_MISCONFIGURED') return {kind: 'misconfigured'};
    return {kind: 'localError'};
  }
  if (!local) return {kind: 'loading'};
  switch (local.status) {
    case 'unsupported':
      return {kind: 'unsupported'};
    case 'invalidated': {
      if (local.publicKey === null) return {kind: 'invalidated'};
      // #3145: the old key's row decides whether replacing is possible yet.
      if (rowsError) return {kind: 'invalidated'};
      if (!rows) return {kind: 'loading'};
      const old = rowForPublicKey(rows, local.publicKey);
      return old && holdsThePlace(old)
        ? {
            kind: 'replaceBlocked',
            reason: 'oldKey',
            fingerprint: deviceKeyFingerprint(local.publicKey),
          }
        : {kind: 'invalidated'};
    }
    case 'absent':
      return {kind: 'unregistered', fingerprint: null};
    case 'biometryUnavailable':
    case 'ready':
      break;
  }
  if (local.publicKey === null) {
    // `biometryUnavailable` with no key: Face ID is not there to bind one to.
    return local.status === 'biometryUnavailable'
      ? {kind: 'biometryOff'}
      : {kind: 'localError'};
  }
  const fingerprint = deviceKeyFingerprint(local.publicKey);
  if (fingerprint === null) return {kind: 'localError'};
  if (rowsError) return {kind: 'serverError', fingerprint};
  if (!rows) return {kind: 'loading'};
  const row = rowForPublicKey(rows, local.publicKey);
  if (!row) return {kind: 'unregistered', fingerprint};
  const biometryOff = local.status === 'biometryUnavailable';
  if (keyNeedsRebind(row)) return {kind: 'reconnect', fingerprint, row, biometryOff};
  switch (row.state) {
    case 'unendorsed':
      // #3119: a key the server will not let a root approve is not 「승인 전」 —
      // waiting would never end. `undefined` is an older server: say nothing.
      if (row.linkedSession === false) return {kind: 'unlinked', reason: 'address', fingerprint};
      if (row.linkedFromMac === false) {
        return {kind: 'unlinked', reason: 'notFromMac', fingerprint};
      }
      return {kind: 'pending', fingerprint, row, biometryOff};
    case 'endorsed':
    case 'root':
      return {kind: 'approved', fingerprint, row, biometryOff};
    case 'revoked':
      return {kind: 'revoked', fingerprint, row, biometryOff};
  }
}

// ---- actions ------------------------------------------------------------------

type EnrollOutcome =
  | {kind: 'registered'; publicKey: string}
  | {kind: 'unsupported'}
  | {kind: 'biometryOff'}
  | {kind: 'invalidated'}
  /** #3145: nothing was deleted — the old key's row still holds the place. */
  | {kind: 'replaceBlocked'};

/** A failure with a sentence for the person. */
export class EnrollError extends Error {
  /** #3129: the server said this sign-in is not a QR link — the panel turns
   *  to 「QR 연결 필요」 instead of offering the same refused button again. */
  readonly unlinked: boolean;
  /** #3145: the server said 409 `device_key_lineage_has_phone_key` — the panel
   *  turns to the two ways out (the Mac revokes the old key, or a new QR). */
  readonly lineageHasPhoneKey: boolean;
  constructor(
    message: string,
    options: {unlinked?: boolean; lineageHasPhoneKey?: boolean} = {},
  ) {
    super(message);
    this.name = 'EnrollError';
    this.unlinked = options.unlinked ?? false;
    this.lineageHasPhoneKey = options.lineageHasPhoneKey ?? false;
  }
}

function enrollFailure(error: unknown): EnrollError {
  if (error instanceof EnrollError) return error;
  if (error instanceof RebindUnavailableError) {
    return new EnrollError(
      '이 로그인으로는 키를 옮길 수 없어요. 로그아웃한 뒤 다시 로그인하세요.',
    );
  }
  if (error instanceof DeviceKeyRebindError) {
    return new EnrollError(
      '서버가 이 키를 이 로그인으로 옮기지 않았어요. 다시 시도하세요.',
    );
  }
  if (error instanceof DeviceKeyError) {
    switch (error.code) {
      case 'DEVICE_KEY_CANCELLED':
        return new EnrollError('Face ID를 취소해 다시 연결하지 않았어요.');
      case 'DEVICE_KEY_LOCKED_OUT':
        return new EnrollError(
          'Face ID가 잠겨 다시 연결하지 못했어요. 기기 암호로 잠금을 푼 뒤 다시 시도하세요.',
        );
      case 'DEVICE_KEY_PAYLOAD_REJECTED':
        // A native build from before #3103 has no rebind in its allow-list.
        return new EnrollError(
          '이 앱 버전은 키를 다시 연결할 수 없어요. 앱을 업데이트한 뒤 다시 시도하세요.',
        );
      case 'DEVICE_KEY_INVALIDATED':
        return new EnrollError(
          'Face ID 등록이 바뀌어 이 키를 더 쓸 수 없어요. 새 키로 다시 등록하세요.',
        );
      case 'DEVICE_KEY_MISCONFIGURED':
        return new EnrollError(
          '이 앱으로는 서명 키를 보관할 수 없어요. 팀 배포 앱에서 하세요.',
        );
      default:
        return new EnrollError('이 폰의 서명 키를 만들지 못했어요. 다시 시도하세요.');
    }
  }
  if (error instanceof ApiError) {
    if (error.code === DEVICE_KEY_REFUSAL.lineageEnded) {
      return new EnrollError(
        '이 로그인으로는 더 이상 키를 등록할 수 없어요. 다시 로그인하세요.',
      );
    }
    if (error.code === DEVICE_KEY_REFUSAL.signatureInvalid) {
      return new EnrollError(
        '서버가 이 폰의 서명을 받지 않았어요. 폰의 시계가 맞는지 확인하고 다시 시도하세요.',
      );
    }
    // #3127/#3145: this sign-in still holds a phone key.
    if (error.code === DEVICE_KEY_REFUSAL.lineageHasPhoneKey) {
      return new EnrollError(
        '이 연결에는 이미 폰 키가 있어요. 맥에서 이전 키를 끊거나 QR로 다시 연결하세요.',
        {lineageHasPhoneKey: true},
      );
    }
    // #3119 「QR 연결로만 등록」: a phone signed in by address.
    if (error.code === DEVICE_KEY_REFUSAL.requiresLinkedSession) {
      return new EnrollError(
        '이 폰으로 지시하려면 맥에서 QR로 한 번 연결하세요. 대화와 알림은 그대로 써요.',
        {unlinked: true},
      );
    }
    // #3127: this sign-in already holds a phone key (the old one is not
    // revoked yet). The Mac revokes it, or the phone links by QR again.
    if (error.code === DEVICE_KEY_REFUSAL.lineageHasPhoneKey) {
      return new EnrollError(
        '이 연결에는 이미 폰 키가 있어요. 맥에서 이전 키를 끊거나 QR로 다시 연결하세요.',
      );
    }
    if (error.code === DEVICE_KEY_REFUSAL.notFound) {
      return new EnrollError(
        '서버에 이 키가 더 이상 없어요. 다시 시도하면 새로 등록해요.',
      );
    }
    if (error.status === 403) {
      return new EnrollError('이 워크스페이스에서 키를 등록할 수 없어요.');
    }
  }
  return new EnrollError(
    '지시 기기로 등록하지 못했어요. 연결을 확인하고 다시 시도하세요.',
  );
}

/** Move this phone's live row on an ended sign-in onto this one (#3103). */
async function rebind(
  workspaceId: string,
  row: DeviceKey,
  publicKey: string,
): Promise<void> {
  await rebindPhoneKey({workspaceId, memberId: row.memberId, row, publicKey});
}

async function register(
  workspaceId: string,
  label: string,
  publicKey: string,
): Promise<void> {
  try {
    await registerPhoneDeviceKey(workspaceId, {publicKey, label});
  } catch (error) {
    // The key is ours, live, on an ended sign-in (the list was stale): move it.
    if (
      error instanceof ApiError &&
      error.code === DEVICE_KEY_REFUSAL.rebindRequired
    ) {
      const rows = await listDeviceKeys(workspaceId);
      const row = rowForPublicKey(rows, publicKey);
      if (row && keyNeedsRebind(row)) {
        await rebind(workspaceId, row, publicKey);
        return;
      }
    }
    // Already live — a retry after a lost response. The list tells the rest.
    if (
      error instanceof ApiError &&
      error.code === DEVICE_KEY_REFUSAL.alreadyRegistered
    ) {
      const rows = await listDeviceKeys(workspaceId);
      const row = rowForPublicKey(rows, publicKey);
      if (row && row.state !== 'revoked') return;
    }
    throw error;
  }
}

/**
 * Makes sure this phone's key exists and has a live row: creates one if there
 * is none, and (re-)registers a key the server has no live row for. Never
 * deletes: `invalidated` comes back as an outcome for the person to act on.
 */
export async function enrollDeviceKey(input: {
  workspaceId: string;
  label: string;
}): Promise<EnrollOutcome> {
  try {
    const local = await readLocalDeviceKey();
    let publicKey: string;
    switch (local.status) {
      case 'unsupported':
        return {kind: 'unsupported'};
      case 'invalidated':
        return {kind: 'invalidated'};
      case 'absent':
        publicKey = await createOrReuse();
        break;
      case 'biometryUnavailable':
      case 'ready':
        if (local.publicKey === null) {
          if (local.status === 'biometryUnavailable') return {kind: 'biometryOff'};
          throw new EnrollError('이 폰의 서명 키를 읽지 못했어요. 다시 시도하세요.');
        }
        publicKey = local.publicKey;
        break;
    }
    const rows = await listDeviceKeys(input.workspaceId);
    const row = rowForPublicKey(rows, publicKey);
    if (!row || row.state === 'revoked') {
      await register(input.workspaceId, input.label, publicKey);
    } else if (keyNeedsRebind(row)) {
      await rebind(input.workspaceId, row, publicKey);
    }
    return {kind: 'registered', publicKey};
  } catch (error) {
    if (
      error instanceof DeviceKeyError &&
      error.code === 'DEVICE_KEY_BIOMETRY_UNAVAILABLE'
    ) {
      return {kind: 'biometryOff'};
    }
    if (
      error instanceof DeviceKeyError &&
      (error.code === 'DEVICE_KEY_UNSUPPORTED' || error.code === 'DEVICE_KEY_NOT_LINKED')
    ) {
      return {kind: 'unsupported'};
    }
    throw enrollFailure(error);
  }
}

/** `create`, or — when another call made one between the status read and
 *  here (the native side serializes creates) — the key that now exists. */
async function createOrReuse(): Promise<string> {
  try {
    return (await createDeviceKey()).publicKey;
  } catch (error) {
    if (error instanceof DeviceKeyError && error.code === 'DEVICE_KEY_ALREADY_EXISTS') {
      const existing = await deviceKeyPublicKey();
      if (existing) return existing.publicKey;
    }
    throw error;
  }
}

/**
 * The person pressed 「새 키로 다시 등록」 on an invalidated key. Re-reads the
 * status first: only a key the enclave has PROVEN unusable is deleted
 * (`native.ts` `invalidated`), so a stale screen cannot delete a good key.
 *
 * #3145 (#3127): the enclave holds ONE key, so "register the new key, then
 * delete the old" cannot be done — the old key must go before a new one can
 * exist. What can be done is to not delete while the server would refuse the
 * replacement: the old key's row is looked up first, and while it still holds
 * this sign-in's place (the Mac has not revoked it) nothing is deleted and the
 * outcome is `replaceBlocked`. The 409 at registration (the row could not be
 * read, or another key took the place) leaves the NEW key here, unregistered,
 * and `enroll` retries the registration without deleting anything.
 */
export async function replaceInvalidatedKey(input: {
  workspaceId: string;
  label: string;
}): Promise<EnrollOutcome> {
  let status: DeviceKeyStatus;
  try {
    status = await deviceKeyStatus();
  } catch (error) {
    throw enrollFailure(error);
  }
  if (status !== 'invalidated') return enrollDeviceKey(input);
  try {
    const {publicKey} = await readLocalDeviceKey();
    if (publicKey !== null) {
      const rows = await listDeviceKeys(input.workspaceId);
      const old = rowForPublicKey(rows, publicKey);
      if (old && holdsThePlace(old)) return {kind: 'replaceBlocked'};
    }
    await deleteDeviceKey();
  } catch (error) {
    throw enrollFailure(error);
  }
  return enrollDeviceKey(input);
}

/**
 * The last sign-out: the server revokes this lineage's key (D-7); the enclave key
 * goes with it so the next sign-in — possibly someone else's — starts from a fresh
 * key the Mac approves anew. Fire and forget, like the rest of sign-out.
 */
export function forgetDeviceKeyOnSignOut(): void {
  deleteDeviceKey().catch(() => {
    // Not linked (simulator) or nothing to delete: the same end state.
  });
}
