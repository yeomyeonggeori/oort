import {isOpenRunPhase} from '@momo/core/features/agents/runPhase';
import {uuidEq, type AgentRunPhase} from '@momo/core/lib/api';
import type {PushPermissionView} from '../push/permissionStatus';

// =============================================================================
// 잠금 화면 따라보기(Live Activity) 입구 모델 (#7525, LA-P3, ADR-0204 증보 8).
//
// 이 파일은 UI 없는 순수 규칙만 가진다:
//   - 어떤 작업에 입구를 세울지(내가 요청한 비종결 작업만, 타인/종결/시스템 작업은 0개)
//   - 한 폰 1개 상태(꺼짐 · 따라보는 중 · 다른 작업 따라보는 중 · 8시간 만료 뒤 다시 따라보기)
//   - iOS 실시간 현황 꺼짐(시작 대신 설정 열기)과 일반 알림만 꺼짐(별도 안내) 구분
// =============================================================================

/** ADR-0204 증보 8 LA4-2 ⑤: 최대 8시간(자동 연장 0회). */
export const LIVE_ACTIVITY_MAX_DURATION_MS = 8 * 60 * 60 * 1000;

export interface LiveActivityTarget {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly agentMemberId?: string;
  readonly agentName?: string;
  readonly logoKey?: string;
  readonly phase: AgentRunPhase;
  readonly canApprove?: boolean;
}

export interface ActiveLiveActivity {
  readonly activityId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly agentName?: string;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}

export type LiveActivityEndReason =
  | 'stopped_by_user'
  | 'replaced'
  | 'dismissed_from_lock_screen'
  | 'ttl_expired'
  | 'run_finished';

export interface LiveActivityExternalEndEvent {
  readonly activityId: string;
  readonly runId: string;
  readonly reason: LiveActivityEndReason;
}

export interface LiveActivitySystemStatus {
  readonly supported: boolean;
  readonly activitiesEnabled: boolean;
  /**
   * 서버의 Live Activity 지원이 확인되었는지 여부(#7988, fail-closed).
   * 확인되기 전에는 새 시작·교체를 숨기고 이미 시작한 활동의 종료만 남긴다.
   */
  readonly serverSupported: boolean;
  readonly notificationPermission: PushPermissionView;
}

/**
 * LA-P2(ActivityKit 생명주기 + 서버 구독 등록/해제)가 꽂히는 단일 어댑터 경계.
 * LA-P3는 모의 어댑터로 동작하고, LA-P2 연결 시 같은 인터페이스로 교체한다.
 */
export interface LiveActivityAdapter {
  isSupported(): boolean;
  areActivitiesEnabled(): boolean;
  isServerSupported?(): boolean;
  start(target: LiveActivityTarget): Promise<ActiveLiveActivity>;
  stop(params: {
    activityId: string;
    runId: string;
    reason: 'stopped_by_user' | 'replaced';
  }): Promise<void>;
  getCurrent(): Promise<ActiveLiveActivity | null>;
  subscribeExternalEnd?(
    listener: (event: LiveActivityExternalEndEvent) => void,
  ): () => void;
  subscribeAvailability?(listener: () => void): () => void;
}

export type LiveActivityErrorKind = 'start_failed' | 'stop_failed';

export type RunLiveActivityMode =
  | 'hidden'
  | 'settings_required'
  | 'off'
  | 'on'
  | 'other_active'
  | 'expired';

export interface RunLiveActivityView {
  readonly visible: boolean;
  readonly mode: RunLiveActivityMode;
  readonly checked: boolean;
  readonly busy: boolean;
  readonly busyAction: 'starting' | 'stopping' | null;
  readonly showGeneralAlertOffNotice: boolean;
  readonly errorKind: LiveActivityErrorKind | null;
  readonly activeOtherAgentName?: string;
}

/**
 * 이 작업이 내가 요청한 작업인지 판정한다(fail-closed).
 * - 명시 판정(`explicitIsMine`)이 있으면 그대로 따른다.
 * - 트리거 메시지 작성자(`requesterId`)가 있으면 로그인 멤버와 UUID 일치할 때만 참이다.
 * - 그 외(데스크탑에서 시작한 `type=work` 작업, 아직 로드되지 않은 메시지 등)는
 *   서버의 `ActiveRunScope::Mine` 목록(`myActiveRunIds`)에 들어 있을 때만 참이다.
 * - 요청자를 알 수 없으면 거짓(타인 작업에 시작 단추 0개).
 */
