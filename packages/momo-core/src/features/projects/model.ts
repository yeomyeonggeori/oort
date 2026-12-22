import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";

// =============================================================================
// 프로젝트 모형 (#8202, ADR-0236). 화면 문구는 여기 없다.
// 단계의 맡는 쪽(`handler`)과 연결 막기는 설정 화면(다음 PR)이 읽을 때 더한다 — 읽지 않는 칸을 옮겨 두지 않는다.
// =============================================================================

export type ProjectRole = "lead" | "member";

export interface Project {
  id: string;
  name: string;
  goal: string | null;
  paused: boolean;
  myRole: ProjectRole;
}

export interface ProjectMember { memberId: string; kind: "human" | "agent"; role: ProjectRole }
/** 덩어리. 날짜는 날짜만(`YYYY-MM-DD`)이고 시각이 없다. */
export interface ProjectMilestone { id: string; name: string; dueDate: string | null }
export interface ProjectDetail { project: Project; members: ProjectMember[]; milestones: ProjectMilestone[] }

const role = (value: string | undefined): ProjectRole => (value === "lead" ? "lead" : "member");

function projectFromWire(value: unknown): Project | null {
  const id = str(value, "id");
  const name = str(value, "name");
  if (id === undefined || name === undefined) return null;
  return { id, name, goal: str(value, "goal") || null, paused: bool(value, "paused") === true, myRole: role(str(value, "myRole")) };
}

export function projectsPageFromWire(value: unknown): { projects: Project[]; nextCursor: string | null } {
  const rows = arrayField(value, "projects");
  if (rows === null) throw new WireShapeError();
  return {
    projects: rows.map(projectFromWire).filter((p): p is Project => p !== null),
    nextCursor: str(value, "nextCursor") || null,
  };
}

const byPosition = (a: unknown, b: unknown) => (num(a, "position") ?? 0) - (num(b, "position") ?? 0);

export function projectDetailFromWire(value: unknown): ProjectDetail {
  const project = projectFromWire(record(value)?.project);
  const members = arrayField(value, "members");
  const milestones = arrayField(value, "milestones");
  if (project === null || members === null || milestones === null) throw new WireShapeError();
  return {
    project,
    members: members.flatMap((row) => {
      const memberId = str(row, "memberId");
      const kind = str(row, "kind");
      return memberId === undefined || (kind !== "human" && kind !== "agent") ? [] : [{ memberId, kind, role: role(str(row, "role")) }];
    }),
    milestones: [...milestones].sort(byPosition).flatMap((row) => {
      const id = str(row, "id");
      const name = str(row, "name");
      return id === undefined || name === undefined ? [] : [{ id, name, dueDate: str(row, "dueDate") || null }];
    }),
  };
}

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 날짜만 있는 값을 보는 사람의 달력 날로. `new Date("2026-12-26")`은 UTC라 서쪽에서는 하루 앞이 된다. */
export function localDay(date: string): Date | null {
  const m = DATE.exec(date);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/** 오늘부터 그날까지 며칠. 지났으면 음수. 여름 시간으로 하루가 23 · 25시간이어도 날 수로 센다. */
export function daysUntil(date: string, now: Date): number | null {
  const day = localDay(date);
  if (day === null) return null;
  const utc = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((utc(day) - utc(now)) / DAY_MS);
}

/** 다음 날짜: 오늘이거나 뒤인 것 가운데 가장 이른 덩어리. 지난 날짜는 끝났는지 아직 알 수 없어 고르지 않는다(서버가 덩어리의 진척을 주지 않는다). */
export function nextMilestone(milestones: readonly ProjectMilestone[], now: Date): { milestone: ProjectMilestone; days: number } | null {
  let best: { milestone: ProjectMilestone; days: number } | null = null;
  for (const milestone of milestones) {
    const days = milestone.dueDate === null ? null : daysUntil(milestone.dueDate, now);
    if (days !== null && days >= 0 && (best === null || days < best.days)) best = { milestone, days };
  }
  return best;
}
