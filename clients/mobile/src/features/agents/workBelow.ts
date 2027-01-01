import type {ActivityRail} from '@momo/core/features/agents/activityRail';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import type {AgentRunProgress, Message} from '@momo/core/lib/api';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {turnRecordRunId} from '@momo/core/features/timeline/cascadeModel';
import {requestBundleState, runBundleSnapshot} from '@momo/core/features/timeline/requestBundle';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {createContext, useCallback, useMemo, useState, useSyncExternalStore} from 'react';
import type {View} from 'react-native';

// =============================================================================
// 일하는 동안의 말은 맨 아래 줄 하나다 (#8126, 확정 시안 「일하는 코메토」의 대화 장면). 아래의 접히는 칸은 에이전트와의 1:1에만 있다.
//
// 같은 일을 넷이 말하던 자리다: 부른 글 곁의 칩 「작업 중」, 그 아래의 생각 줄, 맨 아래의 하는 일 줄, 입력창 레일. 생각 중 · 실행 중에는 맨 아래 줄만
// 말하고 나머지는 비켜선다. 앞에 남은 일 · 받음 · 승인 · 실패 · 끝난 뒤의 한 줄은 저마다의 자리에 그대로 선다.
//
// **맨 아래 줄이 정말 서 있을 때만** 비켜선다. 연결이 끊겨 그 줄이 없거나 신호를 못 받았으면 아무도 말하지 않게 되므로 예전대로 말한다.
//
// 1:1 머리에서 대기나 수령을 알린 실행은 글 아래에서 되풀이하지 않는다. 다른 실행과 승인·실패는 접지 않는다.
//
// 그 밖의 대화(채널 · 여럿의 대화)도 맨 아래 줄이 말한다. 거기에는 글 아래의 칸이 없으므로 `WorkBelow` 는 없고, 부른 글 곁의 칩(`chipRepeats`)과 입력창 위 줄
// (`railRepeats`)이 비켜선다.
// =============================================================================

/** 이 1:1의 맨 아래 줄이 지금 무엇을 말하는가. 값이 같으면 같은 객체다. */
export interface WorkBelow {
  /** 줄이 서서 말하는 에이전트. 서 있지 않으면 없다. */
  memberId?: string;
  /** 1:1 머리에서 이미 상태를 알리는 실행. 다른 부탁의 승인과 실패는 접지 않는다. */
  headerRunId?: string;
  /** 하던 일이 사람을 기다린다. 줄은 비켰고, 글 아래 줄이 그 낱말을 곧 말한다. */
  waits: boolean;
  /**
   * 일이 시작될 때 와 있던 마지막 글. 여기까지의 부탁은 일이 시작됐다: 짧은 답에는 글과 이어진 실행 기록이 없어 순서로 가린다. 시각으로는 가릴 수 없다
   * (신호의 시각은 폰의 시계로 깎이고, 글의 시각은 서버의 것이다). 일이 끝난 뒤에도 남는다 — 짧은 답이 끝났다고 접힌 칸이 도로 열리지 않는다.
   */
  sinceSeq: number | null;
  /** 그때(이 기기의 시계). 아직 확정되지 않은 내 글은 이것으로 가린다. */
  atMs: number;
}

/** 부른 글: 확정된 글이거나 아직 보내는 중인 글. */
type Asked = Pick<Message, 'seq'> | Pick<PendingMessage, 'createdAtMs'>;

/**
 * 글 아래 줄이 비켜선 모습. `folded`는 칸까지 접힌 것이고, `held`는 답은 섰는데 끝났다는 기록이 아직 안 온 사이의 빈 칸이다: 칸이 답과 함께 열려야 읽던
 * 글이 두 번 움직이지 않는다.
 */
export type RequestQuiet = 'folded' | 'held';

const NONE: readonly Message[] = [];
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** 서버가 지금 일하는 중이라고 말하는 실행인가(생각 중 · 실행 중). */
export function isAtWork(run: AgentRunProgress): boolean {
  if (run.phase !== 'running') return false;
  const state = requestBundleState({...runBundleSnapshot(run), run});
  return state === 'thinking' || state === 'executing';
}

