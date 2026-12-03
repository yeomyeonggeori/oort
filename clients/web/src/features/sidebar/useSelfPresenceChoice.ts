import { useCallback, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  setPresenceStatus,
  uuidEq,
  type PresenceStatus,
  type PresenceWrite,
  type RosterMember,
} from "@momo/core/lib/api";
import { notificationRulesQueryKey } from "@/features/settings/notificationRulesKey";
import { paintPresence } from "./useSelfPresenceWrite";

// =============================================================================
// 내 상태 쓰기의 한 줄 큐 (#6082, 2026-11-30 시안 3 S1 「안 가」 · 수리 1회차 r1 코드 H1 · H2).
//
// 하위 메뉴에는 잠기는 줄을 두지 않는다(README 「메뉴」 2번). 그래서 쓰기가 나가는 동안에도 줄은 잠기지 않고, 고르면
// 메뉴가 곧바로 닫힌다. 이 큐가 그 약속을 지는 자리다:
//
// - **한 줄이다.** 워크스페이스 · 본인 · 세션(쿼리 클라이언트)마다 큐가 하나이고 React 바깥에 산다. 프로필 카드는
//   사이드바를 접고 펴면 다른 부모 아래에 다시 마운트되는데(목록 끝 ↔ 레일), 큐는 그 카드가 아니라 이 모듈이 쥐어서
//   새 카드의 고르기도 같은 줄에 선다. 방해 금지 기한 창의 확정(`PresenceDndDialog`)도 같은 줄이다.
// - **곧바로 칠한다.** 고른 순간 명부의 내 행을 칠해서 머리 카드 · 사진의 점 · 「상태」 줄의 낱말이 함께 바뀐다
//   (`paintPresence`).
// - **마지막에 고른 것이 이긴다.** PUT은 한 번에 하나만 나간다. 나가는 동안 또 고르면 그 값을 기다리게 했다가 앞의
//   쓰기가 끝난 뒤 보낸다(사이에 고른 값은 건너뛴다). 둘을 함께 보내면 서버가 받는 차례가 고른 차례와 같다는 보장이
//   없다. 기다리는 동안에는 명부가 보여 주는 값으로 고르기를 버리지 않는다 — 재조회가 옛 값을 그렸을 수 있다.
// - **못 바꾸면 본인 행의 상태만 돌아간다.** 마지막 쓰기가 실패하면 명부 배열을 통째로 되돌리지 않는다: 본인 행이
//   아직 이쪽이 칠한 값 그대로일 때만 그 행의 상태 필드(상태 · 방해 금지 기한)를 서버가 받은 마지막 값으로 돌린다.
//   그사이 온 다른 멤버 · 상태 메시지 · 서버가 다시 알려 준 내 상태는 그대로 둔다. 앞의 쓰기가 실패해도 뒤에 고른 값이
//   있으면 그것을 보낸다(지나간 값의 실패는 말하지 않는다).
// - **세션이 끝나면 큐도 끝난다.** 로그아웃은 쿼리 캐시를 비운다(`App.tsx`). 명부 질의가 캐시에서 빠지면 기다리던
//   쓰기를 버리고, 이미 나간 쓰기의 늦은 답은 캐시를 다시 만들지도 실패를 말하지도 않는다.
//
// 방해 금지는 기한을 고른 뒤 한 번 쓴다(ADR-0204 D2): 기한 창이 이 큐에 `{status: "dnd", dndUntilMs}`를 넣고 결과를
// 받아 창 안에서 말한다. 실패 한 줄(`failed`)은 메뉴의 고르기만 세운다.
// =============================================================================

export type ChoosableStatus = Exclude<PresenceStatus, "dnd">;

/** 큐에 넣은 쓰기 하나의 끝. `superseded`는 뒤에 고른 값이 대신 나갔다는 뜻이고, `ended`는 세션이 끝났다는 뜻이다. */
export type SelfPresenceOutcome = "ok" | "failed" | "superseded" | "ended";

export interface SelfPresenceSnapshot {
  /** 고르기가 실패해 한 줄로 말하는 쓰기. 없으면 `null`. */
  failed: PresenceWrite | null;
  /** 그 한 줄의 「다시 시도」가 나가는 중. */
  retrying: boolean;
  /** 나가는 쓰기나 기다리는 쓰기가 있다. */
  busy: boolean;
}

/** 본인 행에서 이 큐가 칠하고 되돌리는 필드. */
interface SelfFields {
  presenceStatus?: PresenceStatus;
  dndUntilMs?: number;
}

interface Intent {
  write: PresenceWrite;
  announce: boolean;
  settle: (outcome: SelfPresenceOutcome) => void;
}

const IDLE: SelfPresenceSnapshot = { failed: null, retrying: false, busy: false };

function fieldsOf(row: RosterMember): SelfFields {
  return { presenceStatus: row.presenceStatus, dndUntilMs: row.dndUntilMs };
}

