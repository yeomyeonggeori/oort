import { afterEach, describe, expect, it, vi } from "vitest";

import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  createDeferred,
  createOutOfOrderQueue,
  loginBody,
  runPermissionLossScenario,
  selfMember,
} from "../testkit";
import { ApiError } from "./api";
import {
  beginGuardedQuery,
  classifyGuardedFailure,
  createGuardedQuery,
  initialGuardedQueryState,
  purgeScope,
  sameSessionStamp,
  settleGuardedDenied,
  settleGuardedError,
  settleGuardedFailure,
  settleGuardedSuccess,
  syncGuardedSession,
  type GuardedQueryState,
  type GuardedSessionStamp,
} from "./guardedQuery";
import { NetworkError } from "./http";
import { nextSessionEpoch } from "./sessionStamp";

const STAMP_A: GuardedSessionStamp = {
  epoch: 1,
  member: "ws-a:m-1",
  server: "https://a.example",
};

function installHostSession(state: {
  memberId: string | null;
  workspaceId: string;
  server: string;
}): void {
  const session: SessionPort = {
    getAccessToken: () => (state.memberId ? "at-1" : null),
    getRefreshToken: () => (state.memberId ? "rt-1" : null),
    getPersistedSession: () => {
      if (!state.memberId) return null;
      const body = loginBody(
        selfMember({ id: state.memberId, workspaceId: state.workspaceId })
      );
      return {
        refreshToken: body.refreshToken,
        realtimeWebSocketUrl: body.realtimeWebSocketUrl,
        member: body.member,
      };
    },
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {
      state.memberId = null;
    },
  };
  installCoreHost({
    apiBase: () => state.server,
    absoluteApiBase: () => state.server,
    buildMode: () => "test",
    session,
  });
}

afterEach(() => {
  resetCoreHost();
});

describe("guardedQuery 기본 전이와 오류 분류 (#7603)", () => {
  it("checking → granted → error → checking → granted 전이를 제공하고 falsy 데이터도 유지한다", () => {
    const s0 = initialGuardedQueryState({ scopeKey: "ch:1", session: STAMP_A });
    expect(s0.status).toBe("checking");
    expect(s0.data).toBeUndefined();
    expect(s0.deniedAtSeq).toBeNull();
    expect(s0.fetching).toBe(false);

    const b1 = beginGuardedQuery<number | null>(s0);
    expect(b1.state.status).toBe("checking");
    expect(b1.state.fetching).toBe(true);

    const r1 = settleGuardedSuccess(b1.state, b1.ticket, 0);
    expect(r1.applied).toBe(true);
    expect(r1.discardReason).toBeNull();
    expect(r1.state).toMatchObject({
      status: "granted",
      data: 0,
      deniedAtSeq: null,
      fetching: false,
    });

    // 같은 범위 재조회 중에는 기존 granted 데이터를 유지한다.
    const b2 = beginGuardedQuery(r1.state);
    expect(b2.state.status).toBe("granted");
    expect(b2.state.data).toBe(0);
    expect(b2.state.fetching).toBe(true);

    const r2 = settleGuardedSuccess(b2.state, b2.ticket, null);
    expect(r2.applied).toBe(true);
    expect(r2.state).toMatchObject({ status: "granted", data: null, fetching: false });

    // 거절 이력이 없는 500 실패는 error 상태로 전이하고 보유 데이터를 비운다.
    const b3 = beginGuardedQuery(r2.state);
    const err500 = new ApiError(500, "internal");
    const r3 = settleGuardedFailure(b3.state, b3.ticket, err500);
    expect(r3.applied).toBe(true);
    expect(r3.state).toMatchObject({
      status: "error",
      data: undefined,
      error: err500,
      deniedStatus: null,
      deniedAtSeq: null,
      fetching: false,
    });

    // error 상태에서 재시도를 시작하면 checking으로 돌아간 뒤 200에서 granted로 복귀한다.
    const b4 = beginGuardedQuery(r3.state);
    expect(b4.state.status).toBe("checking");
    expect(b4.state.fetching).toBe(true);
    const r4 = settleGuardedSuccess(b4.state, b4.ticket, 42);
    expect(r4.applied).toBe(true);
    expect(r4.state).toMatchObject({ status: "granted", data: 42, fetching: false });
  });

  it("401·403·404 ApiError만 권한 거절로 분류하고 500·네트워크 오류·문자열 403 Error는 일반 오류로 분류한다", () => {
    for (const status of [401, 403, 404] as const) {
      expect(classifyGuardedFailure(new ApiError(status, "no"))).toEqual({
        kind: "denied",
        status,
      });
    }

    for (const status of [400, 408, 409, 422, 429, 500, 502, 503, 504] as const) {
      expect(classifyGuardedFailure(new ApiError(status, "fail"))).toEqual({
        kind: "error",
        status,
      });
    }

    expect(classifyGuardedFailure(new NetworkError("unreachable", 15_000))).toEqual({
      kind: "error",
      status: null,
    });
    expect(classifyGuardedFailure(new NetworkError("timeout", 15_000))).toEqual({
      kind: "error",
      status: null,
    });
    // 음성 대조: 메시지에 403/404 글자만 든 일반 Error는 권한 거절이 아니다.
    expect(classifyGuardedFailure(new Error("403"))).toEqual({ kind: "error", status: null });
    expect(classifyGuardedFailure(new Error("404"))).toEqual({ kind: "error", status: null });

    // 선택적 deniedStatuses 재정의도 동작한다.
    expect(classifyGuardedFailure(new ApiError(404, "missing"), [401, 403])).toEqual({
      kind: "error",
      status: 404,
    });
  });
});

