// =============================================================================
// 앱이 꺼진 수와 쓴 횟수의 규칙 (#8174, ADR-0238). 폰과 맥이 함께 쓴다.
//
// 여기에는 판정만 있다. 저장도 시계도 부르는 쪽이 준다. 세는 일은 화면 코드보다 먼저 떠야 해서 두 앱의
// 네이티브가 하고(폰 Swift, 맥 Rust), 같은 답을 내는지는 `__fixtures__/runCases.json` 으로 함께 잰다.
// =============================================================================

export type AppRunSurface = "ios" | "macos";

/** 한 번이 어떻게 끝났나. 까닭은 하나만 붙는다(D2). */
export type AppRunEnd = "ended" | "crashed" | "endedUnknown" | "screenLost";

/** 날짜 · 표면 · 판 · 빌드마다 한 줄. 날짜는 UTC(`YYYY-MM-DD`)이고 시각은 없다. */
export interface AppRunLine {
  readonly day: string;
  readonly surface: AppRunSurface;
  readonly appVersion: string;
  readonly build: string;
  readonly sessions: number;
  readonly crashed: number;
  readonly endedUnknown: number;
  readonly screenLost: number;
}

/** 한 번에 보내는 묶음. `batch` 는 묶음마다 새로 만든 UUIDv4라 다음 묶음과 이어지지 않는다. */
export interface AppRunBatch {
  readonly batch: string;
  readonly lines: readonly AppRunLine[];
}

/** 서버가 받는 끝(D3). 하나라도 넘으면 묶음 전체가 거절된다. */
export const APP_RUNS_LIMIT = { lines: 14, sessions: 200, keepDays: 14, aheadDays: 1 } as const;

const DAY_MS = 86_400_000;
const VERSION = /^[0-9.]{1,32}$/;

export function utcDay(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 10);
}

