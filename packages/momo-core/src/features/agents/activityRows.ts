import type { MessageService } from "../../i18n/types";
import type { AgentRunLedgerEvent } from "../../lib/api";
import type { RailAgent } from "./activityRail";
import { clockLabel } from "./runLedger";
import { agentActivityRows } from "./workReport";
import {
  oortToolRows, railStageLabel, workTimelineRowCopy, workToolDurationText,
  type WorkTimelineRow,
} from "./workTimeline";

type Format = MessageService["formatMessage"];
export interface ActivityRow {
  id: string;
  label: string;
  detail: string;
  status: "running" | "done" | "failed" | "waiting";
  duration?: string;
}

// 도구의 본문 · 입력은 읽지 않는다. 진행 자체를 알리는 호출은 별도의 일로 세지 않는다.
const transport = new Set([
  "oort_ping", "oort_jobs_claim", "oort_job_start", "oort_job_renew", "oort_run_event", "oort_run_complete",
]);

function reportedLabel(row: WorkTimelineRow, t: Format): string {
  if (row.source === "oort") {
    if (!row.label?.startsWith("oort_")) return t("timeline.agentRail.working");
    if (row.label === "oort_conversation_read" && row.status === "done") return t("timeline.agentRail.read");
    return railStageLabel(row.label, t);
  }
  const label = railStageLabel(workTimelineRowCopy(row, t).label, t);
  if (row.status === "done") {
    if (label === t("timeline.agentRail.reading")) return t("timeline.agentRail.read");
    if (label === t("timeline.agentRail.searching")) return t("timeline.agentRail.searched");
    if (label === t("timeline.agentRail.making")) return t("timeline.agentRail.made");
    if (label === t("timeline.agentRail.writing")) return t("timeline.agentRail.written");
  }
  return row.source === "agent" && !row.label && row.toolKind === "other"
    ? t("timeline.agentRail.working") : label;
}

/** 한 실행의 열린 창. 보고가 있으면 그 순서를 쓰고, 없으면 단계, 마지막으로 서버가 잰 호출을 쓴다.
 * 같은 행동을 자기 보고와 서버 측정에서 두 번 세지 않는다. */
export function activityRows(agent: RailAgent, events: readonly AgentRunLedgerEvent[], t: Format): ActivityRow[] {
  const request = t("timeline.agentRail.request");
  if (!agent.active) {
    return [{ id: "wait", label: agent.unseen ?? agent.word, status: "waiting", detail: request }];
  }

  const rows: ActivityRow[] = [{ id: "claimed", label: t("timeline.agentRail.claimed"), status: "done", detail: request }];
  const reported = agentActivityRows(events, true);
  const stages = events.filter(event => event.kind === "stage" && event.stage?.trim())
    .sort((a, b) => a.createdAtMs - b.createdAtMs);
  if (!reported.length && stages.length) {
    stages.forEach((event, index) => {
      const next = stages[index + 1];
      const stage: WorkTimelineRow = {
        id: `stage|${event.createdAtMs}|${index}`, source: "agent", kind: "stage",
        label: event.stage!, count: 1, status: next ? "done" : "running", atMs: event.createdAtMs,
      };
      rows.push({
        id: stage.id, label: reportedLabel(stage, t), detail: clockLabel(stage.atMs),
        status: next ? "done" : "running",
        ...(next ? { duration: workToolDurationText(next.createdAtMs - stage.atMs, t) } : {}),
      });
    });
    return rows;
  }
  const ends = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== "activity" || !event.activity) continue;
    const id = `agent|activity|${event.activity.id}`;
    ends.set(id, Math.max(ends.get(id) ?? 0, event.createdAtMs));
  }
  const work = reported.length ? reported : oortToolRows(events).filter(row => !transport.has(row.label ?? ""));
  for (const row of work) {
    const status = row.status === "failed" ? "failed" : row.status === "done" ? "done" : "running";
    const end = ends.get(row.id);
    const ms = row.durationMs ?? (end !== undefined && end > row.atMs ? end - row.atMs : undefined);
    const count = row.source === "agent" ? t("timeline.agentRail.count", { count: row.count }) : null;
    rows.push({
      id: row.id, label: reportedLabel(row, t), status,
      detail: [clockLabel(row.atMs), count, status === "failed" ? t("timeline.workRecord.statusFailed") : null].filter(Boolean).join(" · "),
      ...(status !== "running" && ms !== undefined ? { duration: workToolDurationText(ms, t) } : {}),
    });
  }
  if (!rows.some(row => row.status === "running")) {
    rows.push({ id: "current", label: agent.stage ? railStageLabel(agent.stage, t) : t("timeline.agentRail.working"), status: "running", detail: request });
  }
  return rows;
}