/**
 * 글 하나의 칸이 비켜서는가. `run`은 그 글이 부른 실행이고, 짧은 답에는 없다. `over`는 답이 섰거나 끝났다는 소식을 본 실행이다.
 */
export function requestQuiet(
  run: AgentRunProgress | undefined,
  asked: Asked | undefined,
  below: WorkBelow | null | undefined,
  over: (runId: string) => boolean,
): RequestQuiet | undefined {
  if (below === null || below === undefined) return undefined;
  if (run === undefined) {
    if (asked === undefined || below.sinceSeq === null) return undefined;
    return ('seq' in asked ? asked.seq <= below.sinceSeq : asked.createdAtMs <= below.atMs) ? 'folded' : undefined;
  }
  if ((run.phase === 'queued' || run.phase === 'claimed') && below.headerRunId && same(below.headerRunId, run.id)) return 'folded';
  if (!isAtWork(run)) return undefined;
  if (below.waits || over(run.id)) return 'held';
  return below.memberId !== undefined && same(below.memberId, run.agentMemberId) ? 'folded' : undefined;
}

/**
 * 목록이 글마다 묻는 함수. 답이 목록에 서면 그 실행은 끝난 것으로 본다(`isOver`): 끝났다는 소식과 다시 읽은 기록은 답보다 조금 늦게 온다(시험 서버에서
 * 0.1초쯤). 그것을 기다려 칸을 열거나 줄을 걷으면 답이 오른 뒤 한 번 더 움직인다. 답은 실행마다 하나인 마지막 글이다 — 일하는 중에 보낸 글은 세지
 * 않는다(`turnRecordRunId`).
 */
export function useRequestQuiet(
  below: WorkBelow | null | undefined,
  messages: readonly Message[],
  directory: Directory,
  ended: ReadonlySet<string>,
  /** 맨 아래 줄이 말하는, 1:1이 아닌 대화. 접을 칸은 없지만, 답이 선 줄은 여기서도 그 순간에 걷힌다. */
  saysBelow = false,
): {quietOf: (run: AgentRunProgress | undefined, asked?: Asked) => RequestQuiet | undefined; isOver: (runId: string | undefined) => boolean} {
  const said = !saysBelow && (below === null || below === undefined) ? NONE : messages;
  const answered = useMemo(() => {
    const runs = new Set<string>();
    for (const message of said) {
      const run = turnRecordRunId(message, memberFor(directory, message.authorMemberId)?.kind);
      if (run !== null) runs.add(run);
    }
    return runs;
  }, [said, directory]);
  const isOver = useCallback((runId: string | undefined) => {
    const id = runId?.toLowerCase();
    return id !== undefined && (ended.has(id) || answered.has(id));
  }, [ended, answered]);
  const quietOf = useCallback((run: AgentRunProgress | undefined, asked?: Asked) => requestQuiet(run, asked, below, isOver), [below, isOver]);
  return {quietOf, isOver};
}

/** 화면이 이미 읽은 열린 턴에서 위의 답을 만든다. `lastSeq`는 지금 목록의 마지막 글이다(아직 못 읽었으면 null). 에이전트와 둘만의 대화가 아니면 null이다. */
export function useWorkBelow(
  channelId: string,
  agentId: string | null,
  turns: readonly AgentWorkingSignal[],
  live: boolean,
  lastSeq: number | null,
): WorkBelow | null {
  const turn = agentId === null || !live ? undefined : turns.find(each => same(each.memberId, agentId));
  const memberId = turn?.state === 'working' ? turn.memberId : undefined;
  const waits = turn?.state === 'awaiting_approval';
  const headerRunId = waits || turn?.server?.leaseState === 'stale' ? undefined : turn?.runId;
  const run = memberId === undefined ? null : (turn?.runId ?? memberId).toLowerCase();
  const begin = () => ({channelId, run, sinceSeq: run === null ? null : lastSeq, atMs: Date.now()});
  const [seen, see] = useState(begin);
  if (seen.channelId !== channelId || (run !== null && seen.run !== run)) see(begin());
  else if (seen.run !== run) see({...seen, run});
  // 들어올 때 이미 일하고 있었으면 글을 읽은 뒤에야 순서를 안다.
  else if (run !== null && seen.sinceSeq === null && lastSeq !== null) see({...seen, sinceSeq: lastSeq});
  const {sinceSeq, atMs} = seen;
  return useMemo(() => (agentId === null ? null : {memberId, headerRunId, waits, sinceSeq, atMs}), [agentId, memberId, headerRunId, waits, sinceSeq, atMs]);
}