describe("권한 상실 잠금(deniedAtSeq) — 음성·양성 대조", () => {
  it.each([401, 403, 404] as const)(
    "200 성공 뒤 %i 거절이 오면 보유 데이터를 즉시 비우고 deniedAtSeq를 고정한다",
    (deniedStatus) => {
      const s0 = initialGuardedQueryState({ scopeKey: "secret", session: STAMP_A });
      const b1 = beginGuardedQuery<string>(s0);
      const granted = settleGuardedSuccess(b1.state, b1.ticket, "secret-payload").state;
      expect(granted).toMatchObject({ status: "granted", data: "secret-payload" });

      const b2 = beginGuardedQuery(granted);
      const denied = settleGuardedFailure(
        b2.state,
        b2.ticket,
        new ApiError(deniedStatus, "denied")
      );
      expect(denied.applied).toBe(true);
      expect(denied.state).toMatchObject({
        status: "denied",
        data: undefined,
        deniedStatus,
        deniedAtSeq: b2.ticket.seq,
        fetching: false,
      });
    }
  );

  it("음성 대조: 거절 전에 시작한 느린 200 응답은 거절 순서와 무관하게 deniedAtSeq에 막혀 부활하지 못한다", () => {
    const s0 = initialGuardedQueryState({ scopeKey: "secret", session: STAMP_A });
    const b1 = beginGuardedQuery<string>(s0);
    const granted = settleGuardedSuccess(b1.state, b1.ticket, "old-secret").state;

    // 경우 A: t2(느린 200) 먼저 시작 → t3(빠른 403) 먼저 도착 → t2(200) 늦게 도착
    const b2 = beginGuardedQuery(granted);
    const b3 = beginGuardedQuery(b2.state);
    const deniedA = settleGuardedFailure(b3.state, b3.ticket, new ApiError(403, "forbidden"));
    expect(deniedA.state).toMatchObject({
      status: "denied",
      data: undefined,
      deniedAtSeq: b3.ticket.seq,
    });

    const stale200A = settleGuardedSuccess(deniedA.state, b2.ticket, "resurrected-a");
    expect(stale200A.applied).toBe(false);
    expect(stale200A.discardReason).toBe("denied_lock");
    expect(stale200A.state.status).toBe("denied");
    expect(stale200A.state.data).toBeUndefined();

    // 경우 B: t2(403) 시작 → t3(거절 도착 전에 시작한 200) 시작 → t2(403) 먼저 도착 → t3(200) 도착
    const b4 = beginGuardedQuery(granted);
    const b5 = beginGuardedQuery(b4.state);
    const deniedB = settleGuardedFailure(b5.state, b4.ticket, new ApiError(404, "not_found"));
    expect(deniedB.applied).toBe(true);
    // 거절 시점에 이미 떠 있던 t5까지 잠그기 위해 deniedAtSeq는 issuedSeq(b5.ticket.seq)에 고정된다.
    expect(deniedB.state).toMatchObject({
      status: "denied",
      data: undefined,
      deniedStatus: 404,
      deniedAtSeq: b5.ticket.seq,
      fetching: false,
    });

    const preDenial200B = settleGuardedSuccess(deniedB.state, b5.ticket, "resurrected-b");
    expect(preDenial200B.applied).toBe(false);
    expect(preDenial200B.discardReason).toBe("denied_lock");
    expect(preDenial200B.state.status).toBe("denied");
    expect(preDenial200B.state.data).toBeUndefined();
  });

  it("음성 대조: 403/404 거절 뒤 후속 500·오프라인 오류가 와도 denied 잠금과 빈 데이터를 유지한다", async () => {
    for (const denial of [403, 404] as const) {
      const query = createGuardedQuery<string>({
        scopeKey: `resource:${denial}`,
        readSessionStamp: () => STAMP_A,
      });

      // 공용 testkit의 200 → 403/404 → 500 권한 상실 시나리오로 검증한다.
      await runPermissionLossScenario(denial, async (status) => {
        await query.run(async () => {
          if (status === 200) return "classified";
          throw new ApiError(status, `http ${status}`);
        });
        const snap = query.getState();
        if (status !== 200) {
          expect(snap.status).toBe("denied");
          expect(snap.data).toBeUndefined();
          expect(snap.deniedStatus).toBe(denial);
          expect(snap.deniedAtSeq).not.toBeNull();
          expect(snap.fetching).toBe(false);
        }
        return snap.status === "granted";
      });

      const lockedAt = query.getState().deniedAtSeq;
      expect(lockedAt).not.toBeNull();

      // 후속 오프라인(unreachable) 및 타임아웃 오류에서도 denied 잠금·빈 데이터 유지.
      for (const failure of [
        new NetworkError("unreachable", 15_000),
        new NetworkError("timeout", 15_000),
      ]) {
        const res = await query.run(async () => {
          throw failure;
        });
        expect(res.applied).toBe(false);
        expect(res.discardReason).toBe("denied_lock");
        expect(query.getState()).toMatchObject({
          status: "denied",
          data: undefined,
          deniedStatus: denial,
          deniedAtSeq: lockedAt,
          fetching: false,
        });
      }
    }
  });

  it("양성 대조: 거절 이후 새로 시작한 서버 200 응답만 denied 잠금을 풀고 granted로 복귀한다", () => {
    const s0 = initialGuardedQueryState({ scopeKey: "secret", session: STAMP_A });
    const b1 = beginGuardedQuery<string>(s0);
    const granted1 = settleGuardedSuccess(b1.state, b1.ticket, "v1").state;

    const b2 = beginGuardedQuery(granted1);
    const denied = settleGuardedFailure(b2.state, b2.ticket, new ApiError(403, "forbidden")).state;
    expect(denied.deniedAtSeq).toBe(b2.ticket.seq);

    // 거절 후 500 실패를 한 번 거쳐도 잠금은 유지된다.
    const b3 = beginGuardedQuery(denied);
    expect(b3.state.status).toBe("denied");
    expect(b3.state.fetching).toBe(true);
    const stillDenied = settleGuardedError(b3.state, b3.ticket, new ApiError(500, "boom")).state;
    expect(stillDenied).toMatchObject({
      status: "denied",
      data: undefined,
      deniedAtSeq: b2.ticket.seq,
      fetching: false,
    });

    // 거절 이후 새로 시작한 요청이 서버 200으로 응답하면 granted로 복귀한다.
    const b4 = beginGuardedQuery(stillDenied);
    expect(b4.ticket.seq).toBeGreaterThan(b2.ticket.seq);
    expect(b4.state.status).toBe("denied");
    expect(b4.state.data).toBeUndefined();

    const recovered = settleGuardedSuccess(b4.state, b4.ticket, "v2-fresh");
    expect(recovered.applied).toBe(true);
    expect(recovered.discardReason).toBeNull();
    expect(recovered.state).toMatchObject({
      status: "granted",
      data: "v2-fresh",
      deniedStatus: null,
      deniedAtSeq: null,
      fetching: false,
    });
  });

  it("음성 대조: 거절 이후 재시도에서도 새로 403이 오면 deniedAtSeq가 전진해 이전 재시도 200을 막는다", () => {
    const s0 = initialGuardedQueryState({ scopeKey: "secret", session: STAMP_A });
    const b1 = beginGuardedQuery<string>(s0);
    const denied1 = settleGuardedDenied(b1.state, b1.ticket, 403).state;

    const b2 = beginGuardedQuery(denied1);
    const b3 = beginGuardedQuery(b2.state);
    const denied2 = settleGuardedDenied(b3.state, b3.ticket, 404);
    expect(denied2.applied).toBe(true);
    expect(denied2.state.deniedAtSeq).toBe(b3.ticket.seq);
    expect(denied2.state.deniedStatus).toBe(404);

    const late200 = settleGuardedSuccess(denied2.state, b2.ticket, "stale-retry");
    expect(late200.applied).toBe(false);
    expect(late200.discardReason).toBe("denied_lock");
    expect(late200.state.status).toBe("denied");
  });

  it.each(["fail", "settleFailure", "run"] as const)(
    "컨트롤러 공개 실패 경로(%s)가 403·404 거절과 일반 500 오류를 구별한다",
    async (failurePath) => {
      // 1. 403 · 404 음성 대조: 같은 범위에 두 요청이 떠 있을 때 먼저 발급한 요청의 거절이
      //    기존 데이터를 비우고 거절 전에 시작한 나머지 200도 denied_lock으로 막는다.
      for (const deniedStatus of [403, 404] as const) {
        const query = createGuardedQuery<string>({
          scopeKey: `secret:${failurePath}:${deniedStatus}`,
          readSessionStamp: () => STAMP_A,
        });

        await query.run(async () => "secret-payload");
        expect(query.getState()).toMatchObject({ status: "granted", data: "secret-payload" });

        if (failurePath === "run") {
          const d1 = createDeferred<string>();
          const d2 = createDeferred<string>();
          const p1 = query.run(() => d1.promise);
          const p2 = query.run(() => d2.promise);

          d1.reject(new ApiError(deniedStatus, `http ${deniedStatus}`));
          const deniedRes = await p1;
          expect(deniedRes.applied).toBe(true);
          expect(deniedRes.discardReason).toBeNull();
          expect(query.getState()).toMatchObject({
            status: "denied",
            data: undefined,
            deniedStatus,
            fetching: false,
          });
          const lockedAt = query.getState().deniedAtSeq;
          expect(lockedAt).not.toBeNull();

          d2.resolve("pre-denial-200");
          const stale200 = await p2;
          expect(stale200.applied).toBe(false);
          expect(stale200.discardReason).toBe("denied_lock");
          expect(query.getState()).toMatchObject({
            status: "denied",
            data: undefined,
            deniedStatus,
            deniedAtSeq: lockedAt,
          });
        } else {
          const t1 = query.begin();
          const t2 = query.begin();
          const deniedRes = query[failurePath](
            t1,
            new ApiError(deniedStatus, `http ${deniedStatus}`)
          );
          expect(deniedRes.applied).toBe(true);
          expect(deniedRes.discardReason).toBeNull();
          expect(query.getState()).toMatchObject({
            status: "denied",
            data: undefined,
            deniedStatus,
            deniedAtSeq: t2.seq,
            fetching: false,
          });

          const stale200 = query.succeed(t2, "pre-denial-200");
          expect(stale200.applied).toBe(false);
          expect(stale200.discardReason).toBe("denied_lock");
          expect(query.getState()).toMatchObject({
            status: "denied",
            data: undefined,
            deniedStatus,
            deniedAtSeq: t2.seq,
          });
        }
      }

      // 2. 일반 500 대조 A: 두 요청이 떠 있을 때 앞선 요청의 500은 거절 잠금 없이 stale_seq로 폐기되고 뒤 200이 적용된다.
      const concurrent500 = createGuardedQuery<string>({
        scopeKey: `concurrent500:${failurePath}`,
        readSessionStamp: () => STAMP_A,
      });
      await concurrent500.run(async () => "initial-data");

      if (failurePath === "run") {
        const d1 = createDeferred<string>();
        const d2 = createDeferred<string>();
        const p1 = concurrent500.run(() => d1.promise);
        const p2 = concurrent500.run(() => d2.promise);

        d1.reject(new ApiError(500, "internal"));
        const errRes = await p1;
        expect(errRes.applied).toBe(false);
        expect(errRes.discardReason).toBe("stale_seq");
        expect(concurrent500.getState()).toMatchObject({
          status: "granted",
          data: "initial-data",
          deniedStatus: null,
          deniedAtSeq: null,
          fetching: true,
        });

        d2.resolve("fresh-after-500");
        const okRes = await p2;
        expect(okRes.applied).toBe(true);
        expect(concurrent500.getState()).toMatchObject({
          status: "granted",
          data: "fresh-after-500",
          fetching: false,
        });
      } else {
        const t1 = concurrent500.begin();
        const t2 = concurrent500.begin();
        const errRes = concurrent500[failurePath](t1, new ApiError(500, "internal"));
        expect(errRes.applied).toBe(false);
        expect(errRes.discardReason).toBe("stale_seq");
        expect(concurrent500.getState()).toMatchObject({
          status: "granted",
          data: "initial-data",
          deniedStatus: null,
          deniedAtSeq: null,
          fetching: true,
        });

        const okRes = concurrent500.succeed(t2, "fresh-after-500");
        expect(okRes.applied).toBe(true);
        expect(concurrent500.getState()).toMatchObject({
          status: "granted",
          data: "fresh-after-500",
          fetching: false,
        });
      }

      // 3. 일반 500 대조 B: 최신 단일 요청의 500은 denied가 아니라 error 상태로 전이한다.
      const single500 = createGuardedQuery<string>({
        scopeKey: `single500:${failurePath}`,
        readSessionStamp: () => STAMP_A,
      });
      await single500.run(async () => "initial-data");
      const err500 = new ApiError(500, "internal");
      const singleRes =
        failurePath === "run"
          ? await single500.run(async () => {
              throw err500;
            })
          : single500[failurePath](single500.begin(), err500);
      expect(singleRes.applied).toBe(true);
      expect(singleRes.discardReason).toBeNull();
      expect(single500.getState()).toMatchObject({
        status: "error",
        data: undefined,
        error: err500,
        deniedStatus: null,
        deniedAtSeq: null,
        fetching: false,
      });
    }
  );
});

