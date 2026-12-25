import {sendAppRuns} from '@momo/core/features/appRuns/api';
import {afterAnswer, mayResend, takeBatch, trimBatch, utcDay, type AppRunBatch} from '@momo/core/features/appRuns/model';

import {NON_SECRET_KEYS, nonSecretStore} from '../../storage/kv';
import {getServerBase} from '../../storage/serverBase';
import {appRunsNative as native, keepPending, readUnsent, seal} from './native';

// =============================================================================
// 앱이 꺼진 횟수를 보내는 쪽 (#8174, ADR-0238 D3 · D4 · D5). 규칙은 코어(`features/appRuns/model`)가, 셈은 네이티브가 한다.
//
// 서버마다 짧은 무작위 열쇠 하나로 가른다. 같은 서버의 공간이 둘이어도 열쇠가 하나라 한 번만 간다. 로그아웃하면 그 서버의 몫과 열쇠를,
// 「끄기」면 모두 지운다. 그때 날아가던 요청은 멈추고, 늦게 온 답은 아무것도 되살리지 않는다.
// =============================================================================

/** 이 판이 세는가. 거짓이면 카드도 설정 줄도 서지 않는다. */
export const APP_RUNS_COUNTED = native !== null;

/** 앱이 한 번 앞에 올 때 보내는 묶음의 끝. 한 사람의 한 시간 몫이 12번이고 맥과 나눠 쓴다. */
const MOST_BATCHES = 5;

/** 지금 보내는 차례. 동시에 하나다. */
let round: AbortController | null = null;
function stop(): void {
  round?.abort();
  round = null;
}

// ---- 켜고 끄기 (기기마다) ---------------------------------------------------------

