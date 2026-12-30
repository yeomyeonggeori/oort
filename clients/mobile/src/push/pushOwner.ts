import {rotateAccountOutcome, type SignOutOutcome} from '@momo/core/lib/api';
import type {LedgerRow} from '@momo/core/lib/accountSet';
import {fetchWithDeadline} from '@momo/core/lib/http';
import {currentAccount} from '@momo/core/lib/sessionStamp';
import type {AccountPort} from '@momo/core/runtime/host';
import {useSyncExternalStore} from 'react';

import {bindSend} from '../session/boundSend';
import {pushHolder} from '../storage/accountLedger';
import {accountPort, givePushTo, openSlot, subscribeSession, usableRow} from '../storage/secureSession';
import {registerDevice, revokeOwnDevice} from './devices';
import type {NarrowTokenPost} from './narrowTokenPost';
import {isPushOptedOut, subscribePushOptOut} from './pushOptOut';

// =============================================================================
// 이 폰의 알림은 누구의 것인가 (#4289, ADR-0227 D11 의 사이 규칙).
//
// 서버는 폰 하나를 한 워크스페이스에만 등록해 준다(#4444). 그래서 로그인이 여럿이어도 알림은 **처음 등록한 계정**의 것만 오고, 다른 계정으로 바꿔도 그대로다. 그 계정이
// 이 폰에서 나가야 자리가 빈다. 로그인이 끝나 기다리는 동안에도 다른 계정이 대신 등록하지 않는다.
//
//   - 아직 정해지지 않았으면 지금 보고 있는 계정이 등록해 본다. 로그인이 하나면 늘 그 계정이다.
//   - 등록 · 끄기 · 알림 확장의 토큰 · 잠금 화면 승인의 토큰은 모두 알림 계정의 이름으로 간다. 그 계정을 보고 있지 않으면 보안 저장소에서 꺼내 한 번 돌려 쓴다: 두
//     토큰은 여섯 시간이라, 앱이 앞에 있는 동안 새로 받지 않으면 끊긴다.
//   - 받은 것은 놓기 직전에 그 계정이 아직 알림 계정인지 다시 본다(I-3).
//   - 로그인 화면에서 알림 계정을 같은 워크스페이스의 다른 멤버로 바꾸면(D1), 서버는 앞사람의 등록이 살아 있는 동안 새 사람의 것을 거절한다. 앞사람을 끝내는 일이 돌아온
//     뒤 한 번 더 등록하고, 그래도 안 되면 그렇다고 말한다(`usePushStuckNotice.ts`).
// =============================================================================

export interface PushOwner {
  readonly workspaceId: string;
  readonly memberId: string;
}

const sameMember = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** 알림 계정. 정해지지 않았거나 보고 있는 계정이 그 계정이면 `here` 그대로다. 바뀌면 다시 그린다. */
export function usePushOwner(here: PushOwner): PushOwner {
  const owner = (): PushOwner => {
    const holder = pushHolder();
    return holder === null || sameMember(holder.memberId, here.memberId) ? here : holder;
  };
  // 글자 둘로 나눠 읽는다: 같은 계정이면 같은 값이라 부르는 효과가 다시 돌지 않는다.
  const workspaceId = useSyncExternalStore(subscribeSession, () => owner().workspaceId);
  const memberId = useSyncExternalStore(subscribeSession, () => owner().memberId);
  return {workspaceId, memberId};
}

/** 다른 계정이 이 폰의 알림을 쥐고 있다: 이 계정이 나가도 알림 쪽은 건드리지 않는다. */
export function pushIsElsewhere(memberId: string): boolean {
  const holder = pushHolder();
  return holder !== null && !sameMember(holder.memberId, memberId);
}

/**
 * 이 계정의 화면이 내려간다. 알림 확장과 잠금 화면에 놓은 것을 그대로 두는가? 알림 계정이 로그인된 채 이 폰에 남을 때만이다: 다른 계정이 쥐고 있거나, 제가 쥔 채 다른
 * 계정으로 옮겨 가는 중(`moving`)이거나.
 */
export function pushStays(memberId: string, moving: boolean): boolean {
  return pushHolder()?.state === 'ok' && (moving || pushIsElsewhere(memberId));
}

// ---- 화면이 묻는 것 -------------------------------------------------------------------

/** iOS 가 이 폰의 알림을 막았다. 켤 때와 앞으로 돌아올 때마다 `PushProvider` 가 읽어 적는다. */
let blocked = false;
const listeners = new Set<() => void>();

export function notePushBlocked(next: boolean): void {
  if (next === blocked) return;
  blocked = next;
  for (const listener of [...listeners]) listener();
}

/**
 * 이 폰에 알림이 오는 계정. `null` 이면 화면은 알림에 대해 아무 말도 하지 않는다: 등록된 계정이 없거나(서버가 받아 주지 않은 것까지), 그 계정의 로그인이 끝났거나, 사람이나
 * iOS 가 껐다.
 */
export function ringingAccount(): LedgerRow | null {
  const holder = pushHolder();
  return holder === null || holder.removing || holder.state !== 'ok' || blocked || isPushOptedOut(holder.memberId) ? null : holder;
}