describe("늦은 응답 · 필터/범위 전환 폐기 — 음성·양성 대조", () => {
  it("음성 대조: 같은 범위의 역순 200 응답에서 늦게 도착한 앞선 응답을 폐기한다", async () => {
    const queue = createOutOfOrderQueue<string>();
    const query = createGuardedQuery<string>({
      scopeKey: "channel:1",
      readSessionStamp: () => STAMP_A,
    });

    const first = query.run(() => queue.request());
    const second = query.run(() => queue.request());

    queue.second.resolve("newer");
    const r2 = await second;
    expect(r2.applied).toBe(true);
    expect(query.getState()).toMatchObject({ status: "granted", data: "newer", fetching: false });

    queue.first.resolve("older");
    const r1 = await first;
    expect(r1.applied).toBe(false);
    expect(r1.discardReason).toBe("stale_seq");
    expect(query.getState()).toMatchObject({ status: "granted", data: "newer", fetching: false });
  });

  it("음성 대조: 이미 새 요청에 대체된 앞선 200·500은 먼저 도착해도 폐기하고, 새 200 뒤 늦은 403도 폐기한다", () => {
    const s0 = initialGuardedQueryState({ scopeKey: "list", session: STAMP_A });
    const b1 = beginGuardedQuery<string>(s0);
    const b2 = beginGuardedQuery(b1.state);

    // t1이 먼저 도착해도 t2가 이미 시작됐으므로 t1의 200·500은 폐기하고 fetching을 유지한다.
    const superseded200 = settleGuardedSuccess(b2.state, b1.ticket, "stale");
    expect(superseded200.applied).toBe(false);
    expect(superseded200.discardReason).toBe("stale_seq");
    expect(superseded200.state.status).toBe("checking");
    expect(superseded200.state.fetching).toBe(true);

    const superseded500 = settleGuardedError(b2.state, b1.ticket, new ApiError(500, "old-err"));
    expect(superseded500.applied).toBe(false);
    expect(superseded500.discardReason).toBe("stale_seq");
    expect(superseded500.state.status).toBe("checking");
    expect(superseded500.state.fetching).toBe(true);

    // 양성 대조: 최신 t2의 200은 적용된다.
    const r2 = settleGuardedSuccess(b2.state, b2.ticket, "fresh");
    expect(r2.applied).toBe(true);
    expect(r2.state).toMatchObject({ status: "granted", data: "fresh", fetching: false });

    // 음성 대조: 최신 t2가 이미 정착한 뒤 도착한 앞선 t1의 403은 최신 granted를 덮어쓰지 못한다.
    const late403 = settleGuardedDenied(r2.state, b1.ticket, 403);
    expect(late403.applied).toBe(false);
    expect(late403.discardReason).toBe("stale_seq");
    expect(late403.state).toMatchObject({ status: "granted", data: "fresh" });
  });

  it("필터/범위 전환 시 이전 범위 데이터를 즉시 비우고, 이전 범위의 200·403 및 왕복 복귀 뒤 구응답까지 폐기한다", async () => {
    const query = createGuardedQuery<string>({
      scopeKey: "filter:all",
      readSessionStamp: () => STAMP_A,
    });

    // 1. filter:all 성공
    await query.run(async () => "all-items");
    expect(query.getState()).toMatchObject({
      status: "granted",
      data: "all-items",
      scopeKey: "filter:all",
    });

    // 2. filter:all 재조회 시작 뒤 filter:unread로 전환
    const slowAll = createDeferred<string>();
    const signals: AbortSignal[] = [];
    const oldRun = query.run(({ signal }) => {
      signals.push(signal);
      return slowAll.promise;
    });

    const unread = createDeferred<string>();
    const newRun = query.run(() => unread.promise, { scopeKey: "filter:unread" });

    // 전환 즉시 이전 데이터는 비워지고 이전 AbortSignal은 중단된다.
    expect(query.getState()).toMatchObject({
      status: "checking",
      data: undefined,
      scopeKey: "filter:unread",
      fetching: true,
    });
    expect(signals[0]?.aborted).toBe(true);

    // 이전 범위에서 403이 와도 새 범위(filter:unread)를 denied로 잠그지 않는다.
    slowAll.reject(new ApiError(403, "old-scope-forbidden"));
    const oldResult = await oldRun;
    expect(oldResult.applied).toBe(false);
    expect(oldResult.discardReason).toBe("scope_mismatch");
    expect(query.getState()).toMatchObject({
      status: "checking",
      data: undefined,
      scopeKey: "filter:unread",
      fetching: true,
    });

    // 양성 대조: 새 범위(filter:unread)의 200은 정상 적용된다.
    unread.resolve("unread-items");
    const newResult = await newRun;
    expect(newResult.applied).toBe(true);
    expect(query.getState()).toMatchObject({
      status: "granted",
      data: "unread-items",
      scopeKey: "filter:unread",
      fetching: false,
    });

    // 3. A → B → A 왕복 복귀 뒤 첫 방문의 지연 응답도 scopeEpoch 차이로 폐기된다.
    const s0 = initialGuardedQueryState({ scopeKey: "filter:all", session: STAMP_A });
    const visit1 = beginGuardedQuery<string>(s0, { scopeKey: "filter:all" });
    const visitB = beginGuardedQuery(visit1.state, { scopeKey: "filter:unread" });
    const visit2 = beginGuardedQuery(visitB.state, { scopeKey: "filter:all" });

    const staleVisit1 = settleGuardedSuccess(visit2.state, visit1.ticket, "from-first-visit");
    expect(staleVisit1.applied).toBe(false);
    expect(staleVisit1.discardReason).toBe("scope_mismatch");
    expect(staleVisit1.state.data).toBeUndefined();

    // 양성 대조: 현재 방문(visit2)의 200은 정상 적용된다.
    const validVisit2 = settleGuardedSuccess(visit2.state, visit2.ticket, "from-second-visit");
    expect(validVisit2.applied).toBe(true);
    expect(validVisit2.state).toMatchObject({ status: "granted", data: "from-second-visit" });
  });
});