export function resolveIsMyRequest(input: {
  runId: string;
  requesterId?: string;
  myMemberId?: string;
  myActiveRunIds?: ReadonlySet<string>;
  explicitIsMine?: boolean;
}): boolean {
  if (input.explicitIsMine !== undefined) {
    return input.explicitIsMine;
  }
  if (input.requesterId !== undefined && input.myMemberId !== undefined) {
    return uuidEq(input.requesterId, input.myMemberId);
  }
  if (input.myActiveRunIds !== undefined) {
    return input.myActiveRunIds.has(input.runId.toLowerCase());
  }
  return false;
}

/**
 * 따라보기 입구 자격: 내가 요청한 비종결(열린) 일반 작업만.
 * 시스템 환영 run·이미 끝난 run·타인이 요청한 run은 항상 false다.
 */
export function isEligibleForLiveActivity(input: {
  phase: AgentRunPhase;
  system?: true;
  isMyRequest: boolean;
}): boolean {
  if (!input.isMyRequest) return false;
  if (input.system === true) return false;
  return isOpenRunPhase(input.phase);
}

/**
 * 두 입구(작업 기록 · 일하는 에이전트 시트)가 공유하는 단일 상태 뷰를 파생한다.
 */
export function deriveRunLiveActivityView(input: {
  runId: string;
  eligible: boolean;
  active: ActiveLiveActivity | null;
  expiredRunIds: ReadonlySet<string>;
  busyRunId: string | null;
  busyAction: 'starting' | 'stopping' | null;
  error: {readonly runId: string; readonly kind: LiveActivityErrorKind} | null;
  system: LiveActivitySystemStatus;
  nowMs: number;
}): RunLiveActivityView {
  if (!input.eligible || !input.system.supported) {
    return {
      visible: false,
      mode: 'hidden',
      checked: false,
      busy: false,
      busyAction: null,
      showGeneralAlertOffNotice: false,
      errorKind: null,
    };
  }

  const normalizedRunId = input.runId.toLowerCase();
  const active = input.active;
  const activeIsThis = active !== null && uuidEq(active.runId, input.runId);
  const activeExpired = active !== null && input.nowMs >= active.expiresAtMs;
  const activeLive = active !== null && !activeExpired;

  const busy = input.busyRunId !== null && uuidEq(input.busyRunId, input.runId);
  const errorKind =
    input.error !== null && uuidEq(input.error.runId, input.runId)
      ? input.error.kind
      : null;

  // 이미 시작한 활동의 종료는 서버 지원 확인 여부와 무관하게 남긴다(#7988).
  if (activeIsThis && activeLive) {
    return {
      visible: true,
      mode: 'on',
      checked: true,
      busy,
      busyAction: busy ? input.busyAction : null,
      showGeneralAlertOffNotice:
        input.system.serverSupported &&
        input.system.notificationPermission === 'denied',
      errorKind,
    };
  }

  // 서버 지원이 확인되지 않으면 새 시작 · 교체 · 설정 유도를 숨긴다(#7988, fail-closed).
  if (!input.system.serverSupported) {
    return {
      visible: false,
      mode: 'hidden',
      checked: false,
      busy: false,
      busyAction: null,
      showGeneralAlertOffNotice: false,
      errorKind: null,
    };
  }

  if (!input.system.activitiesEnabled) {
    return {
      visible: true,
      mode: 'settings_required',
      checked: false,
      busy: false,
      busyAction: null,
      showGeneralAlertOffNotice: false,
      errorKind: null,
    };
  }

  let mode: RunLiveActivityMode;
  let activeOtherAgentName: string | undefined;
  if (
    input.expiredRunIds.has(normalizedRunId) ||
    (activeIsThis && activeExpired)
  ) {
    mode = 'expired';
  } else if (activeLive && !activeIsThis) {
    mode = 'other_active';
    activeOtherAgentName = active.agentName;
  } else {
    mode = 'off';
  }

  return {
    visible: true,
    mode,
    checked: false,
    busy,
    busyAction: busy ? input.busyAction : null,
    showGeneralAlertOffNotice: input.system.notificationPermission === 'denied',
    errorKind,
    ...(activeOtherAgentName !== undefined ? {activeOtherAgentName} : {}),
  };
}
