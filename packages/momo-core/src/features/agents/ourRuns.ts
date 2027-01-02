import type { AgentLiveness, AgentRunProgress } from "../../lib/api";
import type { AgentProgressEvent } from "../../lib/realtimeEvents";
import type { ForegroundPort } from "../readState/viewingBeat";
import { nextAsleepRead } from "./asleep";
import { isOpenRunPhase } from "./runPhase";

// =============================================================================
// 우리 워커의 줄에서 기다리는 실행 (ADR-0245 CQ7).
//
// 진행 읽기는 바깥 에이전트의 실행을 주고, `include=waiting`이 아직 시작하지 않은 우리 워커의 실행을 더한다. 둘은 다르게 다룬다:
//
//   끝    바깥 에이전트의 줄은 끝난 뒤에도 남는다. 우리 워커의 줄은 **시작하면 빠진다** — 그 뒤는 실시간 신호가 말한다.
//   소식  우리 워커의 실행에는 원장이 없어 `agent.run.event`가 오지 않는다. 앞의 수는 다시 물어야 안다.
//   낱말  「아직 못 봤어요」는 사람이 켜 둬야 하는 바깥 에이전트의 말이다. 우리 워커의 실행에는 서지 않는다(CQ7-9).
//
// 서버는 어느 쪽인지 따로 말하지 않는다. 수(`turnsAhead`)가 온 줄은 우리 것이고, 수가 없는 줄(동료의 것)은 그 에이전트의 생존 판정이
// 없음(`null`)인지로 가린다. 판정으로 가릴 수 있는 것은 **방의 진행 읽기**뿐이다: 거기서 아직 시작하지 않은 줄은 이 둘뿐이다(팀 AI가
// 길게 맡은 일도 오지만 그 줄은 이미 시작한 것이고 다시 줄에 서지 않는다). 공간의 진행 읽기에는 대화 게이트웨이로 붙은 바깥 에이전트의
// 줄도 있고 그 에이전트도 판정이 없으므로, 이미 우리 것으로 아는 에이전트에만 표를 단다.
// =============================================================================

/** 내가 부탁한 실행이 기다리는 동안 앞의 수를 다시 묻는 간격 (CQ7-7). */
export const WAITING_REREAD_MS = 5_000;

export type LivenessOf = (agentMemberId: string) => Promise<AgentLiveness | null>;

/** 에이전트 → 우리 워커가 돌리는가. */
const agents = new Map<string, boolean>();
/** 수를 받은 적이 있는 실행 = 내가 부탁한 것. 다시 하기를 기다리는 동안에는 수가 빠지지만(CQ7-2) 내 일이다. */
const asked = new Set<string>();

/**
 * 아직 시작하지 않았고 바깥 에이전트의 것이라는 표지가 없는 줄. 연결이 꺼진 바깥 에이전트의 줄에도 순번이 없으니 이것만으로 우리 것은
 * 아니다. 남의 개인 연결은 생존 판정이 우리 것과 같은 「없음」이라, 그 실행에만 있는 `invokerRelation`이 가른다.
 */
function waitsUnplaced(run: AgentRunProgress): boolean {
  return run.phase === "queued" && run.queuePosition === undefined && run.invokerRelation === undefined;
}

/**
 * 읽은 줄에 표(`ours`)를 단다. 방의 진행 읽기는 `livenessOf`를 준다: 모르는 에이전트의 판정을 묻고 나서 답한다(표 없이 먼저 세우면
 * 바깥 에이전트의 낱말이 섰다가 진다). 판정을 읽지 못한 에이전트는 표 없이 두고 다음에 다시 묻는다.
 */
export async function markOurRuns(
  runs: readonly AgentRunProgress[],
  livenessOf?: LivenessOf
): Promise<AgentRunProgress[]> {
  const unknown = new Set<string>();
  for (const run of runs) {
    if (run.turnsAhead !== undefined) {
      agents.set(run.agentMemberId, true);
      asked.add(run.id);
    } else if (waitsUnplaced(run) && !agents.has(run.agentMemberId)) unknown.add(run.agentMemberId);
  }
  if (livenessOf !== undefined) {
    await Promise.all(
      [...unknown].map((id) => livenessOf(id).then((liveness) => agents.set(id, liveness === null), () => undefined))
    );
  }
  return runs.map((run) =>
    waitsUnplaced(run) && agents.get(run.agentMemberId) === true
      ? { ...run, ours: asked.has(run.id) ? "mine" : "other" }
      : run
  );
}

/** 세션 종료 · 워크스페이스 전환. */
export function resetOurRuns(): void {
  agents.clear();
  asked.clear();
}

/** 줄을 담는 맵과 구독은 클라이언트의 스토어가 갖는다. 채널 id는 모두 소문자로 접은 것이다. */
export interface WaitingRunStore {
  channels: readonly string[];
  rowsIn: (channelId: string) => readonly AgentRunProgress[];
  put: (channelId: string, rows: readonly AgentRunProgress[]) => void;
  read: (channelId: string) => void;
  /** 창이나 앱이 앞에 있는가. 생략하면 늘 앞이다. */
  foreground?: ForegroundPort;
}

