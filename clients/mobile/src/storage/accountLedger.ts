import {
  FIRST_SLOT,
  dropRow,
  parseLedger,
  reconcileFirstSlot,
  rowOf,
  sameAccount,
  withRow,
  type AccountIdentity,
  type AccountLedger,
  type LedgerRow,
} from '@momo/core/lib/accountSet';

import {NON_SECRET_KEYS, nonSecretStore} from './kv';

// =============================================================================
// 계정 장부 (#4289, ADR-0227 D1 · D2): 이 폰의 칸 1~9 에 누가 들어 있는가. 비밀은 없다. 토큰은 칸마다 보안 저장소에 있다(`accountVault.ts`).
//
// 규칙은 모두 코어 `lib/accountSet` 의 것이고, 여기는 기기 저장소에 넣고 빼는 자리다. 이 앱은 자바스크립트가 하나라 메모리의 장부가 곧 참이다. 디스크에는
// 그 줄의 비밀이 정말 적힌 것을 본 뒤에 적는다(`holdLedger` → `sureOf`). 순서가 거꾸로면 그 사이에 앱이 꺼졌을 때 장부에는 있는데 서버 고정이 없어,
// 멀쩡한 로그인이 「다시 로그인」 이 된다.
// =============================================================================

/** 화면이 읽은 워크스페이스의 모습. 계정 목록에 그릴 사본이다. */
export interface AccountFace {
  readonly name: string;
  readonly slug: string | null;
  readonly iconUrl: string | null;
}

/** 코어의 줄에 자리가 없는 둘. 칸의 세대로 찾으므로 비웠다 다시 찬 칸이 앞 계정의 것을 물려받지 않는다. */
type Faces = Readonly<Record<string, Omit<AccountFace, 'name'>>>;

let ledger: AccountLedger | null = null;
let faces: Faces = {};
/** 이 폰에서 알림을 처음 등록한 계정(ADR-0227 D11): 그 줄의 세대. 그림의 사본처럼 코어의 줄에 자리가 없어 옆에 적는다. */
let bell: string | null = null;
let loaded = false;
/** 적힌 것이 있는데 이 판이 읽지 못한다. 반만 아는 장부로 무엇을 지울지 정하지 않고, 그 위에 덮어쓰지도 않는다. */
let foreign = false;
/** 지금은 읽지 못했다. 다음에 다시 읽는다. 그동안은 읽지 못하는 장부와 같이 다룬다. */
let unread = false;
/** 비밀이 적힌 것을 아직 보지 못한 줄의 세대. 이 줄들은 디스크에 없다. */
const unsure = new Set<string>();
/** 새 줄을 다 적을 때까지 디스크에는 그 칸에 적혀 있던 줄이 선다: 앞사람의 「지우는 중」 줄이거나, 돌아온 사람의 앞 줄이다(I-5). */
const covered = new Map<string, LedgerRow>();

function parseFaces(raw: string): Faces {
  const value = (JSON.parse(raw) as {faces?: unknown}).faces;
  if (typeof value !== 'object' || value === null) return {};
  const text = (field: unknown) => (typeof field === 'string' && field !== '' ? field : null);
  return Object.fromEntries(
    Object.entries(value).flatMap(([generation, face]) =>
      typeof face === 'object' && face !== null
        ? [[generation, {slug: text((face as Partial<AccountFace>).slug), iconUrl: text((face as Partial<AccountFace>).iconUrl)}]]
        : [],
    ),
  );
}

function load(): void {
  if (loaded) return;
  let raw: string | undefined;
  try {
    raw = nonSecretStore().getString(NON_SECRET_KEYS.accountLedger);
  } catch {
    foreign = unread = true;
    return;
  }
  loaded = true;
  foreign = unread = false;
  if (raw === undefined) return;
  try {
    ledger = parseLedger(raw);
    foreign = ledger === null;
    if (foreign) return;
    faces = parseFaces(raw);
    const {push} = JSON.parse(raw) as {push?: unknown};
    bell = typeof push === 'string' ? push : null;
  } catch {
    foreign = true;
  }
}

/** 지금 장부. 줄이 하나도 없으면 `null` 이다. */
export function accountLedger(): AccountLedger | null {
  load();
  return ledger;
}

export function ledgerIsForeign(): boolean {
  load();
  return foreign;
}

export function ledgerUnread(): boolean {
  load();
  return unread;
}

