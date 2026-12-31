// =============================================================================
// 고른 도구를 차례로 내 에이전트로 잇는 순서 (#8091, ADR-0193 D24 · D25).
//
// 「계속」 한 번이 고른 도구를 모두 잇는다: 상태 확인 → (필요하면) 공식 로그인 → 별칭 켜기 →
// 남은 걸음 다시 읽기. Codex의 전용 자리 로그인은 등록 뒤 사람이 직접 연다. 하나가
// 실패하면 적어 두고 다음으로 간다.
//
// 이 모듈이 아는 것은 셸 상태 명령의 세 값과 서버의 별칭뿐이다. 로그인 PTY는 컨트롤러가 들고,
// 여기서는 그 상태(기다림 · 확인 · 연결됨 · 실패)만 읽는다. 터미널의 글 · 입력은 보지 않는다.
//
// 회차(`token`): 취소 · 계정 바뀜 · 다시 시도는 회차를 올린다. 늦게 온 답은 회차가 달라 버린다.
// =============================================================================

import type { LocalHarnessId, LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import { PERSONAL_HARNESS_WIRE, personalAgentErrorKey } from "@momo/core/features/ai/harnessCard";
import type { HarnessLoginFailure } from "@momo/core/features/onboarding/harnessLogin";
import { isPersonalAgentServerBlockedError } from "@momo/core/features/onboarding/localAgentStage";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import {
  PersonalAgentError,
  type PersonalAgentListResult,
  type PersonalAgentPort,
} from "@/features/aiHub/tools/personalAgentPort";
import type { LoginController } from "./loginController";

export type ConnectFailure =
  | { readonly kind: HarnessLoginFailure }
  /** 상태 명령이 답하지 않았다. */
  | { readonly kind: "status-unknown" }
  /** 그 사이 도구가 사라졌다. */
  | { readonly kind: "not-installed" }
  /** 기본 별칭을 이미 다른 사람이 쓴다. 이름은 사람이 정한다. */
  | { readonly kind: "alias-taken" }
  | { readonly kind: "register"; readonly errorKey: PlainMessageKey };

export type ConnectStep =
  | { readonly kind: "queued" }
  | { readonly kind: "checking" }
  | { readonly kind: "login"; readonly controller: LoginController }
  | { readonly kind: "registering"; readonly controller: LoginController | null }
  | { readonly kind: "linked" }
  | { readonly kind: "failed"; readonly failure: ConnectFailure; readonly controller: LoginController | null };

export interface ConnectRunState {
  /** 지금 잇는 중인가. 끝났거나 멈췄으면 false. */
  readonly active: boolean;
  readonly current: LocalHarnessId | null;
  readonly order: readonly LocalHarnessId[];
  readonly steps: Readonly<Partial<Record<LocalHarnessId, ConnectStep>>>;
}

export type EnableOutcome =
  | { readonly ok: true; readonly listed: PersonalAgentListResult }
  | { readonly ok: false; readonly stop: "server-blocked" | "forbidden" }
  | { readonly ok: false; readonly stop: null; readonly failure: ConnectFailure };

export interface ConnectRunDeps {
  detect: () => Promise<readonly LocalHarnessProbe[]>;
  createLogin: (harness: LocalHarnessId) => LoginController;
  /** 서버에 켜진 내 별칭이 이미 있는가. */
  isEnabled: (harness: LocalHarnessId) => Promise<boolean>;
  enable: (harness: LocalHarnessId) => Promise<EnableOutcome>;
  /** 별칭이 선 뒤 남은 걸음의 재료를 처음부터 다시 읽는다. */
  settle: (harness: LocalHarnessId) => Promise<void>;
  /** 시작한 때의 계정 · 서버가 그대로인지 묻는 손을 만든다. */
  pinSession: () => () => boolean;
  /** 이 서버 · 권한에서는 개인 에이전트를 켤 수 없다. 장이 그 화면으로 바뀐다. */
  onStopped: (reason: "server-blocked" | "forbidden") => void;
}

export interface ConnectRun {
  getState: () => ConnectRunState;
  subscribe: (listener: () => void) => () => void;
  /** 고른 도구를 차례로 잇는다. */
  start: (selected: readonly LocalHarnessId[]) => void;
  /** 한 도구만 다시. 다른 도구의 결과는 그대로다. */
  retry: (harness: LocalHarnessId) => void;
  /** 이미 켠 Codex 별칭의 마지막 걸음. 로그인 단추에서만 부른다. */
  loginCodex: (controller: LoginController) => void;
  /** 브라우저 · 다른 터미널에서 돌아왔다. */
  returned: () => void;
  /** 멈추고 로그인 CLI를 끝낸다. 이미 켜진 별칭은 남는다. 다시 시작할 수 있다. */
  cancel: () => void;
}

const IDLE: ConnectRunState = { active: false, current: null, order: [], steps: {} };

/** 다른 터미널에서 로그인하고 돌아오면 저절로 이어지는 실패. */
function resumesOnReturn(failure: ConnectFailure): boolean {
  return (
    failure.kind === "timeout" ||
    failure.kind === "not-logged-in" ||
    failure.kind === "spawn" ||
    failure.kind === "status-unknown"
  );
}

const probeOf = (probes: readonly LocalHarnessProbe[], id: LocalHarnessId) =>
  probes.find((probe) => probe.id === id);

export function createConnectRun(deps: ConnectRunDeps): ConnectRun {
  let state: ConnectRunState = IDLE;
  let token = 0;
  const listeners = new Set<() => void>();

  const set = (next: ConnectRunState) => {
    state = next;
    listeners.forEach((listener) => listener());
  };

  const controllerOf = (step: ConnectStep | undefined): LoginController | null =>
    step?.kind === "login" || step?.kind === "registering" || step?.kind === "failed" ? step.controller : null;

  const run = async (selected: readonly LocalHarnessId[], kept: ConnectRunState["steps"]) => {
    if (selected.length === 0) return;
    const mine = ++token;
    const sameSession = deps.pinSession();
    // 계정이나 서버가 바뀌었으면 그 자리에서 멈추고 치운다.
    const live = (): boolean => {
      if (mine !== token) return false;
      if (sameSession()) return true;
      api.cancel();
      return false;
    };
    const step = (id: LocalHarnessId, next: ConnectStep) =>
      set({ ...state, current: id, steps: { ...state.steps, [id]: next } });

    const first = selected[0]!;
    const queued: Partial<Record<LocalHarnessId, ConnectStep>> = { ...kept };
    for (const id of selected) queued[id] = { kind: "queued" };
    queued[first] = { kind: "checking" };
    set({
      active: true,
      current: first,
      order: [...Object.keys(kept).filter((id) => !selected.includes(id as LocalHarnessId)), ...selected] as LocalHarnessId[],
      steps: queued,
    });

    let probes: readonly LocalHarnessProbe[];
    try {
      probes = await deps.detect();
    } catch {
      probes = selected.map((id) => ({ id, installed: true, auth: "unknown" as const }));
    }
    if (!live()) return;
    for (const id of selected) {
      let controller: LoginController | null = null;
      const fail = (failure: ConnectFailure) => step(id, { kind: "failed", failure, controller });
      step(id, { kind: "checking" });

      let probe = probeOf(probes, id);
      if (!probe?.installed) {
        fail({ kind: "not-installed" });
        continue;
      }
      let enabled: boolean;
      try {
        enabled = await deps.isEnabled(id);
      } catch {
        enabled = false;
      }
      if (!live()) return;
      // A3a: the default Codex login is irrelevant, even for a new alias.
      const needsLocalLogin = id !== "codex";
      if (needsLocalLogin && probe.auth === "unknown") {
        try {
          probe = probeOf(await deps.detect(), id);
        } catch {
          probe = undefined;
        }
        if (!live()) return;
        if (probe === undefined || probe.auth === "unknown") {
          fail({ kind: "status-unknown" });
          continue;
        }
      }
      if (needsLocalLogin && probe.auth === "needs_login") {
        const login = deps.createLogin(id);
        controller = login;
        step(id, { kind: "login", controller: login });
        const verdict = await new Promise<HarnessLoginFailure | "connected">((resolve) => {
          const read = () => {
            const { status } = login.getState();
            if (status.phase === "connected") resolve("connected");
            else if (status.phase === "failed") resolve(status.reason);
          };
          // 컨트롤러를 치우면 듣는 이도 지워진다(취소한 회차는 여기서 멈춘 채 버려진다).
          login.subscribe(read);
          login.open();
          read();
        });
        if (!live()) return;
        if (verdict !== "connected") {
          fail({ kind: verdict });
          continue;
        }
      }

      step(id, { kind: "registering", controller });
      if (!enabled) {
        const outcome = await deps.enable(id);
        if (!live()) return;
        if (!outcome.ok && outcome.stop !== null) {
          const reason = outcome.stop;
          api.cancel();
          deps.onStopped(reason);
          return;
        }
        if (!outcome.ok) {
          fail(outcome.failure);
          continue;
        }
      }
      await deps.settle(id).catch(() => undefined);
      if (!live()) return;
      step(id, { kind: "linked" });
      controller?.dispose();
    }
    set({ ...state, active: false });
  };

  const api: ConnectRun = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(selected) {
      if (state.active) return;
      for (const step of Object.values(state.steps)) controllerOf(step)?.dispose();
      void run(selected, {});
    },
    retry(harness) {
      if (state.active) return;
      controllerOf(state.steps[harness])?.dispose();
      const { [harness]: _again, ...kept } = state.steps;
      void run([harness], kept);
    },
    loginCodex(controller) {
      if (state.active) return;
      const mine = ++token;
      const sameSession = deps.pinSession();
      const before = state;
      set({
        ...before, active: true, current: "codex",
        steps: { ...before.steps, codex: { kind: "login", controller } },
      });
      controller.subscribe(() => {
        const { phase } = controller.getState().status;
        if (token !== mine || (phase !== "connected" && phase !== "failed")) return;
        // The alias was already enabled. Return to the same readiness card
        // even on timeout. Only the list and the other steps can finish it.
        if (!sameSession()) return api.cancel();
        controller.dispose();
        set(before);
      });
      controller.open();
    },
    returned() {
      if (state.active) {
        const now = state.current === null ? undefined : state.steps[state.current];
        if (now?.kind === "login") void now.controller.recheck();
        return;
      }
      const waiting = state.order.find((id) => {
        const step = state.steps[id];
        return id !== "codex" && step?.kind === "failed" && resumesOnReturn(step.failure);
      });
      if (waiting === undefined) return;
      const mine = token;
      void deps.detect().then(
        (probes) => {
          if (mine !== token || state.active) return;
          if (probeOf(probes, waiting)?.auth === "logged_in") api.retry(waiting);
        },
        () => undefined
      );
    },
    cancel() {
      token += 1;
      const steps = Object.values(state.steps);
      set(IDLE);
      for (const step of steps) controllerOf(step)?.dispose();
    },
  };
  return api;
}

