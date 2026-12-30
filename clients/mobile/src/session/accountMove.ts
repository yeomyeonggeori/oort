import {admitAccountOrigin, FIRST_SLOT, freeSlot, originOfBase, placeAccount, rowOf, type LedgerRow} from '@momo/core/lib/accountSet';
import {adoptAuthenticated, ApiError, revokeIssuedPair, rotateAccountOutcome, type DeviceLinkRedeemResult, type LoginResponse} from '@momo/core/lib/api';
import {apiBase} from '@momo/core/runtime/host';
import type {QueryClient} from '@tanstack/react-query';
import {useEffect, useRef, useState, useSyncExternalStore} from 'react';

import {forgetAttachmentTrays} from '../features/attachments/draftStore';
import {askScope, forgetKeptAsks} from '../features/quickAsk/askBook';
import {createAccountClients} from '../query/accountClients';
import {accountLedger, freePush, holdsPush} from '../storage/accountLedger';
import {
  accountPort,
  accountRows,
  getCurrentSlot,
  goToSlot,
  hasPersistedSession,
  openSlot,
  subscribeAccountLeft,
  subscribeAccountMoved,
} from '../storage/secureSession';
import {forgetAccountMemory, forgetIdlePush, forgetScreenMemory} from './accountMemory';
import type {AccountFailure, Result} from './accounts';

// =============================================================================
// 계정 사이를 옮겨 간다 (#4289, ADR-0227 D4 · D7 · D8).
//
// 차례는 이렇다. 옮겨 갈 계정의 토큰을 되살린다 → 앞 화면을 내린다(그 화면의 실시간 연결 · 열린 시트 · 보던 자리가 함께 없어진다) → 떠 있던 읽기를 거둔다 → 그때 칸을
// 바꾼다 → 새 화면이 처음부터 선다. 토큰을 맨 먼저 되살리는 까닭: 서버를 기다리는 일은 그것뿐이라, 기다리는 동안 앞 화면이 그대로 서 있다. 안 되면 아무것도 바뀌지
// 않았고, 부른 화면이 그 자리에서 까닭을 말한다.
//
// 칸이 바뀌는 자리는 `goToSlot` 하나다. 세션 번호가 그 자리에서 함께 올라, 앞 계정으로 보낸 요청의 늦은 답이 새 계정의 것이 되지 않는다(I-3). 앞 계정이 보내던 글은
// 끊지 않는다: 제 계정의 토큰으로 끝까지 간다(I-2).
// =============================================================================

interface Stage {
  /**
   * 누군가의 화면이 선 칸을 떠날 때마다 하나씩 는다: 앱의 화면을 새로 세우는 열쇠다. 같은 칸의 로그인 · 로그아웃 · 만료로는 늘지 않는다. 로그인 화면에서
   * 칸이 바뀐 것으로도 늘지 않는다: 치던 글이 남아 있어야 하고, 실패했으면 그 말이 그 자리에 서야 한다.
   */
  readonly turn: number;
  /** 옮겨 가려는 칸. 그 계정의 토큰을 되살리는 동안이고, 앞 화면은 아직 그대로다. */
  readonly moving: number | null;
  /** 앞 화면을 내려 둔 사이: 누구의 화면도 서지 않는다. 기다리는 일이 없어 눈에 띄지 않는다. */
  readonly down: boolean;
}

let stage: Stage = {turn: 0, moving: null, down: false};
const listeners = new Set<() => void>();

function put(next: Partial<Stage>): void {
  stage = {...stage, ...next};
  for (const listener of listeners) listener();
}

export const accountStage = (): Stage => stage;