const listeners = new Set<() => void>();
export function subscribeAppRuns(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let on: boolean | null = null;
export function appRunsOn(): boolean {
  on ??= native?.isOn() ?? false;
  return on;
}

export function setAppRunsOn(next: boolean): void {
  if (native === null) return;
  stop();
  native.setOn(next);
  on = next;
  if (next) openAppRuns();
  else nonSecretStore().remove(NON_SECRET_KEYS.appRunsServers);
  for (const listener of [...listeners]) listener();
}

// ---- 어느 서버의 몫인가 --------------------------------------------------------------

type Slots = Readonly<Record<string, string>>;

/** 서버 주소 → 열쇠. 네이티브가 지우지 못한 열쇠는 주소를 떼고 제 이름으로 남는다(`forgetAppRuns`). */
function slots(): Slots {
  try {
    return JSON.parse(nonSecretStore().getString(NON_SECRET_KEYS.appRunsServers) ?? '{}') as Slots;
  } catch {
    return {};
  }
}
/** 폰의 저장 공간이 꽉 차면 MMKV 는 던진다. 셈을 못 하는 것이 로그인이나 로그아웃을 넘어뜨리면 안 된다. 거짓이면 적지 못했다. */
function keepSlots(next: Slots): boolean {
  try {
    const text = JSON.stringify(next);
    if (text !== (nonSecretStore().getString(NON_SECRET_KEYS.appRunsServers) ?? '{}')) nonSecretStore().set(NON_SECRET_KEYS.appRunsServers, text);
    return true;
  } catch {
    return false;
  }
}
/** `stays` 가 아닌 서버의 몫을 지운다. 네이티브가 적지 못한 것은 남아서 다음에 다시 지운다. */
function forgetBut(stays: (name: string, slot: string) => boolean): Slots {
  return Object.fromEntries(Object.entries(slots()).filter(([name, slot]) => stays(name, slot) || native?.forgetServer(slot) !== true));
}
function slotHere(): string | null {
  const base = getServerBase();
  return base === null ? null : slots()[base] ?? null;
}

/**
 * 로그인되어 있다: 이제부터 시작하는 한 번은 이 서버의 것이고, 로그인 전에 센 것도 여기로 온다. 만료된 채 떠나온 다른 서버의 몫과 주소는
 * 여기서 지운다(맥과 같다).
 */
export function openAppRuns(): void {
  const base = getServerBase();
  if (native === null || base === null || !appRunsOn()) return;
  const left = forgetBut(name => name === base);
  const slot = left[base] ?? crypto.randomUUID().slice(0, 8);
  // 새 열쇠를 적지 못했으면 열지 않는다. 아무도 모르는 열쇠로 센 것은 보낼 수도 지울 수도 없다.
  if (!keepSlots({...left, [base]: slot}) && left[base] === undefined) return;
  native.openServer(slot);
}

/** 로그인 화면이다. 만료로 나온 것이면 그 서버의 몫은 남아 같은 서버에 다시 로그인할 때 간다. */
export function closeAppRuns(): void {
  stop();
  if (native === null) return;
  native.closeServer();
  keepSlots(forgetBut((name, slot) => name !== slot));
}

/** 사람이 로그아웃했다: 그 서버의 몫을 지운다. 서버 주소가 바뀌기 전에 부른다. */
export function forgetAppRuns(): void {
  stop();
  const base = getServerBase();
  if (native === null || base === null) return;
  const {[base]: slot, ...left} = slots();
  if (slot === undefined) return;
  // 네이티브가 적지 못했으면 열쇠를 버리지 않는다. 주소만 떼어 두고, 앱을 다시 켜거나 로그인할 때 다시 지운다.
  keepSlots(native.forgetServer(slot) ? left : {...left, [slot]: slot});
}

/** 받지 않는 서버다: 안 보낸 것을 버린다. */
export function dropAppRuns(): void {
  stop();
  const slot = slotHere();
  if (slot !== null) native?.dropUnsent(slot);
}

// ---- 보내기 ---------------------------------------------------------------------------

/**
 * 끝난 몫을 보낸다. 한 묶음이 204를 받은 뒤에만 다음 묶음을 만든다. 보내도 되는지(켜짐 · 서버가 받음 · 사람이 답함)는 부르는 쪽이 본다.
 * 서버가 받지 않는다고 답하면(404) `false` 다.
 */
export async function sendUnsent(): Promise<boolean> {
  if (native === null || round !== null) return true;
  const mine = new AbortController();
  round = mine;
  try {
    for (let turn = 0; turn < MOST_BATCHES; turn += 1) {
      const slot = slotHere();
      const batch = slot === null ? null : nextBatch(slot);
      if (batch === null) return true;
      const next = afterAnswer(await sendAppRuns(batch, mine.signal), Date.now());
      if (next.kind === 'notTaken') return false;
      if (next.kind === 'later') {
        keepPending(native, batch.batch, batch.lines, next.notBefore);
        return true;
      }
      keepPending(native, batch.batch, [], null);
      // 버린 묶음 뒤에 바로 또 보내지 않는다. 거절된 것도 한 시간 몫에 든다.
      if (next.kind === 'refused') return true;
    }
    return true;
  } finally {
    if (round === mine) round = null;
  }
}

/** 이번에 보낼 묶음: 못 보낸 묶음이 있으면 그것(같은 `batch`), 없으면 새로 묶어 **적은 뒤에** 돌려준다. 보낼 것이 없거나 아직 기다릴 때면 null. */
function nextBatch(slot: string): AppRunBatch | null {
  if (native === null) return null;
  const unsent = readUnsent(native, slot);
  if (unsent === null) return null;
  const today = utcDay(Date.now());
  const {pending} = unsent;
  if (pending !== null) {
    const left = trimBatch(pending, today);
    if (left !== pending) keepPending(native, pending.batch, left?.lines ?? [], pending.notBefore);
    if (left !== null) return mayResend(pending.notBefore, Date.now()) ? left : null;
  }
  const made = takeBatch(unsent.lines, today, crypto.randomUUID());
  return made !== null && seal(native, slot, made) ? made : null;
}

/** 시험 이음새. */
export function resetAppRunsForTest(): void {
  stop();
  on = null;
  listeners.clear();
}