/** 입력창 위 줄이 비켜서는가. 칸은 그대로 남아 아무것도 움직이지 않는다. `waitingSeen`은 글 아래 「앞에 N건」 줄이 지금 보이는가이다. */
export function railHushed(rail: ActivityRail | null, below: WorkBelow | null, waitingSeen: boolean): boolean {
  if (below === null) return false;
  if (below.memberId !== undefined) return true;
  // 앞의 수를 말하는 줄만이다. 승인 · 멈춤 · 가져감은 글 아래 줄과 다른 말이거나 답할 자리다.
  const facts = rail?.lead.server;
  return waitingSeen && rail?.extra === 0 && facts?.phase === 'queued' && (facts.turnsAhead ?? 0) > 0;
}

/**
 * 1:1이 아닌 대화에서 입력창 위 줄이 비켜서는가(#8097 · #8126). 도는 일마다 맨 아래 줄이 서 있을 때만이다. 하나라도 사람을 기다리거나 아직 줄이 없으면
 * 입력창 위가 말한다.
 */
export function railRepeats(turns: readonly Pick<AgentWorkingSignal, 'memberId' | 'state'>[], rows: readonly {memberId: string}[]): boolean {
  return turns.length > 0 && turns.every(turn => turn.state === 'working' && rows.some(row => same(row.memberId, turn.memberId)));
}

/** 글 아래 「앞에 N건」 줄이 보이는지 아는 자리. 목록이 재고, 보임이 **바뀔 때만** 화면을 깨운다. */
export interface WaitingSight {
  /** 줄이 서면 제 뷰를 맡긴다. 돌려준 함수는 걷힐 때 부른다. */
  stand: (line: View) => () => void;
  /** 줄 하나가 보이는지 재는 법을 목록이 건다. */
  judge: (inView: (line: View) => boolean) => () => void;
  /** 목록이 움직였거나 길이가 바뀌었다. */
  look: () => void;
  seen: () => boolean;
  subscribe: (wake: () => void) => () => void;
}

export function createWaitingSight(): WaitingSight {
  const lines = new Set<View>();
  const waking = new Set<() => void>();
  let inView: ((line: View) => boolean) | null = null;
  let seen = false;
  const look = () => {
    const measure = inView;
    const next = measure !== null && [...lines].some(measure);
    if (next === seen) return;
    seen = next;
    waking.forEach(wake => wake());
  };
  return {
    stand(line) {
      lines.add(line);
      look();
      return () => {
        lines.delete(line);
        look();
      };
    },
    judge(next) {
      inView = next;
      look();
      return () => {
        if (inView === next) inView = null;
      };
    },
    look,
    seen: () => seen,
    subscribe(wake) {
      waking.add(wake);
      return () => {
        waking.delete(wake);
      };
    },
  };
}

/** 목록이 줄에게 건넨다. 없는 자리(스레드 · 하네스)에서는 아무도 묻지 않는다. */
export const WaitingSightContext = createContext<WaitingSight | null>(null);

export function useWaitingSight(): {sight: WaitingSight; seen: boolean} {
  const [sight] = useState(createWaitingSight);
  return {sight, seen: useSyncExternalStore(sight.subscribe, sight.seen)};
}