export function subscribeAccountStage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// 칸이 바뀐 그 자리에서, 새 화면이 서기 전에. 로그인 화면에서 바뀌었으면 비울 것이 없고(그 화면이 설 때 비웠다), 그 화면이 든 것은 이제 들어올 사람의 것이다.
// 그때도 알리기는 한다: 화면 캐시가 새 칸의 것으로 바뀌어야 한다.
subscribeAccountMoved(({signedIn}) => {
  if (signedIn) forgetScreenMemory();
  put({turn: signedIn ? stage.turn + 1 : stage.turn});
});
subscribeAccountLeft(({slot, row, how}) => {
  if (row === null) return;
  // 보고 있던 계정의 것은 그 화면이 내려가며 지운다(`PushProvider` · `SessionProvider`). 로그인이 끝났다는 말은 그 화면이 없을 때만 온다: 이미 내려갔거나, 앱을 켜며
  // 되살리지 못해 선 적이 없다.
  if (holdsPush(row) && (slot !== getCurrentSlot() || how === 'expired')) forgetIdlePush(row, how !== 'expired');
  if (how === 'expired') {
    // 로그인이 끝나기만 한 사람의 것은 다음 로그인을 기다린다. 첨부는 끝난 로그인으로 올린 것이라 남기지 않는다.
    forgetAttachmentTrays(row.workspaceId);
    return;
  }
  // 맡아 둔 「시키기」 의 말은 마지막 계정이어도 여기서 지운다: 로그인 화면에는 대신 지울 화면이 없다.
  forgetKeptAsks(askScope(row.workspaceId, row.memberId));
  if (accountRows().length > 0) forgetAccountMemory(row.workspaceId, row.memberId);
  // 지우기를 다 건 뒤다: 다음 계정이 놓는 것은 그 뒤에 선다.
  if (holdsPush(row)) freePush();
});

/** 앱의 뿌리가 몇 서 있는가. 없으면(화면 없는 시험) 내려갈 화면도 없다. */
let roots = 0;
/** 앞 화면이 뒷정리까지 마치고 내려가 있다. */
let cleared = false;
const waiting = new Set<() => void>();

function sayCleared(): void {
  for (const done of waiting) done();
  waiting.clear();
}

/** 앞 화면을 내리고, 그 화면의 뒷정리까지 끝난 뒤에 `work` 를 하고, 화면을 다시 세운다. */
async function whileDown<T>(work: () => T | Promise<T>): Promise<T> {
  const down = roots === 0 || cleared ? undefined : new Promise<void>(resolve => void waiting.add(resolve));
  put({down: true});
  await down;
  try {
    return await work();
  } finally {
    put({down: false});
  }
}

/** 앱의 뿌리(`App.tsx`)가 부르는 것 하나: 지금 칸의 캐시, 화면을 새로 세울 열쇠, 앞 화면을 내려 둔 사이인가. */
export function useAccountStage(): {readonly queryClient: QueryClient; readonly turn: number; readonly down: boolean} {
  const {turn, down} = useSyncExternalStore(subscribeAccountStage, accountStage);
  const [clients] = useState(createAccountClients);
  const slot = getCurrentSlot();
  const before = useRef(slot);
  useEffect(() => {
    roots += 1;
    const stop = subscribeAccountLeft(left => {
      // 보던 계정의 로그인이 끝난 것은 나간 것이 아니다: 같은 사람이 다시 로그인하면 보던 것이 그대로 있다.
      if (left.how === 'expired' && left.slot === getCurrentSlot()) return;
      clients.forget(left.slot);
      // Same-slot replacement changes the provider too, even without a move.
      if (left.slot === getCurrentSlot()) put({});
    });
    return () => {
      stop();
      roots -= 1;
      sayCleared();
    };
  }, [clients]);
  // 내려간 화면의 정리 효과는 모두 이 효과보다 먼저 돈다.
  useEffect(() => {
    if (!down) return undefined;
    void clients.of(getCurrentSlot()).cancelQueries();
    cleared = true;
    sayCleared();
    return () => {
      cleared = false;
    };
  }, [clients, down]);
  useEffect(() => {
    clients.keepOnly(slot, before.current);
    before.current = slot;
  }, [clients, slot]);
  return {queryClient: clients.of(slot), turn, down};
}

