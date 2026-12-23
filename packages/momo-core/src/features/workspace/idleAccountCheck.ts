import type { AccountPort } from "../../runtime/host";
import { AccountOriginRefused, type AccountLedger, type LedgerRow } from "../../lib/accountSet";
import { readStatesFromWire, rotateAccountOutcome, type ReadState, type RefreshOutcome } from "../../lib/api";
import { REQUEST_TIMEOUT_MS } from "../../lib/http";
import {
  AUTHED_REDIRECT,
  assertOwnOrigin,
  bearerHeaders,
  bindingOfAccount,
  credentialUrl,
  isRedirectAnswer,
} from "../../lib/requestBinding";
import { tokenExpiresAtMs } from "../../lib/tokenLifetime";
import { needsMe } from "../inbox/needsMe";
import { parseInboxPage } from "../inbox/serverInbox";
import { composedUnreadCount } from "../readState/model";

// =============================================================================
// 쉬고 있는 워크스페이스의 안 읽은 수 확인기 (ADR-0227 D10 · O-7 · 닫힌 목록, #6829).
//
// 이 기기가 쥔 계정 가운데 지금 보고 있지 않은 칸마다, 그 칸의 자격으로 지금 있는 읽기 길 둘
// (읽음 상태 · 받은함)을 조용히 읽어 「나에게 필요한 수」와 「안 읽은 글이 있는지」를 만든다.
// 화면은 그리지 않는다 — 타일의 배지는 다음 칸(마5-2)이 이 상태를 읽어 그린다.
//
// 지키는 것:
//   - 네 상태(모름 · 불러오는 중 · 준비됨 · 오류). 수는 「준비됨」에만 있다(I-13).
//   - 앱이 앞에 있을 때만 묻는다. 뒤에 있으면 요청 0건, 예약도 0건.
//   - 칸마다 IDLE_CHECK_INTERVAL_MS(60초)에 한 번보다 자주 묻지 않는다. 무엇이 확인을 깨웠든
//     (주기 · 앞으로 돌아옴 · 장부 바뀜) 칸마다 마지막 시작 시각과 연결 실패 뒤 대기 시간을 지킨다.
//   - 쉬는 칸으로 나가는 요청은 GET 둘과, 접근 토큰이 죽었을 때의 자격 갱신뿐이다. 갱신은 그 칸의
//     포트로 코어의 단일 비행 · 호스트 잠금을 지나고(`rotateAccountOutcome`), 성공한 갱신에만 15분 간격을
//     적용한다. 읽기의 401은 갱신을 부르지 않는다.
//   - 쉬는 칸의 자격은 장부의 그 칸 origin으로만. 포트의 고정이 없거나 장부와 다르면 갱신 · 읽기
//     모두 네트워크 전에 거절한다(I-1).
//   - 갱신이 거절된 칸만 「다시 로그인 필요」(그 포트의 `markAuthExpired` — 호스트가 장부에 적는다)이고
//     그 칸에는 다시 묻지 않는다. 읽기의 401 · 403 · 5xx · 시간 초과는 상태 「오류」일 뿐이다(D7).
//   - 답은 그 칸이 여전히 쉬는 칸이고 같은 세대 · 같은 회차일 때만 적는다(I-3). 확인하던 칸으로
//     전환하거나 칸을 지우면 그 확인은 버려지고 상태도 사라진다.
//
// 이 파일은 프레임워크를 모른다. 호스트가 `IdleCheckHost`(장부 · 지금 칸 · 칸의 포트 · 앞/뒤)를 넘긴다.
// =============================================================================

/** 칸마다 확인 사이의 최소 간격(ADR-0227 O-7: 60초). 0 이하이면 확인을 끈다 — 상태는 「모름」으로 남는다. */
export const IDLE_CHECK_INTERVAL_MS = 60_000;

/** 칸마다 성공한 자격 갱신 사이의 최소 간격 = 접근 토큰의 수명(ADR-0227 D10: 15분). */
export const IDLE_ROTATION_MIN_GAP_MS = 15 * 60_000;