/** 장부가 디스크에 있는가. 읽지 못하면 있는 것으로 본다. */
export function ledgerOnDisk(): boolean {
  try {
    return nonSecretStore().getString(NON_SECRET_KEYS.accountLedger) !== undefined;
  } catch {
    return true;
  }
}

function keep(): boolean {
  if (foreign) return false;
  try {
    // 「지우는 중」 은 늘 적는다. 비밀을 보지 못한 줄이어도 그 칸에 무엇이 적히다 만 것인지 모른다.
    const rows = (ledger?.rows ?? []).flatMap(row => (unsure.has(row.generation) && !row.removing ? (covered.get(row.generation) ?? []) : row));
    if (ledger === null || rows.length === 0) {
      nonSecretStore().remove(NON_SECRET_KEYS.accountLedger);
      return nonSecretStore().getString(NON_SECRET_KEYS.accountLedger) === undefined;
    }
    // 나가는 사람과 로그인이 끝난 사람의 이름은 적지 않는다. 목록을 볼 계정이 하나도 없으면 어디였는지(이름 · 그림)도 적지 않는다: 로그인이 모두 끝난 폰에는 번호만 남는다(#4253).
    const signedIn = (row: LedgerRow) => row.state === 'ok' && !row.removing;
    const watched = rows.some(signedIn);
    const lines = rows.map(row => ({
      ...row,
      displayName: signedIn(row) ? row.displayName : undefined,
      workspaceName: row.removing || !watched ? undefined : row.workspaceName,
    }));
    const known = Object.entries(faces).filter(([generation]) => lines.some(line => line.generation === generation && line.workspaceName !== undefined));
    const raw = JSON.stringify({
      ...ledger,
      rows: lines,
      ...(known.length === 0 ? {} : {faces: Object.fromEntries(known)}),
      ...(rows.some(row => row.generation === bell) ? {push: bell} : {}),
    });
    nonSecretStore().set(NON_SECRET_KEYS.accountLedger, raw);
    return nonSecretStore().getString(NON_SECRET_KEYS.accountLedger) === raw;
  } catch {
    return false;
  }
}

/** 새 줄이 든 장부. `generation` 의 줄은 그 비밀이 적힌 것을 볼 때까지(`sureOf`) 메모리에만 있다. */
export function holdLedger(next: AccountLedger, generation: string): void {
  load();
  const seat = next.rows.find(row => row.generation === generation);
  const before = seat === undefined ? null : rowOf(ledger, seat.slot);
  const written = before === null ? undefined : before.removing || !unsure.has(before.generation) ? before : covered.get(before.generation);
  if (written !== undefined) covered.set(generation, written);
  loaded = true;
  ledger = next;
  unsure.add(generation);
}

/** 그 줄의 비밀이 적힌 것을 보았다: 이제 디스크에도 있다. */
export function sureOf(generation: string): boolean {
  if (!unsure.delete(generation)) return true;
  if (!keep()) {
    unsure.add(generation);
    return false;
  }
  covered.delete(generation);
  return true;
}

/** 비밀을 기다릴 것이 없는 바뀜: 지우는 중 · 로그인이 끝남 · 마지막에 보던 칸 · 이름의 사본. */
export function putLedger(next: AccountLedger | null): boolean {
  load();
  loaded = true;
  ledger = next === null || next.rows.length === 0 ? null : next;
  return keep();
}

/** 그 줄의 로그인이 끝났고, 그 사람의 것도 지웠다. 줄은 같은 사람을 기다리며 남지만 사람의 이름은 함께 나간다(#4253). */
export function restLine(slot: number): boolean {
  const row = rowOf(accountLedger(), slot);
  if (row === null) return true;
  return putLedger(withRow(ledger, {...row, state: 'reauth', displayName: undefined}));
}

/**
 * 알림 계정의 줄(ADR-0227 D11). 아직 아무도 등록하지 않았으면 `null` 이다. 로그인이 끝나 기다리는 줄도, 지우는 중인 줄도 아직 그 계정이다: 알림 확장과 잠금 화면에
 * 놓은 그 사람의 것을 지운 뒤에야(`freePush`) 자리가 빈다. 먼저 비면 다음 계정이 놓은 것을 그 지우기가 가져간다.
 */
export function pushHolder(): LedgerRow | null {
  return accountLedger()?.rows.find(row => row.generation === bell) ?? null;
}