export function no(reason: AccountFailure, cause?: unknown): {readonly ok: false; readonly reason: AccountFailure; readonly cause?: unknown} {
  return cause === undefined ? {ok: false, reason} : {ok: false, reason, cause};
}

const DONE = {ok: true, value: undefined} as const;

let working = false;

/** 한 번에 하나. */
async function alone<R extends Result<unknown>>(work: () => Promise<R>): Promise<R | ReturnType<typeof no>> {
  if (working) return no('busy');
  working = true;
  try {
    return await work();
  } finally {
    working = false;
  }
}

async function move(slot: number): Promise<Result> {
  const row = rowOf(accountLedger(), slot);
  if (row === null || row.removing) return no('gone');
  if (row.state !== 'ok') return no('needsLogin');
  if (slot === getCurrentSlot() && hasPersistedSession()) return DONE;
  put({moving: slot});
  try {
    const opened = await openSlot(slot);
    if (opened === 'locked') return no('locked');
    const account = accountPort(slot);
    if (opened === 'ready' && account.getAccessToken() === null) {
      const outcome = await rotateAccountOutcome(account);
      if (outcome === 'unreachable' && stillHere(row)) return no('unreachable');
    }
    // 되살리는 동안에도 앞 화면은 눌린다: 그사이 그 계정이 이 폰에서 나갔을 수 있다.
    if (!stillHere(row)) return no('gone');
    if (account.getAccessToken() === null) return no('needsLogin');
    if (slot === getCurrentSlot()) return DONE;
    return await whileDown(() => {
      if (!stillHere(row)) return no('gone');
      goToSlot(slot);
      return DONE;
    });
  } finally {
    put({moving: null});
  }
}

/** 기다리는 사이 나가지도 바뀌지도 않은 줄인가. */
function stillHere({slot, generation}: LedgerRow): boolean {
  const now = rowOf(accountLedger(), slot);
  return now !== null && !now.removing && now.generation === generation;
}

export const moveTo = (slot: number): Promise<Result> => alone(() => move(slot));

/** 보던 계정이 나갔다: 이 폰에 남은 계정으로, 없으면 로그인 화면으로 간다. 로그인 화면은 첫 칸의 것이다. */
export async function moveOn(): Promise<void> {
  const from = getCurrentSlot();
  const left = accountRows().filter(row => row.state === 'ok');
  if (left.length === 0) return goToSlot(FIRST_SLOT);
  // 그 사람의 로그인은 이미 지워졌지만, 서 있던 것은 그 사람의 화면이다.
  forgetScreenMemory();
  await whileDown(async () => {
    for (const {slot} of left) {
      const opened = await openSlot(slot);
      // 나가기 전에 고른 계정으로 그사이 옮겨 갔다.
      if (getCurrentSlot() !== from) return;
      if (opened === 'ready') return goToSlot(slot);
    }
    goToSlot(FIRST_SLOT);
  });
}

/** 빈 칸이 있다. */
export const roomForAccount = (): boolean => freeSlot(accountLedger()) !== null;

/** 로그인을 기다리는 줄도 자리로 친다: 그 사람이면 제 칸으로 돌아온다. 누가 들어오는지는 로그인한 뒤에야 안다. */
const roomToReturn = (): boolean => roomForAccount() || accountRows().some(row => row.state === 'reauth');

/**
 * 이미 든 워크스페이스에 다른 멤버로 받은 로그인(D1). 사람이 고를 때까지 두 계정 모두 그대로다. 둘 가운데 하나는 꼭 부른다.
 */