/** `day` 가 오늘보다 며칠 앞인가. 뒤면 음수, 날짜가 아니면 NaN. */
function daysOld(day: string, today: string): number {
  return (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS;
}

/**
 * 끝난 한 번을 어느 날에 적나. 시작한 날이다. 그 사이 시계가 거꾸로 갔거나 하루 넘게 앞서면 시작한 날을 믿을 수 없어
 * null 이고, 그 줄은 만들지 않는다. `ranForMs` 는 시계를 고쳐도 바뀌지 않는 시간이다.
 */
export function runDay(run: { startedAt: number; endedAt: number; ranForMs: number }): string | null {
  const byClock = run.endedAt - run.startedAt;
  if (byClock < 0 || byClock - run.ranForMs > DAY_MS) return null;
  return utcDay(run.startedAt);
}

/** 남아 있던 「쓰는 중」 표지를 세나. 표지에는 날짜뿐이라, 오늘보다 뒤면 시계가 거꾸로 간 것이고 14일이 넘었으면 받지 않는다. */
export function leftoverCounts(day: string, today: string): boolean {
  const old = daysOld(day, today);
  return old >= 0 && old <= APP_RUNS_LIMIT.keepDays;
}

/** 끝난 한 번을 하루 줄에 더한다. 꺼진 한 번도 쓴 횟수에 든다. */
export function addRun(
  lines: readonly AppRunLine[],
  run: Pick<AppRunLine, "day" | "surface" | "appVersion" | "build"> & { end: AppRunEnd }
): AppRunLine[] {
  const same = (line: AppRunLine) =>
    line.day === run.day &&
    line.surface === run.surface &&
    line.appVersion === run.appVersion &&
    line.build === run.build;
  const { day, surface, appVersion, build, end } = run;
  const known = lines.find(same) ?? {
    day, surface, appVersion, build, sessions: 0, crashed: 0, endedUnknown: 0, screenLost: 0,
  };
  const next: AppRunLine = {
    ...known,
    sessions: known.sessions + 1,
    ...(end === "ended" ? {} : { [end]: known[end] + 1 }),
  };
  return [...lines.filter((line) => !same(line)), next];
}

/** 서버가 받을 수 있는 줄인가. 하나가 틀리면 묶음 전체가 400이라 묶기 전에 뺀다. */
function sendable(line: AppRunLine, today: string): boolean {
  const old = daysOld(line.day, today);
  return (
    old >= -APP_RUNS_LIMIT.aheadDays &&
    old <= APP_RUNS_LIMIT.keepDays &&
    VERSION.test(line.appVersion) &&
    VERSION.test(line.build) &&
    line.sessions >= 1 &&
    line.crashed + line.endedUnknown + line.screenLost <= line.sessions
  );
}

/** 한 줄에서 `count` 번을 덜어 낸 몫. 꺼진 것부터 담고, 담은 쪽도 남은 쪽도 꺼진 수가 쓴 횟수를 넘지 않는다. */
function slice(line: AppRunLine, count: number): AppRunLine {
  let room = count;
  const take = (ended: number) => {
    const taken = Math.min(ended, room);
    room -= taken;
    return taken;
  };
  return {
    ...line,
    sessions: count,
    crashed: take(line.crashed),
    endedUnknown: take(line.endedUnknown),
    screenLost: take(line.screenLost),
  };
}

/**
 * 다음에 보낼 묶음: 오래된 날부터, 많아야 14줄 · 합 200. 보낼 것이 없으면 null.
 *
 * 앞 묶음이 204를 받은 뒤에만 부른다. 부르는 쪽은 이 묶음을 먼저 저장하고(하루 줄에서 덜어 내는 일과 한 번에) 그다음
 * 보낸다. 보내다 꺼져도 같은 `batch` 로 다시 가야 두 번 세지 않는다.
 */
export function takeBatch(lines: readonly AppRunLine[], today: string, batch: string): AppRunBatch | null {
  const taken: AppRunLine[] = [];
  let room: number = APP_RUNS_LIMIT.sessions;
  for (const line of lines.filter((one) => sendable(one, today)).sort((a, b) => a.day.localeCompare(b.day))) {
    if (room === 0 || taken.length === APP_RUNS_LIMIT.lines) break;
    const part = slice(line, Math.min(line.sessions, room));
    room -= part.sessions;
    taken.push(part);
  }
  return taken.length === 0 ? null : { batch, lines: taken };
}

/** 보내지 못한 묶음에서 14일이 넘은 줄을 뺀다. `batch` 는 그대로다. 뺄 것이 없으면 받은 것을 그대로, 남는 줄이 없으면 null. */
export function trimBatch(pending: AppRunBatch, today: string): AppRunBatch | null {
  const lines = pending.lines.filter((line) => daysOld(line.day, today) <= APP_RUNS_LIMIT.keepDays);
  if (lines.length === pending.lines.length) return pending;
  return lines.length === 0 ? null : { batch: pending.batch, lines };
}

/** 서버의 답. `status` 가 null 이면 답을 받지 못했다(끊김 · 제한 시간). */
export interface AppRunsAnswer {
  readonly status: number | null;
  readonly retryAfterSeconds?: number;
}

export type AppRunsNext =
  /** 셌다. 묶음을 지우고 다음 묶음을 만들어도 된다. */
  | { readonly kind: "counted" }
  /** 같은 `batch` 로 나중에. `notBefore` 가 null 이면 다음에 앱이 앞에 올 때. */
  | { readonly kind: "later"; readonly notBefore: number | null }
  /** 다시 보내도 받지 않을 묶음이라 버린다. */
  | { readonly kind: "refused" }
  /** 받지 않는 서버다. 이 서버 몫을 모두 버린다. */
  | { readonly kind: "notTaken" };

/** 204만 「셌다」이다. 모르는 답은 셌는지 알 수 없으니 같은 `batch` 로 다시 간다. */
export function afterAnswer({ status, retryAfterSeconds }: AppRunsAnswer, nowMs: number): AppRunsNext {
  if (status === 204) return { kind: "counted" };
  if (status === 404) return { kind: "notTaken" };
  if (status === 400 || status === 413) return { kind: "refused" };
  const notBefore = retryAfterSeconds === undefined ? null : nowMs + Math.min(retryAfterSeconds * 1000, DAY_MS);
  return { kind: "later", notBefore };
}

/** 지금 다시 보내도 되나. 하루보다 먼 때가 적혀 있으면 그 뒤에 시계가 거꾸로 간 것이라 기다리지 않는다. */
export function mayResend(notBefore: number | null, nowMs: number): boolean {
  return notBefore === null || nowMs >= notBefore || notBefore - nowMs > DAY_MS;
}

/**
 * 지금 할 일(D4 · 증보 1).
 *
 *   rest  끈 기기이거나, 서버가 받는지 아직 모른다. 보내지도 버리지도 않는다.
 *   drop  받지 않는 서버다. 알리지 않고, 안 보낸 것을 버린다.
 *   tell  알림에 아직 답하지 않았다. 떠 있기만 할 때는 보내지 않는다.
 *   send  보내도 된다.
 *
 * `takes` 는 서버의 답을 읽은 뒤에만 참 · 거짓이다. 읽지 못한 것(null)을 거짓으로 넘기면 오프라인으로 켤 때마다 셈이 지워진다.
 */
export function appRunsStep(at: { on: boolean; takes: boolean | null; told: boolean }): "rest" | "drop" | "tell" | "send" {
  if (!at.on || at.takes === null) return "rest";
  if (!at.takes) return "drop";
  return at.told ? "send" : "tell";
}