/**
 * 별칭을 켜고 서버 목록에서 켜진 것을 확인한다. 만들었다는 답만으로는 이어졌다고 하지 않는다
 * (서버가 돌려준 목록이 정본이다, ADR-0193 D24).
 */
export async function enablePersonalAgent(
  port: PersonalAgentPort,
  harness: LocalHarnessId,
  alias: string
): Promise<EnableOutcome> {
  const wire = PERSONAL_HARNESS_WIRE[harness];
  const failed = (code: string | null): EnableOutcome => ({
    ok: false,
    stop: null,
    failure: { kind: "register", errorKey: personalAgentErrorKey(code) },
  });
  try {
    await port.enable(wire, alias);
  } catch (caught) {
    const status = caught instanceof PersonalAgentError ? caught.status : 0;
    const code = caught instanceof PersonalAgentError ? caught.code : null;
    if (isPersonalAgentServerBlockedError(status, code)) return { ok: false, stop: "server-blocked" };
    if (status === 403) return { ok: false, stop: "forbidden" };
    if (code === "personal_agent_alias_taken") {
      return { ok: false, stop: null, failure: { kind: "alias-taken" } };
    }
    if (code !== "personal_agent_exists") return failed(code);
  }
  const listed = await port.list();
  if (listed.state !== "ok") return failed(null);
  return listed.agents.some((agent) => agent.harness === wire && agent.enabled)
    ? { ok: true, listed }
    : failed(null);
}
