import { uuidEq } from "../../lib/api";
import { arrayField, num, str } from "../../lib/wire";
import type { WorkItem, WorkToolReport } from "./model";

// =============================================================================
// 내 코딩 도구가 업무에 남긴 줄 (#8080, ADR-0222 증보 K5 · K6 · ADR-0236 D8).
//
// 업무의 `toolReport`는 지금 한 줄의 글뿐이고 ID가 없다. 지우는 데 드는 ID와 앞서 남긴 줄은 진행 기록 첫 쪽의 `toolReports`에, 쓴 본인에게만 온다.
// **언제, 몇 번 남겼는지는 쓴 본인만 안다**: 남의 업무에서는 글만 내준다.
// =============================================================================

const KINDS = ["status", "note", "link"] as const;

export interface WorkToolLine {
  id: string;
  /** 모르는 종류는 null. 지울 수 있는 것은 `note`뿐이다. */
  kind: (typeof KINDS)[number] | null;
  text: string | null;
  linkId: string | null;
  createdAtMs: number | null;
}

/** 진행 기록 첫 쪽의 `toolReports`, 오래된 것부터. 없거나 옛 서버면 빈 목록이다. ID가 없는 줄은 가리킬 수 없어 그 줄만 빠진다. */
export function workToolLinesFromWire(value: unknown): WorkToolLine[] {
  return (arrayField(value, "toolReports") ?? []).flatMap((row) => {
    const id = str(row, "id");
    if (!id) return [];
    return [{
      id,
      kind: KINDS.find((k) => k === str(row, "kind")) ?? null,
      text: str(row, "text") || null,
      linkId: str(row, "linkId") || null,
      createdAtMs: num(row, "createdAtMs") ?? null,
    }];
  });
}

/** 화면에 서는 한 줄. `id`는 지울 수 있을 때만, `atMs`는 쓴 본인에게만 있다. */
export interface ToolReportRow { id: string | null; text: string; atMs: number | null }
export interface ToolReportView {
  /** 내 도구가 남긴 줄이다. */
  mine: boolean;
  latest: ToolReportRow;
  /** 내가 앞서 남긴 줄, 최근 것부터. 남의 업무에서는 늘 비어 있고, 몇 줄인지도 모른다. */
  earlier: ToolReportRow[];
}

const notesOf = (lines: readonly WorkToolLine[]): ToolReportRow[] =>
  lines.flatMap(({ id, kind, text, createdAtMs }) => (kind === "note" && text !== null ? [{ id, text, atMs: createdAtMs }] : [])).reverse();

/** 지금 담당이 나라서, 이 한 줄이 내 도구의 것인가. */
export const ownsToolReport = (item: Pick<WorkItem, "assigneeMemberId" | "toolReport">, me: string): boolean =>
  item.toolReport !== undefined && item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, me);

/**
 * 「지금」 아래에 설 것. 서지 않으면 null.
 *
 * 내 줄을 읽었으면(`lines`) **비어 있어도 그것이 이긴다**: 업무에 실려 온 한 줄은 목록을 다시 읽을 때까지 옛것이라, 방금 지운 글이 되살아난다.
 * 아직 읽지 못했으면 그 한 줄만 서고, ID를 몰라 지울 수 없다.
 */
export function toolReportView(item: Pick<WorkItem, "assigneeMemberId" | "toolReport">, me: string, lines: readonly WorkToolLine[] | undefined): ToolReportView | null {
  const { toolReport } = item;
  if (toolReport === undefined) return null;
  if (!ownsToolReport(item, me)) return { mine: false, latest: { id: null, text: toolReport.text, atMs: null }, earlier: [] };
  if (lines === undefined) return { mine: true, latest: { id: null, text: toolReport.text, atMs: toolReport.reportedAtMs }, earlier: [] };
  const [latest, ...earlier] = notesOf(lines);
  return latest === undefined ? null : { mine: true, latest, earlier };
}

/** 한 줄을 지운 뒤 업무에 실릴 한 줄: 남은 것 가운데 가장 최근 것. */
export function latestToolReport(lines: readonly WorkToolLine[]): WorkToolReport | undefined {
  const [latest] = notesOf(lines);
  return latest && { text: latest.text, reportedAtMs: latest.atMs };
}