function sameFields(a: SelfFields, b: SelfFields): boolean {
  return a.presenceStatus === b.presenceStatus && a.dndUntilMs === b.dndUntilMs;
}

function sameWrite(a: PresenceWrite, b: PresenceWrite): boolean {
  return a.status === b.status && a.dndUntilMs === b.dndUntilMs;
}

/** 서버가 `write`를 받은 뒤의 본인 상태(`paintPresence`와 같은 규칙: 방해 금지가 아니면 기한도 없다). */
function fieldsAfter(previous: SelfFields, write: PresenceWrite): SelfFields {
  if (write.status !== "dnd" || write.dndUntilMs === null) return { presenceStatus: write.status };
  return {
    presenceStatus: "dnd",
    dndUntilMs: write.dndUntilMs === undefined ? previous.dndUntilMs : write.dndUntilMs,
  };
}

function withFields(row: RosterMember, fields: SelfFields): RosterMember {
  const next: RosterMember = { ...row };
  if (fields.presenceStatus === undefined) delete next.presenceStatus;
  else next.presenceStatus = fields.presenceStatus;
  if (fields.dndUntilMs === undefined) delete next.dndUntilMs;
  else next.dndUntilMs = fields.dndUntilMs;
  return next;
}

class SelfPresenceQueue {
  private snapshot: SelfPresenceSnapshot = IDLE;
  private readonly listeners = new Set<() => void>();
  private waiting: Intent | null = null;
  private sending = false;
  /** 서버가 받은 마지막 본인 상태(큐가 놀다가 처음 고를 때 명부에서 읽고, 쓰기가 성공할 때마다 옮긴다). */
  private confirmed: SelfFields | null = null;
  /** 이쪽이 마지막으로 칠한 본인 상태. 되돌릴 때 행이 아직 이 값일 때만 돌린다. */
  private painted: SelfFields | null = null;
  /** 세션이 끝날 때마다 오른다. 나간 쓰기의 답은 같은 세대일 때만 캐시에 닿는다. */
  private epoch = 0;
  private readonly rosterKey: readonly unknown[];

