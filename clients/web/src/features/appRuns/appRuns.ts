import { sendAppRuns } from "@momo/core/features/appRuns/api";
import {
  afterAnswer,
  mayResend,
  takeBatch,
  trimBatch,
  utcDay,
  type AppRunBatch,
  type AppRunLine,
} from "@momo/core/features/appRuns/model";
import { ACCOUNT_LEDGER_KEY } from "@momo/core/lib/accountSet";
import {
  accountOrigin,
  getAccountLedger,
  getPersistedSession,
  subscribeAccountAdded,
  subscribeAccountSwitch,
} from "@/lib/session";
import { desktopAppRuns, type DesktopAppRunLine } from "@/lib/tauri";

// =============================================================================
// 앱이 꺼진 횟수를 보내는 쪽 — 맥 앱 (#8174, ADR-0238 D3 · D4 · D5). 규칙은 코어(`features/appRuns/model`)가, 셈은 셸(`app_runs.rs`)이 한다.
//
// 셸에는 서버 주소 대신 서버마다 만든 무작위 열쇠만 준다. 같은 서버의 공간이 둘이어도 열쇠가 하나라 한 번만 간다. 그 서버의 계정이 하나도 남지
// 않게 로그아웃하면 그 몫과 열쇠를, 「끄기」면 모두 지운다. 그때 날아가던 요청은 멈추고, 늦게 온 답은 아무것도 되살리지 않는다.
//
// 브라우저로 연 웹과 개발용 빌드는 세지 않는다(`counts` 가 거짓): 카드도 설정 줄도 서지 않는다.
// =============================================================================

/** 앱이 한 번 앞에 올 때 보내는 묶음의 끝. 한 사람의 한 시간 몫이 12번이고 폰과 나눠 쓴다. */
const MOST_BATCHES = 5;
/** 언제 다시 오라는 말이 없으면 이만큼 쉰다. 맥은 창을 자주 오가서, 앞에 올 때마다 다시 보내면 한 시간 몫이 금방 닳는다. */
const RETRY_AFTER_MS = 30 * 60_000;

interface Server {
  /** 셸이 아는 이 서버의 이름. 끈 동안에는 없다. */
  readonly key?: string;
  /** 이 서버의 운영자에게 간다는 알림에 답한 멤버. */
  readonly told?: readonly string[];
}

// ---- 켜고 끄기 (이 맥마다) -----------------------------------------------------------

export interface AppRunsSwitch {
  readonly counts: boolean;
  readonly on: boolean;
}

let current: AppRunsSwitch = { counts: false, on: false };
let reading: Promise<void> | null = null;

