import { newsChannelFromWire, type NewsChannel } from "./news";
import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";

// =============================================================================
// 프로젝트 모형 (#8202, ADR-0236). 화면 문구는 여기 없다.
// 멈춤 켜기 · 끝나면(`onDone`) · 연결 막기는 아직 화면이 다루지 않아 옮기지 않는다.
// =============================================================================

export type ProjectRole = "lead" | "member";

export interface Project {
  id: string;
  name: string;
  goal: string | null;
  paused: boolean;
  /** 보관한 프로젝트. 되돌리지 못하고 읽기만 한다. 빼기와 나가기만 남는다(ADR-0236 D1 · D3). */
  archived: boolean;
  /** 이 프로젝트 전체에서 한 번에 하는 업무의 수(1 ~ `PROJECT_ACTIVE_MAX`). 다 차면 서버가 도구의 가져가기를 거절한다(ADR-0236 D8). */
  maxActive: number;
  myRole: ProjectRole;
  /** Only set for a project created for one person (ADR-0250 D1). */
  personalOwnerId?: string;
}

/** `available`이 거짓이면 자리는 있지만 지금은 움직이지 못한다(정지 · 게스트 · 꺼진 에이전트). */
export interface ProjectMember { memberId: string; kind: "human" | "agent"; role: ProjectRole; available: boolean }
/**
 * 단계를 맡는 쪽. 서버는 한 단계에 하나만 받는다. `person`의 null은 「그 업무의 담당」이다.
 * `connection`은 받아서 보여 주기만 한다: 프로젝트로 좁힌 연결을 만드는 길이 아직 없다(WV-2c).
 */
export type StageHandler =
  | { kind: "any" }
  | { kind: "agent"; memberId: string }
  | { kind: "person"; memberId: string | null }
  | { kind: "connection"; ownerMemberId: string; tool: string };
/** `available`이 거짓이면 정한 쪽이 지금 맡지 못한다. 서버는 다른 쪽을 대신 세우지 않는다. */
export interface ProjectStage { id: string; name: string; handler: StageHandler; available: boolean }
/** 덩어리. 날짜는 날짜만(`YYYY-MM-DD`)이고 시각이 없다. */
export interface ProjectMilestone { id: string; name: string; dueDate: string | null }
export interface ProjectDetail { newsChannel?: NewsChannel; project: Project; members: ProjectMember[]; stages: ProjectStage[]; milestones: ProjectMilestone[] }

const role = (value: string | undefined): ProjectRole => (value === "lead" ? "lead" : "member");

function projectFromWire(value: unknown): Project | null {
  const id = str(value, "id");
  const name = str(value, "name");
  if (id === undefined || name === undefined) return null;
  const personalOwnerId = str(value, "personalOwnerId");
  return { id, name, ...(personalOwnerId ? { personalOwnerId } : {}), goal: str(value, "goal") || null, paused: bool(value, "paused") === true, archived: str(value, "state") === "archived", maxActive: num(value, "maxActiveSteps") ?? PROJECT_ACTIVE_MAX, myRole: role(str(value, "myRole")) };
}

export function projectsPageFromWire(value: unknown): { projects: Project[]; nextCursor: string | null } {
  const rows = arrayField(value, "projects");
  if (rows === null) throw new WireShapeError();
  return {
    projects: rows.map(projectFromWire).filter((p): p is Project => p !== null),
    nextCursor: str(value, "nextCursor") || null,
  };
}

export function handlerFromWire(value: unknown): StageHandler | null {
  const kind = str(value, "kind");
  const memberId = str(value, "memberId");
  if (kind === "any") return { kind };
  if (kind === "person") return { kind, memberId: memberId ?? null };
  if (kind === "agent") return memberId === undefined ? null : { kind, memberId };
  const ownerMemberId = str(value, "ownerMemberId");
  return kind === "connection" && ownerMemberId !== undefined ? { kind, ownerMemberId, tool: str(value, "tool") ?? "" } : null;
}

const byPosition = (a: unknown, b: unknown) => (num(a, "position") ?? 0) - (num(b, "position") ?? 0);

export function projectDetailFromWire(value: unknown): ProjectDetail {
  const project = projectFromWire(record(value)?.project);
  const members = arrayField(value, "members");
  const stages = arrayField(value, "stages");
  const milestones = arrayField(value, "milestones");
  if (project === null || members === null || stages === null || milestones === null) throw new WireShapeError();
  const newsChannel = project.myRole === "lead" ? newsChannelFromWire(record(value)?.newsChannel) : undefined;
  return {
    ...(newsChannel ? { newsChannel } : {}),
    project,
    members: members.flatMap((row) => {
      const memberId = str(row, "memberId");
      const kind = str(row, "kind");
      return memberId === undefined || (kind !== "human" && kind !== "agent") ? [] : [{ memberId, kind, role: role(str(row, "role")), available: bool(row, "available") !== false }];
    }),
    stages: [...stages].sort(byPosition).flatMap((row) => {
      const id = str(row, "id");
      const name = str(row, "name");
      const handler = handlerFromWire(record(row)?.handler);
      return id === undefined || name === undefined || handler === null ? []
        : [{ id, name, handler, available: bool(record(row)?.handler, "available") !== false }];
    }),
    milestones: [...milestones].sort(byPosition).flatMap((row) => {
      const id = str(row, "id");
      const name = str(row, "name");
      return id === undefined || name === undefined ? [] : [{ id, name, dueDate: str(row, "dueDate") || null }];
    }),
  };
}

/** 서버의 본 둘(`projects.rs` `template`). 만든 뒤의 단계는 서버의 답을 읽는다. */
export type ProjectTemplate = "development" | "writing";
export const PROJECT_NAME_MAX = 100;
export const PROJECT_GOAL_MAX = 200;
export const PROJECT_ACTIVE_MAX = 10;
/**
 * oort 의 에이전트가 단계를 스스로 시작하는가(ADR-0236 D12, WV-9). 거짓인 동안 에이전트에게 맡긴 단계는 아무도 가져가지 못하므로,
 * 화면은 에이전트를 고르지 못하게 하고 까닭을 말한다. 칸이 서면 이 값만 바꾼다.
 */
export const AGENTS_START_STAGES: boolean = false;
/** 사람과 에이전트를 합쳐 한 프로젝트의 자리(ADR-0236 D3). */
export const PROJECT_SEATS = 50;

/** 이 사람이 하나 남은 「지금 움직일 수 있는」 이끄는 사람인가. 그러면 내리거나 빼거나 나갈 수 없다. */
export function isLastLead(detail: ProjectDetail, memberId: string): boolean {
  const leads = detail.members.filter((m) => m.role === "lead" && m.available);
  return leads.length === 1 && leads[0]!.memberId.toLowerCase() === memberId.toLowerCase();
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

/** 다음 날짜: 오늘이거나 뒤인 것 가운데 가장 이른 덩어리. 끝난 덩어리를 빼는 것은 부르는 쪽의 일이다. */
export function nextMilestone(milestones: readonly ProjectMilestone[], now: Date): { milestone: ProjectMilestone; days: number } | null {
  let best: { milestone: ProjectMilestone; days: number } | null = null;
  for (const milestone of milestones) {
    const days = milestone.dueDate === null ? null : daysUntil(milestone.dueDate, now);
    if (days !== null && days >= 0 && (best === null || days < best.days)) best = { milestone, days };
  }
  return best;
}