  constructor(
    private readonly client: QueryClient,
    private readonly workspaceId: string,
    private readonly selfMemberId: string
  ) {
    this.rosterKey = ["roster", workspaceId];
    client.getQueryCache().subscribe((event) => {
      if (
        event.type === "removed" &&
        event.query.queryKey.length === 2 &&
        event.query.queryKey[0] === "roster" &&
        event.query.queryKey[1] === workspaceId
      ) {
        this.end();
      }
    });
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = () => this.snapshot;

  private publish(patch: Partial<SelfPresenceSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private selfRow(): RosterMember | undefined {
    return this.client
      .getQueryData<RosterMember[]>(this.rosterKey)
      ?.find((row) => uuidEq(row.id, this.selfMemberId));
  }

  /** 명부가 지금 그리는 내 선언 상태(메뉴의 ✓와 같은 값 — 없으면 온라인). */
  shownStatus(): PresenceStatus {
    return this.selfRow()?.presenceStatus ?? "auto";
  }

  enqueue(
    write: PresenceWrite,
    options: { announce: boolean; retry?: boolean }
  ): Promise<SelfPresenceOutcome> {
    if (!this.snapshot.busy) {
      const row = this.selfRow();
      this.confirmed = row ? fieldsOf(row) : null;
    }
    // 칠하기: 명부가 없으면(세션이 끝났거나 아직 오지 않았다) 아무것도 만들지 않는다(`undefined`를 돌려주면 그대로다).
    this.client.setQueryData<RosterMember[]>(this.rosterKey, (rows) =>
      rows?.map((row) => (uuidEq(row.id, this.selfMemberId) ? paintPresence(row, write) : row))
    );
    const painted = this.selfRow();
    this.painted = painted ? fieldsOf(painted) : null;
    void this.client.cancelQueries({ queryKey: this.rosterKey });
    this.waiting?.settle("superseded");
    const outcome = new Promise<SelfPresenceOutcome>((settle) => {
      this.waiting = { write, announce: options.announce, settle };
    });
    this.publish({
      busy: true,
      retrying: options.retry === true,
      // 새로 고른 것이면 앞의 실패 한 줄은 지나간 일이다. 「다시 시도」는 성공할 때까지 한 줄을 세워 둔다.
      failed: options.retry === true ? this.snapshot.failed : null,
    });
    void this.pump();
    return outcome;
  }

  /** 실패 한 줄을 걷는다(메뉴를 다시 열 때 · 바깥을 누를 때 · 그 줄의 Esc). */
  dismiss() {
    if (this.snapshot.failed !== null) this.publish({ failed: null, retrying: false });
  }

  private async pump() {
    if (this.sending) return;
    this.sending = true;
    const epoch = this.epoch;
    let lastOk: PresenceWrite | null = null;
    while (this.waiting !== null && epoch === this.epoch) {
      const intent: Intent = this.waiting;
      this.waiting = null;
      if (lastOk !== null && sameWrite(lastOk, intent.write)) {
        // 바로 앞에서 서버가 같은 값을 받았다: 다시 보낼 것이 없다.
        intent.settle("ok");
        continue;
      }
      let ok = true;
      try {
        await setPresenceStatus(this.workspaceId, intent.write);
      } catch {
        ok = false;
      }
      if (epoch !== this.epoch) {
        // 세션이 끝났다: 늦은 답은 캐시에도 한 줄에도 닿지 않는다.
        intent.settle("ended");
        return;
      }
      // 서버는 방해 금지에서 나올 때 알림 일시 중지를 되돌린다(ADR-0124 증보 2 D8). 성공이든 실패든 규칙은 다시
      // 읽는다: 실패해도 서버가 어디까지 적용했는지 이쪽은 모른다(`useSelfPresenceWrite`와 같다).
      void this.client.invalidateQueries({ queryKey: notificationRulesQueryKey(this.workspaceId) });
      if (ok) {
        lastOk = intent.write;
        if (this.confirmed !== null) this.confirmed = fieldsAfter(this.confirmed, intent.write);
        if (this.waiting === null) this.publish({ failed: null, retrying: false });
        intent.settle("ok");
        continue;
      }
      lastOk = null;
      if (this.waiting !== null) {
        intent.settle("superseded");
        continue;
      }
      this.revert();
      this.publish({
        failed: intent.announce ? intent.write : this.snapshot.failed,
        retrying: false,
      });
      intent.settle("failed");
    }
    this.sending = false;
    if (epoch !== this.epoch) return;
    this.publish({ busy: false });
    // 서버의 방송이 같은 워크스페이스 사람들이 보는 진실이다: 다시 읽어 이 기기를 맞춘다.
    void this.client.invalidateQueries({ queryKey: this.rosterKey });
  }

  /** 본인 행이 아직 이쪽이 칠한 값이면 그 상태 필드만 서버가 받은 마지막 값으로 돌린다. */
  private revert() {
    const confirmed = this.confirmed;
    const painted = this.painted;
    if (confirmed === null || painted === null) return;
    this.client.setQueryData<RosterMember[]>(this.rosterKey, (rows) => {
      if (!rows) return undefined;
      const index = rows.findIndex((row) => uuidEq(row.id, this.selfMemberId));
      if (index < 0 || !sameFields(fieldsOf(rows[index]), painted)) return rows;
      const next = rows.slice();
      next[index] = withFields(rows[index], confirmed);
      return next;
    });
  }

  private end() {
    this.epoch += 1;
    this.sending = false;
    this.waiting?.settle("ended");
    this.waiting = null;
    this.confirmed = null;
    this.painted = null;
    if (this.snapshot !== IDLE) {
      this.snapshot = IDLE;
      for (const listener of this.listeners) listener();
    }
  }
}

const queues = new WeakMap<QueryClient, Map<string, SelfPresenceQueue>>();

function queueFor(client: QueryClient, workspaceId: string, selfMemberId: string): SelfPresenceQueue {
  let byKey = queues.get(client);
  if (!byKey) {
    byKey = new Map();
    queues.set(client, byKey);
  }
  const key = `${workspaceId}\u0000${selfMemberId}`;
  let queue = byKey.get(key);
  if (!queue) {
    queue = new SelfPresenceQueue(client, workspaceId, selfMemberId);
    byKey.set(key, queue);
  }
  return queue;
}

/** 이 워크스페이스 · 본인 · 세션의 쓰기 큐와 그 상태. 프로필 카드 · 방해 금지 기한 창이 같은 큐를 받는다. */
export function useSelfPresenceQueue(workspaceId: string, selfMemberId: string) {
  const client = useQueryClient();
  const queue = queueFor(client, workspaceId, selfMemberId);
  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  return { queue, ...snapshot };
}

/** 프로필 메뉴 「상태 ›」의 고르기와 실패 한 줄. */
export function useSelfPresenceChoice(workspaceId: string, selfMemberId: string) {
  const { queue, failed, retrying } = useSelfPresenceQueue(workspaceId, selfMemberId);

  const choose = useCallback(
    (status: ChoosableStatus) => {
      // 놀고 있을 때 지금 상태를 다시 고른 것이면 쓰지 않는다. 쓰기가 기다리는 동안에는 명부의 표시값으로 버리지 않는다.
      if (!queue.getSnapshot().busy && queue.shownStatus() === status) {
        queue.dismiss();
        return;
      }
      void queue.enqueue({ status }, { announce: true });
    },
    [queue]
  );

  const retry = useCallback(() => {
    const write = queue.getSnapshot().failed;
    if (write !== null) void queue.enqueue(write, { announce: true, retry: true });
  }, [queue]);

  const dismiss = useCallback(() => queue.dismiss(), [queue]);

  return { choose, retry, dismiss, failed: failed !== null, retrying };
}