/**
 * 기다리는 우리 워커의 실행을 언제 읽고 언제 거두는가 (CQ7-7). 두 클라이언트의 스토어가 이 규칙 하나를 쓴다.
 *
 *   읽는다   내가 부탁한 실행이 기다리는 동안 5초마다. 앞의 일은 다른 대화의 것이라 끝나도 이 대화에 소식이 없다. 보이는 자리가 몇이든
 *            타이머는 하나다. 「줄에 섰다」는 소식에도 한 번 읽는다.
 *   거둔다   「시작했다」 · 「끝났다」는 소식이 오면 읽지 않고 바로 뺀다. 그 소식보다 먼저 떠난 읽기의 답에서도 뺀다.
 *   쉰다     창이나 앱이 뒤에 있으면 읽지 않는다. 돌아오면 한 번 읽는다.
 *
 * 바깥 비서의 부름도 한 번 여기서 읽는다(#8092): 서버가 「이때부터 자고 있다고 말할 수 있다」고 적은 때(`asleepAtMs`)에 그 대화를 한 번 다시 읽는다. 그
 * 판정은 서버의 것이라, 답이 아직 「이때」이면(두 시계가 다르다) 더 재촉하지 않고 30초 박자에 맡긴다.
 */
export function watchWaitingRuns({ channels, rowsIn, put, read, foreground }: WaitingRunStore) {
  let front = foreground?.isForeground() ?? true;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  /** 뒤에 있는 동안 줄에 섰다는 소식이 온 채널. */
  const owed = new Set<string>();
  /** 채널 → 마지막 읽기가 떠난 뒤 시작했거나 끝난 실행. */
  const begun = new Map<string, Set<string>>();
  /** 「자고 있어요」를 물으러 가는 타이머 하나. 여러 부름이면 가장 이른 것이다. */
  let asleepTimer: ReturnType<typeof setTimeout> | null = null;
  /** 이미 물은 때(`부름:때`). */
  const asleepAsked = new Set<string>();

  function watchAsleep(): void {
    if (asleepTimer !== null) clearTimeout(asleepTimer);
    asleepTimer = null;
    if (stopped || !front) return;
    const next = nextAsleepRead(channels.map((id) => [id, rowsIn(id)] as const), asleepAsked);
    if (next === null) return;
    asleepTimer = setTimeout(() => {
      asleepTimer = null;
      asleepAsked.add(next.key);
      read(next.channelId);
      watchAsleep();
    }, Math.max(0, next.atMs - Date.now()));
  }

  const iWait = (channelId: string) => rowsIn(channelId).some((row) => row.ours === "mine");

  function changed(): void {
    const wanted = !stopped && front && channels.some(iWait);
    if (wanted && timer === null) {
      timer = setInterval(() => channels.filter(iWait).forEach(read), WAITING_REREAD_MS);
    } else if (!wanted && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    watchAsleep();
  }

  const stopForeground = foreground?.subscribe((next) => {
    // 보이기와 초점은 따로 온다. 뒤에서 앞으로 온 그 한 번만 읽는다.
    const back = next && !front;
    front = next;
    changed();
    if (!back) return;
    for (const channelId of channels) {
      if (owed.delete(channelId) || rowsIn(channelId).some((row) => row.ours !== undefined)) read(channelId);
    }
  });

  return {
    /** 줄이 바뀔 때마다 부른다: 5초 박자를 켜거나 끈다. */
    changed,

    /** 읽기가 떠날 때 부른다. 돌려주는 함수가 그 사이 시작했거나 끝난 실행을 답에서 뺀다. */
    depart(channelId: string): (rows: readonly AgentRunProgress[]) => readonly AgentRunProgress[] {
      const gone = new Set<string>();
      begun.set(channelId, gone);
      return (rows) => rows.filter((row) => !(waitsUnplaced(row) && gone.has(row.id)));
    },

    /** 에이전트 토픽의 프레임. 우리 워커의 실행은 줄에 섰다 · 시작했다를 이것으로만 안다. */
    note(channelId: string, event: AgentProgressEvent): void {
      const runId = event.payload.run_id?.toLowerCase();
      if (!runId || !channels.includes(channelId)) return;
      const known = rowsIn(channelId).find((row) => row.id === runId);
      if (event.type === "agent.status" && event.payload.run_status === "queued") {
        if (known !== undefined) return;
        if (front) read(channelId);
        else owed.add(channelId);
        return;
      }
      begun.get(channelId)?.add(runId);
      if (known?.ours !== undefined) put(channelId, rowsIn(channelId).filter((row) => row !== known));
      // 생존 판정을 읽지 못해 누구의 것인지 모르는 줄은 거두지 않고 서버에 다시 묻는다.
      else if (known !== undefined && waitsUnplaced(known)) read(channelId);
    },

    /**
     * 열린 실행이 있어 30초 박자가 읽을 채널인가. 내가 기다리는 채널은 5초 박자가 이미 읽고, 뒤에 있는 창은 우리 워커의 기다리는
     * 줄만으로는 읽지 않는다.
     */
    due(channelId: string): boolean {
      if (front && iWait(channelId)) return false;
      return rowsIn(channelId).some((row) => isOpenRunPhase(row.phase) && (front || row.ours === undefined));
    },

    stop(): void {
      stopped = true;
      changed();
      stopForeground?.();
    },
  };
}