const listeners = new Set<() => void>();
function notify(): void {
  for (const listener of [...listeners]) listener();
}
export function subscribeAppRuns(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function appRunsSwitch(): AppRunsSwitch {
  return current;
}

/** 셸이 적지 못하면 던지고, 스위치는 그대로다. */
export async function setAppRunsOn(on: boolean): Promise<void> {
  stop();
  await desktopAppRuns.setOn(on);
  current = { ...current, on };
  // 열쇠는 셈과 함께 버린다. 답은 남는다: 다시 켠 사람에게 같은 것을 또 묻지 않는다.
  if (!on) keep(Object.fromEntries(Object.entries(servers()).flatMap(([origin, { told }]) => (told ? [[origin, { told }]] : []))));
  tellShell();
  notify();
}

// ---- 어느 서버의 몫인가 ----------------------------------------------------------------

/** 서버 주소 → 그 서버. 계정이 떠났는데 셸이 아직 몫을 지우지 못한 열쇠는 주소를 떼고 제 이름으로 남는다(`sweep`). */
const STORED = "momo.web.appRuns.v1";
let known: Readonly<Record<string, Server>> | null = null;

function servers(): Readonly<Record<string, Server>> {
  if (known === null) {
    try {
      known = (JSON.parse(localStorage.getItem(STORED) ?? "{}") ?? {}) as Record<string, Server>;
    } catch {
      known = {};
    }
  }
  return known;
}

function keep(next: Readonly<Record<string, Server>>): void {
  known = next;
  try {
    localStorage.setItem(STORED, JSON.stringify(next));
  } catch {
    // 이 실행 동안만 기억한다. 다음에 켤 때 다시 알린다.
  }
}

function remember(more: Server): void {
  const origin = accountOrigin();
  if (origin !== null) keep({ ...servers(), [origin]: { ...servers()[origin], ...more } });
}

const here = (): Server => servers()[accountOrigin() ?? ""] ?? {};

/** 지금 로그인한 서버의 열쇠. 세는 동안에만 만든다. */
function keyHere(): string | null {
  if (!current.counts || !current.on || accountOrigin() === null) return null;
  if (here().key === undefined) remember({ key: crypto.randomUUID() });
  return here().key ?? null;
}

/** 로그인해 있는가. `null` 은 아직 모른다(되살리는 중) — 셸은 지난번 서버를 그대로 안다. */
let signedIn: boolean | null = null;

function tellShell(): void {
  if (!current.counts || !current.on || signedIn === null) return;
  void desktopAppRuns.openServer(signedIn ? keyHere() : null);
}

/**
 * 로그인 상태가 정해졌다. 이제부터 시작하는 한 번은 이 서버의 것이고, 로그인 전에 센 것도 여기로 온다. 로그인 화면이면 열린 서버가 없다 —
 * 만료로 나온 것이면 그 서버의 몫은 남아 다시 로그인할 때 간다.
 */
export function noteAppRunsSession(next: boolean): void {
  signedIn = next;
  if (!next) stop();
  if (reading !== null) {
    tellShell();
    return;
  }
  reading = desktopAppRuns.read().then((read) => {
    current = read;
    if (read.counts) sweep();
    tellShell();
    notify();
  });
}

/**
 * 계정 하나가 지워졌거나 다른 사람이 그 칸을 차지했다. 떠난 멤버의 답을 지우고, 그 서버에 남은 계정이 없으면 그 몫과 열쇠도 지운다.
 * 지우는 쪽은 여럿을 먼저 알리고 장부에는 나중에 적으므로, 그 일이 끝난 뒤의 장부를 본다. 장부가 없으면 남은 계정이 없는 것이고, 있는데
 * 읽지 못하면 누가 남았는지 모르니 아무것도 지우지 않는다.
 */
export function forgetSignedOutServers(): void {
  stop();
  queueMicrotask(() => {
    const all = Object.entries(servers());
    if (all.length === 0) return;
    const ledger = getAccountLedger();
    if (ledger === null && localStorage.getItem(ACCOUNT_LEDGER_KEY) !== null) return;
    const left = (ledger?.rows ?? []).filter((row) => !row.removing);
    keep(
      Object.fromEntries(
        all.flatMap(([origin, server]): [string, Server][] => {
          const members = left.filter((row) => row.origin === origin).map((row) => row.memberId);
          const { key, told = [] } = server;
          if (members.length > 0) return [[origin, { ...server, told: told.filter((member) => members.includes(member)) }]];
          return key === undefined ? [] : [[key, { key }]];
        })
      )
    );
    sweep();
    notify();
  });
}

/**
 * 주소를 뗀 열쇠의 몫을 셸에서 지운다. 셸이 적지 못했으면(앱의 다른 벌이 세는 중이거나 자료 폴더에 쓸 수 없다) 열쇠가 남아, 다음에 켤 때
 * 다시 지운다.
 */
function sweep(): void {
  for (const [name, { key }] of Object.entries(servers())) {
    if (key !== name) continue;
    void desktopAppRuns.forgetServer(key).then((gone) => {
      if (gone) keep(Object.fromEntries(Object.entries(servers()).filter(([other]) => other !== key)));
    });
  }
}

/** 받지 않는 서버다: 안 보낸 것을 버린다. */
export function dropAppRuns(): void {
  stop();
  const key = keyHere();
  if (key !== null) void desktopAppRuns.dropUnsent(key);
}

// ---- 알림에 답했나 (멤버마다) ----------------------------------------------------------

const told = (): readonly string[] => here().told ?? [];

/** 지금 로그인한 사람이 답했는가. 앞에 있던 사람의 답은 답이 아니다: 같은 서버여도 이 사람의 로그인으로 나간다. */
export function appRunsTold(): boolean {
  const me = getPersistedSession()?.member.id;
  return me !== undefined && told().includes(me);
}

export function markAppRunsTold(): void {
  const me = getPersistedSession()?.member.id;
  if (me !== undefined && !appRunsTold()) remember({ told: [...told(), me] });
  notify();
}

// 로그인한 채로 같은 서버의 공간을 하나 더 열면 멤버는 달라도 같은 사람이다. 이미 답했으면 또 묻지 않는다.
subscribeAccountAdded(() => {
  const rows = getAccountLedger()?.rows ?? [];
  if (rows.some((row) => row.origin === accountOrigin() && row.state === "ok" && !row.removing && told().includes(row.memberId))) {
    markAppRunsTold();
  }
});

// ---- 보내기 ---------------------------------------------------------------------------

/** 지금 보내는 차례. 동시에 하나다. */
let round: AbortController | null = null;
function stop(): void {
  round?.abort();
  round = null;
}
// 요청은 지금 계정의 로그인으로 나간다. 다른 계정으로 옮기면 앞 계정의 차례는 멈추고, 이제부터는 옮긴 계정의 서버 몫이다.
subscribeAccountSwitch(() => {
  stop();
  tellShell();
  notify();
});

const wide = (line: DesktopAppRunLine): AppRunLine => ({ ...line, surface: "macos" });
const narrow = ({ surface: _, ...line }: AppRunLine): DesktopAppRunLine => line;

/**
 * 끝난 몫을 보낸다. 한 묶음이 204를 받은 뒤에만 다음 묶음을 만든다. 보내도 되는지(켜짐 · 서버가 받음 · 사람이 답함)는 부르는 쪽이 본다.
 * 서버가 받지 않는다고 답하면(404) `false` 다.
 */
export async function sendUnsent(): Promise<boolean> {
  if (round !== null) return true;
  const mine = new AbortController();
  round = mine;
  try {
    for (let turn = 0; turn < MOST_BATCHES; turn += 1) {
      const batch = await nextBatch();
      if (batch === null || mine.signal.aborted) return true;
      const next = afterAnswer(await sendAppRuns(batch, mine.signal), Date.now());
      // 멈춘 차례의 묶음은 그대로 둔다: 같은 `batch` 로 다시 가거나, 멈춘 쪽이 이미 지웠다.
      if (mine.signal.aborted) return true;
      if (next.kind === "notTaken") return false;
      const [left, notBefore] =
        next.kind === "later" ? [batch.lines, next.notBefore ?? Date.now() + RETRY_AFTER_MS] : [[], null];
      await desktopAppRuns.keepPending(batch.batch, left.map(narrow), notBefore);
      // 버린 묶음 뒤에 바로 또 보내지 않는다. 거절된 것도 한 시간 몫에 든다.
      if (next.kind !== "counted") return true;
    }
    return true;
  } finally {
    if (round === mine) round = null;
  }
}

/** 이번에 보낼 묶음: 못 보낸 묶음이 있으면 그것(같은 `batch`), 없으면 새로 묶어 **적은 뒤에** 돌려준다. 보낼 것이 없거나 아직 기다릴 때면 null. */
async function nextBatch(): Promise<AppRunBatch | null> {
  const key = keyHere();
  const unsent = key === null ? null : await desktopAppRuns.unsent(key);
  if (key === null || unsent === null) return null;
  const today = utcDay(Date.now());
  if (unsent.pending !== null) {
    const { batch, lines, notBefore } = unsent.pending;
    const pending = { batch, lines: lines.map(wide) };
    const left = trimBatch(pending, today);
    if (left !== pending) await desktopAppRuns.keepPending(batch, (left?.lines ?? []).map(narrow), notBefore);
    if (left !== null) return mayResend(notBefore, Date.now()) ? left : null;
  }
  const made = takeBatch(unsent.lines.map(wide), today, crypto.randomUUID());
  return made !== null && (await desktopAppRuns.seal(key, made.batch, made.lines.map(narrow))) ? made : null;
}

/** 시험 이음새. */
export function resetAppRunsForTest(): void {
  stop();
  current = { counts: false, on: false };
  reading = null;
  known = null;
  signedIn = null;
  listeners.clear();
}