export interface Newcomer {
  /** 새로 들어올 사람의 이름. */
  readonly name: string;
  /** 두 사람이 함께 든 워크스페이스. */
  readonly workspaceId: string;
  /** 「바꾸기」: 먼저 든 계정을 서버에서도 끝내고, 그 칸에 새 사람이 든다. */
  readonly takeOver: () => Promise<Result>;
  /** 「그만두기」: 방금 받은 로그인을 서버에서 끝낸다. `takeOver` 를 부른 뒤에는 아무 일도 하지 않고, 이것을 부른 뒤의 `takeOver` 는 거절된다. */
  readonly giveUp: () => void;
}

type Seated = Result<{readonly slot: number; readonly existing: boolean}> | (ReturnType<typeof no> & {readonly newcomer: Newcomer});

/** 먼저 든 계정을 이 폰에서 뺀다. 서버에 알리는 일은 뒤에 끝난다. */
type LetGo = (row: LedgerRow) => void;

/**
 * 로그인을 받아도 되는 서버인가. 되면 그 주소, 아니면 까닭이다. 아무것도 보내기 전에 부른다(I-15).
 *
 * `server` 는 링크 · QR · 사람이 말한 주소다. 지금 서버와 견주기만 하고, 요청은 늘 지금 주소로 간다.
 */
function admitServer(server: string | undefined, room: () => boolean): Result<string> {
  const base = apiBase();
  const origin = originOfBase(base);
  if (origin === null || (server !== undefined && originOfBase(server) !== origin)) return no('otherServer');
  try {
    // 나가는 중인 칸은 함께 쓸 계정이 아니다.
    const ledger = accountLedger();
    admitAccountOrigin(ledger && {...ledger, rows: [...accountRows()]}, base);
  } catch {
    return no('otherServer');
  }
  return room() ? {ok: true, value: base} : no('full');
}

/**
 * 문을 지나 로그인 하나를 받아 온다. 묻기부터 넣기까지 한 번에 하나다: 답을 기다리는 동안 목록은 「바꾸는 중」 이라고 답한다. 그러지 않으면 늦은 답이, 그사이 다른
 * 계정으로 간 사람의 화면을 바꾼다.
 */
function receive<T, R extends Result<unknown>>(
  server: string | undefined,
  room: () => boolean,
  ask: (base: string) => Promise<T>,
  take: (got: T, base: string) => Promise<R>,
): Promise<R | ReturnType<typeof no>> {
  return alone<R | ReturnType<typeof no>>(async () => {
    const door = admitServer(server, room);
    if (!door.ok) return no(door.reason);
    let got: T;
    try {
      got = await ask(door.value);
    } catch (cause) {
      return no(cause instanceof ApiError ? 'refused' : 'unreachable', cause);
    }
    return take(got, door.value);
  });
}

/**
 * 로그인 하나를 더 받아 제 칸에 넣고 그 계정으로 간다. 받는 동안 지금 계정은 한 글자도 바뀌지 않고, 안 되면 아무 자국도 남지 않는다(I-8).
 *
 * `server` 는 링크나 QR 이 말한 주소다. 지금 서버가 아니면 비밀번호도 초대 코드도 나가지 않는다(I-15). `issue` 는 그다음에야 불린다.
 *
 * `letGo` 는 로그인 화면만 준다. 이미 든 워크스페이스에 다른 멤버로 들어오면 거절하는 대신 `newcomer` 로 묻게 한다.
 *
 * `room` 은 묻기 전에 자리를 보는 눈이다. 초대는 보내면 쓰이므로 정말 빈 칸이 있을 때만 보낸다(`roomForAccount`).
 */
export const addAccount = (
  server: string | undefined,
  issue: (base: string) => Promise<LoginResponse>,
  letGo?: LetGo,
  room: () => boolean = roomToReturn,
): Promise<Seated> => receive(server, room, issue, (response, base) => seat(response, base, letGo));

/** 기기 연결 하나. 확인 번호를 기다려야 하는 것은 넣지 않고 `held` 로 돌려준다. */
export const addLinked = (
  server: string,
  exchange: (base: string) => Promise<DeviceLinkRedeemResult>,
  letGo: LetGo,
): Promise<Seated | {readonly ok: true; readonly value: undefined; readonly held: DeviceLinkRedeemResult}> =>
  receive(server, roomToReturn, exchange, async held =>
    held.pendingSas ? {ok: true, value: undefined, held} : seat(held.session, held.server, letGo),
  );