/** 이 줄이 알림 계정이 된다. 먼저 된 계정이 있거나 그 줄이 그사이 나갔으면 아무 일도 없고 거짓이다. */
export function holdPush(generation: string): boolean {
  if (pushHolder() !== null || !ledger?.rows.some(row => row.generation === generation && !row.removing)) return false;
  bell = generation;
  putLedger({...ledger});
  return true;
}

/** 이 줄이 알림 계정인가. 장부에서 이미 빠진 줄에도 답한다. */
export function holdsPush(row: LedgerRow): boolean {
  load();
  return row.generation === bell;
}

/** 알림 계정이 이 폰에서 나갔다: 자리를 비운다. */
export function freePush(): void {
  load();
  bell = null;
  keep();
}

export function faceOf(row: LedgerRow): AccountFace {
  load();
  return {name: row.workspaceName ?? '', ...(faces[row.generation] ?? {slug: null, iconUrl: null})};
}

/** 사본을 그 줄에 적는다. 달라진 것이 없으면 쓰지 않고 거짓으로 답한다. */
export function copyFace(slot: number, workspaceId: string, {name, slug, iconUrl}: AccountFace): boolean {
  const row = rowOf(accountLedger(), slot);
  if (ledger === null || row === null || row.removing || row.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) return false;
  const before = faceOf(row);
  if (before.name === name && before.slug === slug && before.iconUrl === iconUrl) return false;
  faces = {...faces, [row.generation]: {slug, iconUrl}};
  putLedger(withRow(ledger, {...row, workspaceName: name}));
  return true;
}

interface Seated {
  /** 나가는 칸은 그 비밀이 다 지워질 때까지 「지우는 중」 으로 여기 남는다. */
  readonly ledger: AccountLedger;
  readonly row: LedgerRow;
  /** 이 칸에 있던 다른 계정. 그 사람의 것은 새 사람이 들어서기 전에 비워야 한다(I-5). */
  readonly replaced: LedgerRow | null;
  /** 함께 있을 수 없게 된 다른 칸: 같은 워크스페이스거나 다른 서버다(D1 · I-15). */
  readonly displaced: readonly LedgerRow[];
}

/** 방금 된 로그인이 칸에 앉는다. 같은 계정이 돌아온 것이면 세대가 그대로여서 그 계정의 것도 그대로다. */
export function seatSignIn(
  before: AccountLedger | null,
  slot: number,
  identity: AccountIdentity & {readonly base: string},
  displayName: string,
  fresh: {readonly generation: string; readonly nowMs: number},
): Seated {
  const previous = rowOf(before, slot);
  const returns = previous !== null && !previous.removing && sameAccount(previous, identity);
  // 이미 나가는 칸은 누구와 함께 있을 수 있는지를 정하지 않는다
  const staying = before === null ? null : {...before, rows: before.rows.filter(other => other.slot === slot || !other.removing)};
  let next: AccountLedger;
  if (slot === FIRST_SLOT) {
    next = reconcileFirstSlot(staying, {kind: 'present', identity}, fresh, false, true).ledger ?? staying!;
  } else {
    next = withRow(staying, {
      slot,
      generation: returns ? previous.generation : fresh.generation,
      ...identity,
      ...(returns && previous.workspaceName !== undefined ? {workspaceName: previous.workspaceName} : {}),
      addedAtMs: previous?.addedAtMs ?? fresh.nowMs,
      state: 'ok',
    });
    for (const other of next.rows) {
      const same = other.workspaceId.toLowerCase() === identity.workspaceId.toLowerCase();
      if (other.slot !== slot && (same || other.origin !== identity.origin)) next = dropRow(next, other.slot);
    }
  }
  const row: LedgerRow = {...rowOf(next, slot)!, base: identity.base, displayName};
  const leaving = (before?.rows ?? []).filter(other => rowOf(next, other.slot) === null);
  return {
    ledger: leaving.reduce<AccountLedger>((kept, other) => withRow(kept, {...other, removing: true}), {...withRow(next, row), lastSlot: slot}),
    row,
    replaced: previous === null || previous.removing || returns ? null : previous,
    displaced: leaving.filter(other => !other.removing),
  };
}

/** 시험 이음새: 앱을 껐다 켠 것처럼 메모리만 버린다. */
export function __resetAccountLedger(): void {
  ledger = null;
  faces = {};
  bell = null;
  loaded = false;
  foreign = unread = false;
  unsure.clear();
  covered.clear();
}
