import { arrayField, num, str, WireShapeError } from "../../lib/wire";
import { readModeration } from "./mine";

// =============================================================================
// 처리함의 목록과 남은 수 (ADR-0241 D4 · D7 · 6절 `GET …/moderation/cases`). 답에는 사건의 번호와 연 때뿐이고 글 · 이름 · 사진이 없어서, 읽어도
// 「열어 본 것」이 아니다. 속은 카드가 화면에 보일 때 하나씩 따로 읽는다(`desk.ts`).
//
// 배지가 이 수를 세서 첫 묶음에 드는 파일이다. 처리함이 열린 뒤에 쓰는 것은 모두 `desk.ts`에 둔다.
// =============================================================================

export interface CaseLine {
  id: string;
  openedAtMs: number;
}

export interface CasePage {
  /** 지금 열려 있는 사건의 수. 끝난 것의 쪽에도 실려 온다. */
  openCount: number;
  cases: CaseLine[];
  next?: string;
}

/** 처리함이 쥔 모든 답의 앞머리. 볼 수 없게 되면 이 아래를 함께 버린다. */
export const deskKey = (workspaceId: string, memberId: string) => ["moderation-desk", `${workspaceId}:${memberId}`.toLowerCase()] as const;

/** 한 쪽. 열린 것은 오래된 것부터, 끝난 것은 새로 끝난 것부터 온다. `null`은 처리함이 없는 옛 서버다. */
export async function fetchCases(workspaceId: string, list: "open" | "ended", cursor?: string): Promise<CasePage | null> {
  const answer = await readModeration(workspaceId, `cases?list=${list}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
  if (answer === null) return null;
  const rows = arrayField(answer, "cases");
  const openCount = num(answer, "openCount");
  if (rows === null || openCount === undefined) throw new WireShapeError();
  const next = str(answer, "nextCursor");
  return {
    openCount,
    cases: rows.map((row) => {
      const id = str(row, "id");
      const openedAtMs = num(row, "openedAtMs");
      if (!id || openedAtMs === undefined) throw new WireShapeError();
      return { id, openedAtMs };
    }),
    ...(next === undefined ? {} : { next }),
  };
}
