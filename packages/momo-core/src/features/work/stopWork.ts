import type { PlainMessageKey } from "../../i18n/keys";
import {
  ApiError,
  uuidEq,
  type WorkHost,
  type WorkKillResult,
  type WorkSession,
} from "../../lib/api";

// 「그만하기」 문장과 판정 (N4 #3596, ADR-0198 「N4 확정」). 폰과 웹·데스크탑(#5595)이 같이 쓴다.
// 화면과 시험이 같은 값을 본다: 버튼은 소유자 + 실행 중·대기 중에서만 있다.

/** 소유자 본인의 running/idle 세션만 멈출 수 있다(서버 409 `work_session_not_running`과 같은 선). */
export function canStopSession(
  session: Pick<WorkSession, "status" | "memberId">,
  memberId: string
): boolean {
  return (
    uuidEq(session.memberId, memberId) &&
    (session.status === "running" || session.status === "idle")
  );
}

/**
 * 웹·데스크탑 세션 상세의 그만하기가 어느 길로 가는가 (#5595, ADR-0188 D3).
 *
 * - `kill`: kill 라우트(`work_kill.rs`)가 받는 세션이다. 세션 주인의 맥(`scope=member`, 호스트 주인 =
 *   세션 주인)에서 연 세션이고, 맥이 프로세스 트리를 끝낸다. 폰의 그만하기와 같은 길이다.
 * - `ledger`: kill 라우트가 받지 않는 세션이다. 공용 호스트(403 `kill_member_host_only`), 맥에서
 *   직접 연 창(`local_pty`, 403 `local_session_no_control`), 남의 맥으로 옮겨진 세션(403
 *   `kill_owner_only`), 폐기된 호스트(409 `work_host_revoked`). 이 세션들은 지금까지처럼 원장
 *   종료(`PATCH ended`)를 쓴다.
 *
 * 길은 **세션 주인** 기준이다. 보는 사람이 주인인지(라우트의 다른 조건)는 `canStopSession`이 따로
 * 판정한다. 그래서 남이 보는 내 맥 세션도 「그만하기」가 잠긴 모양으로 보인다. 호스트 목록을 아직 모르면
 * `kill`이다. 서버가 마지막 판정자이고, 거절은 `stopFailureKey`가 말한다.
 */
export type StopPath = "kill" | "ledger";

export function stopPath(
  session: Pick<WorkSession, "hostId" | "memberId" | "origin">,
  hosts: readonly Pick<WorkHost, "id" | "scope" | "ownerMemberId" | "revokedAtMs">[] | undefined
): StopPath {
  if (session.origin === "local_pty") return "ledger";
  const host = hosts?.find((candidate) => uuidEq(candidate.id, session.hostId));
  if (!host) return "kill";
  const ownersMac = host.scope === "member" && uuidEq(host.ownerMemberId, session.memberId);
  return ownersMac && host.revokedAtMs === undefined ? "kill" : "ledger";
}

/** `stopPath`가 kill인가. 화면이 갈래를 고를 때 쓴다. */
export function stopsWithKill(
  session: Pick<WorkSession, "hostId" | "memberId" | "origin">,
  hosts: readonly Pick<WorkHost, "id" | "scope" | "ownerMemberId" | "revokedAtMs">[] | undefined
): boolean {
  return stopPath(session, hosts) === "kill";
}

// 문장은 사전(`work.stop.*`)에 있고 여기서는 그 열쇠만 준다. 폰과 웹·데스크탑이 같은 말을 쓴다(#8126 26번).

/** 단추와 확인 단추의 낱말. */
export const STOP_ACTION_KEY = "work.stop.action" satisfies PlainMessageKey;
/** 웹·데스크탑의 묻는 말: 무엇이 끝나는지까지 한 문단이다. 폰은 제목과 설명으로 나눠 적는다. */
export const STOP_DESKTOP_ASK_KEY = "work.stop.desktopAsk" satisfies PlainMessageKey;
export const STOP_DETAIL_KEY = "work.stop.detail" satisfies PlainMessageKey;
export const STOP_STOPPED_KEY = "work.stop.stopped" satisfies PlainMessageKey;

/** 요청이 서버에 닿은 뒤의 한 줄. 맥이 꺼져 있으면 「멈춘다」고 말하지 않는다. */
export function stopRequestedKey(
  result: Pick<WorkKillResult, "hostOnline">
): "work.stop.requested" | "work.stop.requestedOffline" {
  return result.hostOnline ? "work.stop.requested" : "work.stop.requestedOffline";
}

/** 남의 작업. 거절 문장이자 웹 상세가 단추를 잠글 때의 이유다(#5595). */
export const STOP_OWNER_ONLY_KEY = "work.stop.ownerOnly" satisfies PlainMessageKey;
/** 끝났거나 끊긴 작업. 거절 문장이자 웹 상세가 단추를 잠글 때의 이유다(#5595). */
export const STOP_NOT_RUNNING_KEY = "work.stop.notRunning" satisfies PlainMessageKey;

/** 실패 문장의 열쇠. 코드로 가른다(문구는 서버가 바꿀 수 있다). */
export function stopFailureKey(error: unknown): PlainMessageKey {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "kill_owner_only":
        return STOP_OWNER_ONLY_KEY;
      case "kill_member_host_only":
        return "work.stop.sharedHost";
      case "local_session_no_control":
        return "work.stop.localWindow";
      case "work_session_not_running":
        return STOP_NOT_RUNNING_KEY;
      case "work_host_revoked":
        return "work.stop.hostRevoked";
      default:
        break;
    }
    if (error.status === 404) return "work.stop.notFound";
  }
  return "work.stop.failed";
}