/** 첫 연결 실패는 한 주기, 서버 오류는 두 주기부터 시작한다. */
const IDLE_ROTATION_BACKOFF_MS = IDLE_CHECK_INTERVAL_MS;
const IDLE_SERVER_BACKOFF_MS = 2 * IDLE_CHECK_INTERVAL_MS;
const IDLE_MAX_BACKOFF_MS = IDLE_ROTATION_MIN_GAP_MS;

/**
 * 쉬는 칸들의 자격 갱신을 모두 합쳐 60초에 이만큼까지만 시작한다. 쉬는 칸은 N − 1개이고 칸마다 60초에
 * 읽기 둘이므로, 갱신 둘을 더해도 분당 요청 수가 2(N − 1) + 2 = 2N을 넘지 않는다(ADR-0227 D10).
 * 차례를 기다리는 칸은 읽기도 미룬다.
 */
export const IDLE_ROTATIONS_PER_WINDOW = 2;

/** 접근 토큰이 이만큼도 남지 않았으면 죽은 것으로 본다(읽기 하나의 시간 상한과 같다). */
const TOKEN_MARGIN_MS = REQUEST_TIMEOUT_MS;

// ---- 모형 -------------------------------------------------------------------

export interface IdleCounts {
  /**
   * 나에게 필요한 수. 지금 사이드바의 「나에게 필요한 일」(`needsMe`)과 같은 함수로 센다 — 쉬는 칸에서
   * 볼 수 있는 출처는 읽음 상태의 멘션 합뿐이라(승인 · 이 기기의 칸은 닫힌 목록 밖) 그 둘은 0이다.
   */
  readonly needsMe: number;
  /** 안 읽은 글이 있는가: `composedUnreadCount`(사이드바와 같은 계산)가 0보다 큰 채널이 하나라도. */
  readonly hasUnread: boolean;
  /** 받은함의 안 읽은 수(서버가 센 값, 상한 1000). 알약에 무엇을 쓸지는 그리는 칸이 정한다. */
  readonly inboxUnread: number;
}

/** 확인하지 못한 까닭. 화면의 낭독 이름이 「오류」를 말할 때 쓴다(I-13). */
export type IdleCheckFailure =
  | "origin" // 칸의 고정이 없거나 장부와 다르다 — 아무것도 보내지 않았다
  | "signed-out" // 자격 갱신이 거절됐다 — 그 칸은 「다시 로그인 필요」
  | "expired" // 접근 토큰이 죽었는데 15분 안에 이미 한 번 돌렸다 — 묻지 않았다
  | "unauthorized" // 읽기의 401
  | "forbidden" // 읽기의 403
  | "absent" // 받은함 길이 없는 옛 서버(404)
  | "refused" // 그 밖의 4xx
  | "server" // 5xx 또는 갱신의 429
  | "timeout"
  | "network"
  | "shape"; // 답의 모양을 읽지 못했다

/**
 * 칸 하나의 확인 상태. **수는 `ready`에만 있다**: 모름 · 불러오는 중 · 오류에서 「0」이나 「읽을 것 없음」을
 * 꺼낼 길이 타입으로 없다.
 */
export type IdleCheckState =
  | { readonly kind: "unknown" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly counts: IdleCounts; readonly checkedAtMs: number }
  | { readonly kind: "error"; readonly reason: IdleCheckFailure };

export const IDLE_UNKNOWN: IdleCheckState = { kind: "unknown" };

/** 준비된 수, 아니면 null(0이 아니다). */
export function idleCounts(state: IdleCheckState): IdleCounts | null {
  return state.kind === "ready" ? state.counts : null;
}

/** 두 읽기의 답에서 수를 만든다. 지금 사이드바와 같은 함수만 쓴다. */
export function readIdleCounts(readStates: readonly ReadState[], inboxUnread: number): IdleCounts {
  let mentions = 0;
  let hasUnread = false;
  for (const row of readStates) {
    mentions += Number.isFinite(row.mentionCount) && row.mentionCount > 0 ? row.mentionCount : 0;
    if (composedUnreadCount(row) > 0) hasUnread = true;
  }
  return {
    needsMe: needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: mentions }).total,
    hasUnread,
    inboxUnread: Number.isFinite(inboxUnread) && inboxUnread > 0 ? Math.floor(inboxUnread) : 0,
  };
}