describe("세션 경계(sessionStamp: epoch · member · server)와 purgeScope — 음성·양성 대조", () => {
  it("epoch · member · server 중 하나라도 달라지면 진행 중 응답(200·403·500)을 모두 폐기하고 보유 데이터를 비운다", () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly next: GuardedSessionStamp }> = [
      { label: "epoch 증가", next: { ...STAMP_A, epoch: STAMP_A.epoch + 1 } },
      { label: "member 변경", next: { ...STAMP_A, member: "ws-b:m-2" } },
      { label: "로그아웃(member null)", next: { ...STAMP_A, member: null } },
      { label: "server 변경", next: { ...STAMP_A, server: "https://b.example" } },
    ];

    for (const testCase of cases) {
      expect(sameSessionStamp(STAMP_A, testCase.next)).toBe(false);

      const s0 = initialGuardedQueryState({ scopeKey: "inbox", session: STAMP_A });
      const b1 = beginGuardedQuery<string>(s0, { session: STAMP_A });
      const granted = settleGuardedSuccess(
        b1.state,
        b1.ticket,
        "session-a-secret",
        STAMP_A
      ).state;
      const b2 = beginGuardedQuery(granted, { session: STAMP_A });

      // 200 · 403 · 500 모두 폐기되고, 상태는 새 세션의 checking(빈 데이터)으로 초기화된다.
      const res200 = settleGuardedSuccess(b2.state, b2.ticket, "late-a-200", testCase.next);
      expect(res200.applied, testCase.label).toBe(false);
      expect(res200.discardReason, testCase.label).toBe("session_mismatch");
      expect(res200.state, testCase.label).toMatchObject({
        status: "checking",
        data: undefined,
        deniedAtSeq: null,
        session: testCase.next,
        fetching: false,
      });

      const res403 = settleGuardedDenied(b2.state, b2.ticket, 403, undefined, testCase.next);
      expect(res403.applied, testCase.label).toBe(false);
      expect(res403.discardReason, testCase.label).toBe("session_mismatch");
      expect(res403.state.status, testCase.label).toBe("checking");

      const res500 = settleGuardedError(b2.state, b2.ticket, new Error("500"), testCase.next);
      expect(res500.applied, testCase.label).toBe(false);
      expect(res500.discardReason, testCase.label).toBe("session_mismatch");
      expect(res500.state.status, testCase.label).toBe("checking");
    }

    // 양성 대조: epoch · member · server가 모두 같으면(새 객체 복제본 포함) 정상 적용된다.
    const sameCopy: GuardedSessionStamp = { ...STAMP_A };
    expect(sameSessionStamp(STAMP_A, sameCopy)).toBe(true);
    const s0 = initialGuardedQueryState({ scopeKey: "inbox", session: STAMP_A });
    const b1 = beginGuardedQuery<string>(s0, { session: STAMP_A });
    const ok = settleGuardedSuccess(b1.state, b1.ticket, "still-same-session", sameCopy);
    expect(ok.applied).toBe(true);
    expect(ok.state).toMatchObject({ status: "granted", data: "still-same-session" });
  });

  it("순수 함수 기본 호출(세션 인자 생략)에서도 세대가 바뀌면 옛 응답을 버리고, 그대로면 받는다", () => {
    installHostSession({
      memberId: "m-default",
      workspaceId: "ws-default",
      server: "https://default.test",
    });

    // 양성 대조: 세대가 그대로인 기본 호출은 정상적으로 granted가 된다.
    const s0 = initialGuardedQueryState({ scopeKey: "inbox" });
    const b1 = beginGuardedQuery<string>(s0);
    const sameEpoch = settleGuardedSuccess(b1.state, b1.ticket, "same-epoch-data");
    expect(sameEpoch.applied).toBe(true);
    expect(sameEpoch.discardReason).toBeNull();
    expect(sameEpoch.state).toMatchObject({
      status: "granted",
      data: "same-epoch-data",
      fetching: false,
    });

    // 음성 대조(응답 시점): 요청 시작 뒤 세대가 바뀌면 세션 인자를 생략한 settle 호출이 옛 응답을 모두 버린다.
    const b2 = beginGuardedQuery(sameEpoch.state);
    nextSessionEpoch();

    const stale200 = settleGuardedSuccess(b2.state, b2.ticket, "stale-epoch-200");
    expect(stale200.applied).toBe(false);
    expect(stale200.discardReason).toBe("session_mismatch");
    expect(stale200.state).toMatchObject({
      status: "checking",
      data: undefined,
      fetching: false,
    });
    expect(stale200.state.session.epoch).toBe(b2.ticket.session.epoch + 1);

    const stale403 = settleGuardedDenied(b2.state, b2.ticket, 403);
    expect(stale403.applied).toBe(false);
    expect(stale403.discardReason).toBe("session_mismatch");
    expect(stale403.state).toMatchObject({ status: "checking", data: undefined });

    const stale500 = settleGuardedError(b2.state, b2.ticket, new ApiError(500, "old-err"));
    expect(stale500.applied).toBe(false);
    expect(stale500.discardReason).toBe("session_mismatch");
    expect(stale500.state).toMatchObject({ status: "checking", data: undefined });

    const staleFailure = settleGuardedFailure(
      b2.state,
      b2.ticket,
      new ApiError(403, "old-403")
    );
    expect(staleFailure.applied).toBe(false);
    expect(staleFailure.discardReason).toBe("session_mismatch");
    expect(staleFailure.state).toMatchObject({ status: "checking", data: undefined });

    // 음성 대조(시작 시점): 세대가 바뀐 뒤 세션 인자를 생략한 beginGuardedQuery는 기존 데이터를 비우고 새 세대 티켓을 발급한다.
    const b3 = beginGuardedQuery(sameEpoch.state);
    expect(b3.state).toMatchObject({
      status: "checking",
      data: undefined,
      fetching: true,
    });
    expect(b3.ticket.session.epoch).toBe(sameEpoch.state.session.epoch + 1);

    const purged = purgeScope(sameEpoch.state);
    expect(purged.session.epoch).toBe(sameEpoch.state.session.epoch + 1);

    // 양성 대조: 새 세대에서 기본 호출로 시작한 요청의 200은 정상 적용된다.
    const fresh = settleGuardedSuccess(b3.state, b3.ticket, "new-epoch-data");
    expect(fresh.applied).toBe(true);
    expect(fresh.discardReason).toBeNull();
    expect(fresh.state).toMatchObject({
      status: "granted",
      data: "new-epoch-data",
      fetching: false,
    });
  });

  it("실제 코어 sessionStamp() · nextSessionEpoch()와 연동해 세션 전환·재로그인 응답을 차단한다", async () => {
    const hostState = { memberId: "m-a" as string | null, workspaceId: "ws-a", server: "https://a.test" };
    installHostSession(hostState);

    const query = createGuardedQuery<string>({ scopeKey: "settings" });
    const snapshots: Array<GuardedQueryState<string>> = [];
    const unsubscribe = query.subscribe((next) => snapshots.push(next));

    await query.run(async () => "a-settings");
    expect(query.getState()).toMatchObject({ status: "granted", data: "a-settings" });

    // 진행 중 요청이 떠 있는 상태에서 같은 계정 재로그인(epoch만 증가) 시나리오
    const inFlight = createDeferred<string>();
    const pendingRun = query.run(() => inFlight.promise);
    nextSessionEpoch();

    // getState()가 즉시 옛 세션 데이터를 숨기고 같은 참조를 안정적으로 유지한다.
    const snapAfterEpoch1 = query.getState();
    const snapAfterEpoch2 = query.getState();
    expect(snapAfterEpoch1).toBe(snapAfterEpoch2);
    expect(snapAfterEpoch1).toMatchObject({ status: "checking", data: undefined });

    // syncSession() 호출 시 구독자에게 1회 알림이 전달되고 반복 호출은 중복 알림이 없다.
    const countBeforeSync = snapshots.length;
    query.syncSession();
    query.syncSession();
    expect(snapshots.length).toBe(countBeforeSync + 1);
    expect(snapshots[snapshots.length - 1]).toBe(snapAfterEpoch1);

    // 이전 epoch에서 시작한 200 응답은 폐기된다.
    inFlight.resolve("stale-prev-epoch");
    const lateResult = await pendingRun;
    expect(lateResult.applied).toBe(false);
    expect(lateResult.discardReason).toBe("session_mismatch");
    expect(query.getState()).toMatchObject({ status: "checking", data: undefined });

    // 양성 대조: 새 epoch에서 새로 시작한 200은 정상 적용된다.
    const freshResult = await query.run(async () => "new-epoch-settings");
    expect(freshResult.applied).toBe(true);
    expect(query.getState()).toMatchObject({ status: "granted", data: "new-epoch-settings" });

    // 다른 계정 + 다른 서버로 전환 시에도 즉시 비워진다.
    hostState.memberId = "m-b";
    hostState.workspaceId = "ws-b";
    hostState.server = "https://b.test";
    expect(query.getState()).toMatchObject({ status: "checking", data: undefined });

    unsubscribe();
  });

  it("purgeScope는 진행 중이던 이전 응답을 모두 폐기하고(abort 무시 포함) 이후 새 200만 받는다", async () => {
    const query = createGuardedQuery<string>({
      scopeKey: "channel:1",
      readSessionStamp: () => STAMP_A,
    });

    // 1. 먼저 granted 상태에 데이터를 적재한다.
    await query.run(async () => "before-purge");
    expect(query.getState()).toMatchObject({ status: "granted", data: "before-purge" });

    // 2. 두 요청이 진행 중일 때 purgeScope를 호출한다.
    const pending200 = createDeferred<string>();
    const pending403 = createDeferred<string>();
    const aborted = vi.fn();

    const r1 = query.run(({ signal }) => {
      signal.addEventListener("abort", aborted);
      return pending200.promise;
    });
    const r2 = query.run(({ signal }) => {
      signal.addEventListener("abort", aborted);
      return pending403.promise;
    });

    const purged = query.purgeScope();
    expect(purged).toMatchObject({
      status: "checking",
      data: undefined,
      deniedAtSeq: null,
      fetching: false,
    });
    expect(aborted).toHaveBeenCalledTimes(2);

    // 호출자가 abort를 무시하고 200 또는 403으로 정착해도 모두 폐기된다.
    pending200.resolve("stale-after-purge");
    pending403.reject(new ApiError(403, "stale-denied-after-purge"));
    const [res1, res2] = await Promise.all([r1, r2]);

    expect(res1.applied).toBe(false);
    expect(res1.discardReason).toBe("scope_mismatch");
    expect(res2.applied).toBe(false);
    expect(res2.discardReason).toBe("scope_mismatch");
    expect(query.getState()).toMatchObject({
      status: "checking",
      data: undefined,
      deniedAtSeq: null,
      fetching: false,
    });

    // 양성 대조: purgeScope 이후 새로 시작한 200은 정상적으로 granted가 된다.
    const fresh = await query.run(async () => "after-purge-fresh");
    expect(fresh.applied).toBe(true);
    expect(query.getState()).toMatchObject({
      status: "granted",
      data: "after-purge-fresh",
      fetching: false,
    });
  });

  it("순수 purgeScope와 syncGuardedSession은 불변성을 지키고 미변경 시 같은 참조를 유지한다", () => {
    const s0 = initialGuardedQueryState({ scopeKey: "k1", session: STAMP_A });
    expect(syncGuardedSession(s0, STAMP_A)).toBe(s0);

    const b1 = beginGuardedQuery<string>(s0);
    const denied = settleGuardedDenied(b1.state, b1.ticket, 403).state;
    const purged = purgeScope(denied, { scopeKey: "k2" });
    expect(purged).toMatchObject({
      status: "checking",
      data: undefined,
      deniedAtSeq: null,
      scopeKey: "k2",
      scopeEpoch: denied.scopeEpoch + 1,
      minValidSeq: denied.issuedSeq,
    });

    // 이전 상태 객체는 변하지 않았다.
    expect(denied.status).toBe("denied");
    expect(denied.deniedAtSeq).toBe(1);
  });
});