/** 위의 답이 바뀔 수 있는 때 가운데 세션의 것(`subscribeSession`)을 뺀 나머지. */
export function subscribeRinging(listener: () => void): () => void {
  listeners.add(listener);
  const stop = subscribePushOptOut(listener);
  return () => {
    listeners.delete(listener);
    stop();
  };
}

// ---- 알림 계정이던 사람이 바뀔 때 --------------------------------------------------------

/** 앞사람을 서버에서 끝내는 일. 끝내지 못했으면 다음 등록이 될 때까지 들고 있다. */
let leaving: Promise<SignOutOutcome> | null = null;
/** 앞사람의 등록이 서버에 남아, 새 사람의 등록이 거절되었다. */
let stuck = false;

function noteStuck(next: boolean): void {
  if (next === stuck) return;
  stuck = next;
  for (const listener of [...listeners]) listener();
}

/** 알림 계정을 바꾸려고 앞사람을 내보냈다. */
export function pushLeaves(server: Promise<SignOutOutcome>): void {
  leaving = server;
  void server.then(answer => {
    if (leaving === server && answer !== 'unconfirmed') leaving = null;
  });
}

export const pushIsStuck = (): boolean => stuck;
/** 사람이 그 말을 걷었다. */
export const clearPushStuck = (): void => noteStuck(false);

/** 시험 이음새: 앱을 껐다 켠 것처럼. */
export function __resetPushLeaving(): void {
  leaving = null;
  stuck = false;
}

// ---- 알림 계정의 이름으로 하는 일 --------------------------------------------------------

export interface PushHand {
  /** 그 계정이 지금도 이 폰에 로그인되어 있고 알림이 다른 계정의 것이 아닌가. 받은 것을 놓기 직전에 묻는다. */
  still(): boolean;
  /** 이 폰의 알림은 이제 이 계정의 것이다. 먼저 된 계정이 있거나 그사이 나갔으면 아무 일도 없다. */
  claim(): void;
  readonly post: NarrowTokenPost;
  /** 등록되면 알림 계정이 된다. */
  readonly register: typeof registerDevice;
  revoke(deviceId: string): ReturnType<typeof revokeOwnDevice>;
}

const ASLEEP = {kind: 'unreachable', reason: 'the account could not be woken'} as const;

/**
 * 부른 그 자리의 계정과 그 줄을 붙든다. 기다리는 사이 사람이 다른 계정으로 옮겨 가도 일은 이 계정의 것이고, 이 계정이 나갔거나 그 칸에 다른 계정이 들어왔으면 아무것도
 * 놓지 않는다.
 */
export function asPushOwner({workspaceId, memberId}: PushOwner): PushHand {
  const row = usableRow(workspaceId, memberId);
  const onScreen = currentAccount();
  const idle = !sameMember(onScreen.getPersistedSession()?.member.id ?? '', memberId);

  const still = (): boolean => usableRow(workspaceId, memberId)?.generation === row?.generation && !pushIsElsewhere(memberId);

  /** 쉬는 계정은 여기서 깨운다. 읽지 못했거나 서버에 닿지 못했으면 `null` 이고, 그 때문에 지우는 것은 없다. */
  async function awake(): Promise<AccountPort | null> {
    // 보고 있는 계정은 앱의 문이 이미 되살려 뒀다.
    if (!idle) return onScreen;
    if (row === undefined) return null;
    const account = accountPort(row.slot);
    if (account.getAccessToken() === null && (await openSlot(row.slot)) === 'ready' && account.getAccessToken() === null) {
      await rotateAccountOutcome(account);
    }
    return still() && account.getAccessToken() !== null ? account : null;
  }

  const claim = (): void => {
    if (row !== undefined) givePushTo(row.generation);
  };

  return {
    still,
    claim,
    async post(path) {
      try {
        const account = await awake();
        if (account === null || account.getAccessToken() === null) return null;
        const send = bindSend(account);
        const once = () => fetchWithDeadline(send.url(path), {method: 'POST', headers: new Headers(send.headers())});
        const answer = await once();
        // 보고 있는 계정은 다른 요청들이 토큰을 돌려 주고, 그때 다시 받으러 온다. 쉬는 계정은 돌려 줄 요청이 없다.
        return idle && answer.status === 401 && (await send.revive()) ? await once() : answer;
      } catch {
        return null;
      }
    },
    async register(input) {
      const account = await awake();
      if (account === null) return ASLEEP;
      const before = leaving;
      let outcome = await registerDevice({...input, account});
      if (outcome.kind === 'rejected' && before !== null) {
        const left = await before;
        if (!still()) return outcome;
        outcome = await registerDevice({...input, account});
        if (outcome.kind === 'rejected' && left === 'unconfirmed') noteStuck(true);
      }
      if (outcome.kind === 'registered') {
        leaving = null;
        noteStuck(false);
        claim();
      }
      return outcome;
    },
    async revoke(deviceId) {
      const account = await awake();
      return account === null ? ASLEEP : revokeOwnDevice(workspaceId, deviceId, account);
    },
  };
}