/** 먼저 받아 둔 로그인을 제 칸에 넣는다: 기기 연결은 받은 뒤에도 확인 번호를 기다린다. 안 되면 그 로그인을 서버에서 끝낸다. */
export async function seatIssued(response: LoginResponse, base: string, letGo: LetGo): Promise<Seated> {
  const seated = await alone(() => seat(response, base, letGo));
  if (!seated.ok && seated.reason === 'busy') void revokeIssuedPair(response, base);
  return seated;
}

async function seat(response: LoginResponse, base: string, letGo?: LetGo, agreed = false): Promise<Seated> {
  const {id: memberId, workspaceId} = response.member;
  const place = placeAccount(accountLedger(), {origin: originOfBase(base)!, base, workspaceId, memberId});
  if (place.kind === 'full' || (place.kind === 'replace' && letGo === undefined)) {
    void revokeIssuedPair(response, base);
    return no(place.kind === 'full' ? 'full' : 'samePlace');
  }
  const {slot} = place;
  const existing = place.kind === 'existing';
  let before: LedgerRow | null = null;
  if (place.kind === 'replace') {
    if (!agreed) return {...no('samePlace'), newcomer: newcomerOf(response, base, letGo!)};
    before = rowOf(accountLedger(), slot)!;
    // 그 칸의 토큰부터 꺼낸다: 서버에서도 끝내려면 있어야 하고, 새 사람이 든 뒤에 꺼내 오면 그 사람의 것과 섞인다.
    const opened = await openSlot(slot);
    // 묻고 꺼내는 사이 그 줄이 나갔으면 자리를 다시 고른다.
    if (!stillHere(before)) return seat(response, base, letGo, agreed);
    if (opened === 'locked') {
      void revokeIssuedPair(response, base);
      return no('locked');
    }
  }
  if (existing) {
    // 이미 든 로그인이 살아 있으면 그것을 쓰고, 방금 받은 것은 그 서버에서 끝낸다. 끝난 로그인이면 방금 받은 것이 그 칸을 되살린다.
    const moved = await move(slot);
    if (moved.ok || moved.reason !== 'needsLogin') {
      void revokeIssuedPair(response, base);
      return moved.ok ? {ok: true, value: {slot, existing}} : moved;
    }
  }
  return whileDown(() => {
    const from = getCurrentSlot();
    try {
      if (before !== null) letGo!(before);
      goToSlot(slot);
      adoptAuthenticated(response, base);
      return {ok: true, value: {slot, existing}};
    } catch (cause) {
      goToSlot(from);
      return no('unreachable', cause);
    }
  });
}

function newcomerOf(response: LoginResponse, base: string, letGo: LetGo): Newcomer {
  let undecided = true;
  return {
    name: response.member.displayName,
    workspaceId: response.member.workspaceId,
    async takeOver() {
      // 그만둔 로그인은 서버에서 이미 끝났다. 그것으로 바꾸면 먼저 든 사람만 잃는다.
      if (!undecided) return no('gone');
      undecided = false;
      const seated = await alone(() => seat(response, base, letGo, true));
      if (seated.ok) return DONE;
      // 다른 일이 도는 중이라 시작하지 못했다: 아직 고를 수 있다.
      if (seated.reason === 'busy') undecided = true;
      return seated;
    },
    giveUp() {
      if (!undecided) return;
      undecided = false;
      void revokeIssuedPair(response, base);
    },
  };
}

/** 시험 이음새: 앱을 껐다 켠 것처럼. */
export function __resetAccountStage(): void {
  stage = {turn: 0, moving: null, down: false};
  working = false;
  cleared = false;
  waiting.clear();
}
