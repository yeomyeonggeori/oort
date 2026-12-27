import { ApiError, authedRequest } from "../../lib/api";
import { arrayField, num, record, str, WireShapeError } from "../../lib/wire";

// =============================================================================
// 내가 한 신고 (ADR-0241 D5 · 6절 `GET …/moderation/reports/mine`). 가리기의 재료다. 새것부터 전부 온다(쪽 나눔 없음).
//
// 첫 묶음에 드는 파일이라 가리는 데 쓰는 것(글의 번호)만 읽는다. 사유와 한 줄은 서버가 주지 않고, 때와 상태는 설정의 「내가 한 신고」가
// 같은 답(`fetchMyReports`)에서 읽는다.
// =============================================================================

export function moderationPath(workspaceId: string, tail: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/moderation/${tail}`;
}

/** 서버의 답 그대로. `null`은 이 길이 없는 옛 서버(404)다: 그때만 「신고가 없다」이고, 그 밖의 실패는 모르는 것이라 던진다. */
export async function readModeration(workspaceId: string, tail: string): Promise<unknown> {
  try {
    return (await authedRequest(moderationPath(workspaceId, tail))).json<unknown>();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** 가리기와 설정의 「내가 한 신고」가 이 열쇠의 답 하나를 나눠 쓴다. */
export const myReportsKey = (workspaceId: string, memberId: string) => ["moderation-mine", `${workspaceId}:${memberId}`.toLowerCase()] as const;

/**
 * 내 신고 목록. **두 화면이 고르는 칸(`reportedMessageIds` · `myReports`)이 빠진 답은 여기서 던진다.** 고르는 함수(`select`)에서 던지면
 * 질의 라이브러리가 볼 때마다 새 오류를 내서 그리기가 끝나지 않고, 앱이 통째로 내려간다.
 */
export async function fetchMyReports(workspaceId: string): Promise<unknown> {
  const answer = await readModeration(workspaceId, "reports/mine");
  if (answer === null) return null;
  for (const row of reportRows(answer)) {
    const target = record(row)?.target;
    if (!str(target, "kind") || !str(target, "id") || num(row, "reportedAtMs") === undefined || !str(row, "state")) throw new WireShapeError();
  }
  return answer;
}

function reportRows(answer: unknown): unknown[] {
  const rows = arrayField(record(answer), "reports");
  if (rows === null) throw new WireShapeError();
  return rows;
}

/**
 * 가릴 글의 번호(소문자). 사람이나 이모티콘의 신고는 화면에서 아무것도 가리지 않는다. 무엇의 신고인지 모르거나 글의 신고인데 번호가 없으면
 * 오류다: 건너뛰면 신고한 글이 비친다.
 */
export function reportedMessageIds(answer: unknown): string[] {
  return reportRows(answer).flatMap((row) => {
    const target = record(record(row)?.target);
    const kind = str(target, "kind");
    const id = str(target, "id");
    if (!kind || (kind === "message" && !id)) throw new WireShapeError();
    return kind === "message" ? [id!.toLowerCase()] : [];
  });
}

/** 내 신고 목록이나 처리함이 달라졌다는 신호(개인 통로). 내용은 없다: 다시 읽으라는 말뿐이다. */
export function isModerationChanged(frame: unknown): boolean {
  return str(frame, "type") === "moderation.changed";
}