// ---- 닫힌 목록 ------------------------------------------------------------------

/**
 * 쉬는 칸에 보내는 읽기의 닫힌 목록(ADR-0227 닫힌 목록 「앱(쉬는 계정 확인)」). 자격 갱신
 * (`POST /v1/auth/refresh`)은 코어의 회전이 보낸다. 이 파일은 이 둘 밖의 요청을 만들지 않는다.
 */
export const IDLE_CHECK_READS: readonly { readonly method: "GET"; readonly path: RegExp }[] = [
  { method: "GET", path: /^\/v1\/workspaces\/[^/?#]+\/read-state$/ },
  { method: "GET", path: /^\/v1\/workspaces\/[^/?#]+\/inbox\?limit=1$/ },
];

function readPaths(workspaceId: string): { readState: string; inbox: string } {
  const ws = encodeURIComponent(workspaceId);
  return { readState: `/v1/workspaces/${ws}/read-state`, inbox: `/v1/workspaces/${ws}/inbox?limit=1` };
}

function assertClosedRead(path: string): void {
  if (!IDLE_CHECK_READS.some((read) => read.path.test(path))) throw new Error("idle_check_read_not_listed");
}

// ---- 호스트 · 의존 ---------------------------------------------------------------

/** 창 · 앱이 앞에 있는지. 웹 · 데스크탑은 탭이 보이고 창에 초점이 있을 때, 폰은 앞 화면일 때. */
export interface IdleForegroundPort {
  isForeground(): boolean;
  /** 앞뒤가 바뀔 때마다 부른다. 돌려주는 함수가 구독 해제다. */
  subscribe(onChange: (foreground: boolean) => void): () => void;
}

export interface IdleCheckHost {
  /** 지금 저장된 장부. */
  ledger(): AccountLedger | null;
  /** 이 맥락이 보고 있는 칸. */
  currentSlot(): number;
  /** 칸의 포트(칸마다 같은 객체 — 코어가 그 칸의 회전을 그 객체로 묶는다). */
  accountOf(slot: number): AccountPort;
  foreground: IdleForegroundPort;
}

export interface IdleCheckDeps {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** 읽기 둘을 보낸다. 기본은 전역 `fetch`. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** 그 칸의 자격 갱신. 기본은 코어의 회전(`rotateAccountOutcome`). */
  rotate(account: AccountPort, onServerFailure?: (waitMs: number) => void): Promise<RefreshOutcome>;
}

const defaultDeps: IdleCheckDeps = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  fetch: (url, init) => fetch(url, init),
  rotate: rotateAccountOutcome,
};

// ---- 실행기 -------------------------------------------------------------------

export interface IdleAccountChecker {
  /** 앞/뒤 구독을 걸고 확인을 시작한다. 두 번 불러도 하나다. */
  start(): void;
  /** 예약 · 떠 있는 읽기를 모두 끊고 상태를 비운다. */
  stop(): void;
  /** 장부나 지금 칸이 바뀌었다. 지워진 칸 · 지금 칸이 된 칸의 상태와 확인을 버리고, 새 칸을 예약한다. */
  sync(): void;
  /** 칸의 상태. 확인하지 않는 칸(지금 칸 · 없는 칸 · 끊긴 칸)은 「모름」. */
  stateOf(slot: number): IdleCheckState;
  /** 상태가 바뀔 때마다 부른다. 돌려주는 함수가 구독 해제다. */
  subscribe(listener: () => void): () => void;
}

interface SlotTiming {
  generation: string;
  /** 마지막 확인을 시작한 시각. 칸이 지금 칸이 됐다 돌아와도 남는다. */
  lastStartAt: number | null;
  /** 마지막으로 성공한 자격 갱신을 시작한 시각. */
  lastRotationAt: number | null;
  lastAttemptAt?: number;
  backoffMs?: number;
  retryAt?: number;
  /** 갱신이 거절됐거나 내밀 토큰이 없다: 다시 로그인하기 전까지 묻지 않는다. */
  stopped: boolean;
}

interface SlotEntry {
  generation: string;
  state: IdleCheckState;
  /** 회차. 오른 뒤에 온 답은 버린다. */
  run: number;
  inFlight: boolean;
  controller: AbortController | null;
}

class ReadFailure extends Error {
  constructor(readonly reason: IdleCheckFailure) {
    super(reason);
    this.name = "ReadFailure";
  }
}

function failureOfStatus(status: number): IdleCheckFailure {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "absent";
  if (status >= 500) return "server";
  return "refused";
}

/** 칸의 메모리에 있는 접근 토큰. 읽는 자리는 여기 하나다(`credentialReadSites` 표). */
function accessTokenOf(account: AccountPort): string | null {
  return account.getAccessToken();
}

/**
 * 그 칸의 접근 토큰이 이번 확인에 쓸 만큼 살아 있지 않다 — 확인하려면 갱신이 먼저다. 토큰에서 만료를
 * 읽지 못하면 이 확인기가 마지막으로 돌린 때부터 수명(15분) 동안 산 것으로 본다.
 */
function needsRotation(token: string | null, now: number, lastRotationAt: number | null): boolean {
  if (!token) return true;
  const expiresAt = tokenExpiresAtMs(token);
  if (expiresAt === null) return lastRotationAt === null || now - lastRotationAt >= IDLE_ROTATION_MIN_GAP_MS;
  return expiresAt - now <= TOKEN_MARGIN_MS;
}

function eligible(row: LedgerRow, current: number): boolean {
  return row.slot !== current && row.state === "ok" && !row.removing;
}

export function createIdleAccountChecker(host: IdleCheckHost, deps: Partial<IdleCheckDeps> = {}): IdleAccountChecker {
  const d: IdleCheckDeps = { ...defaultDeps, ...deps };
  const entries = new Map<number, SlotEntry>();
  const timings = new Map<number, SlotTiming>();
  const listeners = new Set<() => void>();
  let running = false;
  let timer: unknown = null;
  let unsubscribe: (() => void) | null = null;
  /** 쉬는 칸들의 자격 갱신을 시작한 시각들(지난 60초만 남긴다). */
  let rotationStarts: number[] = [];

  const rotationsInWindow = (now: number): number[] => {
    rotationStarts = rotationStarts.filter((at) => now - at < IDLE_CHECK_INTERVAL_MS);
    return rotationStarts;
  };

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // 듣는 쪽의 오류가 확인을 멈추지 않는다.
      }
    }
  };

  /** 지금 물어도 되는가: 켜져 있고, 앱이 앞에 있다. */
  const active = (): boolean => {
    if (!running) return false;
    return host.foreground.isForeground();
  };

  const clearTimer = (): void => {
    if (timer !== null) d.clearTimeout(timer);
    timer = null;
  };

  const dropEntry = (slot: number): boolean => {
    const entry = entries.get(slot);
    if (!entry) return false;
    entry.run += 1;
    entry.controller?.abort();
    entries.delete(slot);
    return entry.state.kind !== "unknown";
  };

  const timingOf = (row: LedgerRow): SlotTiming => {
    let timing = timings.get(row.slot);
    if (!timing || timing.generation !== row.generation) {
      timing = { generation: row.generation, lastStartAt: null, lastRotationAt: null, stopped: false };
      timings.set(row.slot, timing);
    }
    return timing;
  };

  /** 답을 적어도 되는가(I-3): 칸이 여전히 쉬는 칸이고 같은 세대 · 같은 회차다. */
  const stillOwn = (slot: number, generation: string, run: number): boolean => {
    const entry = entries.get(slot);
    if (!entry || entry.run !== run || entry.generation !== generation) return false;
    const row = (host.ledger()?.rows ?? []).find((line) => line.slot === slot);
    return row !== undefined && row.generation === generation && eligible(row, host.currentSlot());
  };

  const settle = (slot: number, generation: string, run: number, state: IdleCheckState): void => {
    const entry = entries.get(slot);
    if (!entry || entry.run !== run) return;
    entry.inFlight = false;
    entry.controller = null;
    // 그 사이 지금 칸이 됐거나(호스트가 아직 알리지 않았어도) 다른 계정으로 채워졌다: 답은 어디에도 쓰지 않는다.
    if (!stillOwn(slot, generation, run)) {
      if (entry.state.kind === "loading") entry.state = IDLE_UNKNOWN;
    } else {
      entry.state = state;
      notify();
    }
    // 떠 있는 동안은 그 칸을 예약하지 않았다(오래 걸린 확인이 0초 예약을 되풀이하지 않게): 끝난 지금 다시 잡는다.
    pump();
  };

  const readOnce = async (url: string, token: string, signal: AbortSignal): Promise<unknown> => {
    let res: Response;
    try {
      res = await d.fetch(url, {
        method: "GET",
        headers: bearerHeaders(token),
        redirect: AUTHED_REDIRECT,
        signal,
      });
    } catch {
      throw new ReadFailure(signal.aborted ? "timeout" : "network");
    }
    if (isRedirectAnswer(res)) throw new ReadFailure("network");
    if (!res.ok) throw new ReadFailure(failureOfStatus(res.status));
    try {
      return JSON.parse(await res.text()) as unknown;
    } catch {
      throw new ReadFailure(signal.aborted ? "timeout" : "shape");
    }
  };

  const check = async (row: LedgerRow, timing: SlotTiming, entry: SlotEntry): Promise<void> => {
    const { slot, generation } = row;
    const run = entry.run;
    const account = host.accountOf(slot);
    // 그 칸의 서버와 고정을 한 틱에(I-1 · I-2). 고정이 없거나 장부의 origin과 다르면 아무것도 보내지 않는다.
    const binding = bindingOfAccount(account);
    if (binding.pin.origin !== row.origin) {
      settle(slot, generation, run, { kind: "error", reason: "origin" });
      return;
    }
    const now = d.now();
    let token = accessTokenOf(account);
    if (needsRotation(token, now, timing.lastRotationAt)) {
      if (timing.lastRotationAt !== null && now - timing.lastRotationAt < IDLE_ROTATION_MIN_GAP_MS) {
        settle(slot, generation, run, { kind: "error", reason: "expired" });
        return;
      }
      // 갱신 토큰도 그 칸의 origin으로만(I-1): 회전은 같은 고정을 다시 읽어 네트워크 전에 확인한다.
      try {
        assertOwnOrigin(`${binding.base}/v1/auth/refresh`, binding.pin);
      } catch {
        settle(slot, generation, run, { kind: "error", reason: "origin" });
        return;
      }
      rotationStarts.push(now);
      timing.lastAttemptAt = now;
      let serverWaitMs: number | undefined;
      const outcome = await d.rotate(account, (ms) => {
        serverWaitMs = ms;
      });
      if (outcome === "rejected") {
        // 그 포트의 회전이 `markAuthExpired`를 불렀다(내밀 토큰이 없었으면 부르지 않는다). 어느 쪽이든
        // 다시 로그인하기 전에는 묻지 않는다.
        if (timings.get(slot) === timing) timing.stopped = true;
        settle(slot, generation, run, { kind: "error", reason: "signed-out" });
        return;
      }
      if (outcome !== "rotated") {
        const server = serverWaitMs !== undefined;
        const minimum = server ? IDLE_SERVER_BACKOFF_MS : IDLE_ROTATION_BACKOFF_MS;
        timing.backoffMs = Math.min(IDLE_MAX_BACKOFF_MS, Math.max(minimum, (timing.backoffMs ?? 0) * 2));
        // 서버가 요청한 대기는 자체 상한보다 길어도 지킨다.
        timing.retryAt = d.now() + Math.max(timing.backoffMs, serverWaitMs ?? 0);
        settle(slot, generation, run, { kind: "error", reason: server ? "server" : "network" });
        return;
      }
      timing.backoffMs = 0;
      delete timing.retryAt;
      timing.lastRotationAt = now;
      token = accessTokenOf(account);
      if (!token) {
        settle(slot, generation, run, { kind: "error", reason: "network" });
        return;
      }
    }
    if (!token) {
      settle(slot, generation, run, { kind: "error", reason: "network" });
      return;
    }
    // 갱신을 기다리는 사이 뒤로 갔거나 칸이 바뀌었으면 읽지 않는다.
    if (!active() || !stillOwn(slot, generation, run)) {
      const left = entries.get(slot);
      if (left && left.run === run) {
        left.inFlight = false;
        left.controller = null;
        // 그만둔 확인은 「불러오는 중」이 아니다. 뒤로 갔다는 알림보다 여기가 먼저면 그 알림은 떠 있는 확인만 치우므로, 남겨 두면 다음
        // 확인(60초 뒤)까지 타일이 「확인 중」에 멈춘다(#8183).
        if (left.state.kind === "loading") {
          left.state = IDLE_UNKNOWN;
          notify();
        }
        pump();
      }
      return;
    }
    const paths = readPaths(row.workspaceId);
    let urls: { readState: string; inbox: string };
    try {
      assertClosedRead(paths.readState);
      assertClosedRead(paths.inbox);
      urls = {
        readState: credentialUrl({ token, base: binding.base, pin: binding.pin }, paths.readState),
        inbox: credentialUrl({ token, base: binding.base, pin: binding.pin }, paths.inbox),
      };
    } catch (error) {
      settle(slot, generation, run, { kind: "error", reason: error instanceof AccountOriginRefused ? "origin" : "refused" });
      return;
    }
    const controller = new AbortController();
    entry.controller = controller;
    const deadline = d.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const [readStateBody, inboxBody] = await Promise.all([
        readOnce(urls.readState, token, controller.signal),
        readOnce(urls.inbox, token, controller.signal),
      ]);
      const rows = (readStateBody as { read_states?: unknown } | null)?.read_states;
      const page = parseInboxPage(inboxBody);
      if (!Array.isArray(rows) || page === null) {
        settle(slot, generation, run, { kind: "error", reason: "shape" });
        return;
      }
      settle(slot, generation, run, {
        kind: "ready",
        counts: readIdleCounts(readStatesFromWire(rows), page.unreadCount),
        checkedAtMs: d.now(),
      });
    } catch (error) {
      settle(slot, generation, run, { kind: "error", reason: error instanceof ReadFailure ? error.reason : "network" });
    } finally {
      d.clearTimeout(deadline);
    }
  };

  const start = (row: LedgerRow, timing: SlotTiming): void => {
    let entry = entries.get(row.slot);
    if (!entry || entry.generation !== row.generation) {
      dropEntry(row.slot);
      entry = { generation: row.generation, state: IDLE_UNKNOWN, run: 0, inFlight: false, controller: null };
      entries.set(row.slot, entry);
    }
    entry.run += 1;
    entry.inFlight = true;
    timing.lastStartAt = d.now();
    // 준비된 수는 새 답이 올 때까지 그대로 둔다(60초마다 배지가 깜빡이지 않게). 처음 · 오류 뒤에만 「불러오는 중」.
    if (entry.state.kind !== "ready" && entry.state.kind !== "loading") {
      entry.state = { kind: "loading" };
      notify();
    }
    const run = entry.run;
    void check(row, timing, entry).catch(() => {
      settle(row.slot, row.generation, run, { kind: "error", reason: "network" });
    });
  };

  let pumping = false;
  let pumpAgain = false;

  /** 칸마다 문이 열렸으면 확인을 시작하고, 다음에 볼 때를 하나 예약한다. 안에서 다시 불리면 끝난 뒤 한 번 더 돈다. */
  const pump = (): void => {
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      pumpOnce();
    } finally {
      pumping = false;
    }
    if (pumpAgain) {
      pumpAgain = false;
      pump();
    }
  };

  const pumpOnce = (): void => {
    clearTimer();
    if (!(IDLE_CHECK_INTERVAL_MS > 0)) return;
    if (!active()) return;
    const now = d.now();
    const current = host.currentSlot();
    let nextAt = Number.POSITIVE_INFINITY;
    // 장부는 그대로 두고, 아직 갱신하지 않은 칸 다음에 시도한 지 오래된 칸부터 본다.
    const candidates = (host.ledger()?.rows ?? [])
      .filter((row) => eligible(row, current))
      .map((row) => ({ row, timing: timingOf(row) }))
      .sort((a, b) => (a.timing.lastAttemptAt ?? -Infinity) - (b.timing.lastAttemptAt ?? -Infinity));
    for (const { row, timing } of candidates) {
      if (timing.stopped) continue;
      // 떠 있는 확인은 끝날 때(`settle`) 다시 잡는다.
      if (entries.get(row.slot)?.inFlight) continue;
      const due = Math.max(
        timing.lastStartAt === null ? now : timing.lastStartAt + IDLE_CHECK_INTERVAL_MS,
        timing.retryAt ?? now,
      );
      if (due > now) {
        nextAt = Math.min(nextAt, due);
        continue;
      }
      const rotating =
        needsRotation(accessTokenOf(host.accountOf(row.slot)), now, timing.lastRotationAt) &&
        (timing.lastRotationAt === null || now - timing.lastRotationAt >= IDLE_ROTATION_MIN_GAP_MS);
      const window = rotationsInWindow(now);
      if (rotating && window.length >= IDLE_ROTATIONS_PER_WINDOW) {
        // 갱신 차례를 기다린다: 가장 오래된 갱신이 60초 창을 벗어나는 때 다시 본다.
        nextAt = Math.min(nextAt, (window[0] ?? now) + IDLE_CHECK_INTERVAL_MS);
        continue;
      }
      start(row, timing);
      nextAt = Math.min(nextAt, now + IDLE_CHECK_INTERVAL_MS);
    }
    if (Number.isFinite(nextAt)) {
      // 긴 Retry-After가 타이머의 32비트 범위를 넘으면 나눠 기다린다.
      timer = d.setTimeout(pump, Math.min(2_147_483_647, Math.max(nextAt - now, 0)));
    }
  };

  const sync = (): void => {
    const current = host.currentSlot();
    const rows = new Map((host.ledger()?.rows ?? []).map((row) => [row.slot, row]));
    let changed = false;
    for (const slot of [...entries.keys()]) {
      const row = rows.get(slot);
      const entry = entries.get(slot);
      if (!row || !entry || row.generation !== entry.generation || !eligible(row, current)) {
        changed = dropEntry(slot) || changed;
      }
    }
    for (const [slot, timing] of [...timings]) {
      const row = rows.get(slot);
      if (!row || row.removing || row.generation !== timing.generation) timings.delete(slot);
      // 다시 로그인을 기다리는 줄: 다시 들어오면 처음부터 묻는다.
      else if (row.state === "reauth") timing.stopped = false;
    }
    if (changed) notify();
    pump();
  };

  return {
    start() {
      if (running) return;
      running = true;
      unsubscribe = host.foreground.subscribe((foreground) => {
        if (foreground) {
          pump();
          return;
        }
        // 뒤로 갔다: 예약을 끊고 떠 있는 확인을 버린다. 읽기는 끊고, 자격 갱신은 끊지 않는다(한 번만
        // 쓰는 토큰 — 끝까지 가서 그 칸의 저장소에 들어간다). 다음 확인은 앞으로 돌아온 뒤 문이 열릴 때.
        clearTimer();
        let changed = false;
        for (const entry of entries.values()) {
          if (!entry.inFlight) continue;
          entry.run += 1;
          entry.inFlight = false;
          entry.controller?.abort();
          entry.controller = null;
          if (entry.state.kind === "loading") {
            entry.state = IDLE_UNKNOWN;
            changed = true;
          }
        }
        if (changed) notify();
      });
      pump();
    },
    stop() {
      running = false;
      clearTimer();
      unsubscribe?.();
      unsubscribe = null;
      let changed = false;
      for (const slot of [...entries.keys()]) changed = dropEntry(slot) || changed;
      // 시각은 남긴다: 껐다 켜도 칸마다 60초 문은 그대로다.
      if (changed) notify();
    },
    sync,
    stateOf(slot) {
      const entry = entries.get(slot);
      if (!entry) return IDLE_UNKNOWN;
      const row = (host.ledger()?.rows ?? []).find((line) => line.slot === slot);
      if (!row || row.generation !== entry.generation || !eligible(row, host.currentSlot())) return IDLE_UNKNOWN;
      return entry.state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
