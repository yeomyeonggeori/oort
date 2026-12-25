import type { MessageKey } from "../../i18n/generated/messages";
import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";
import type { WorkPriority } from "./workState";

// =============================================================================
// 업무 원장 코어 모형 (#7262, ADR-0222 D2 · D3 · 증보 2026-12-14 H1 ~ H10).
// 화면 낱말은 사전 열쇠(`workItems.*`)로만 내준다 — 이 파일에는 화면 문구가 없다.
// =============================================================================

/** 서버 몫(W9-A1 ~ A4)이 착륙하기 전이라 화면 칸은 이 표시가 켜질 때만 입구를 세운다. */
export const WORK_ITEMS_LEDGER_ENABLED = false;

export type WorkItemStatus = "planned" | "inProgress" | "done" | "cancelled";
export type WorkItemOrigin = "server" | "agent" | "human" | "external";
export type WorkItemCreatedVia = "dev";
export type WorkItemEventKind = "prompt" | "thought" | "action" | "elicitation" | "response" | "error";
export interface WorkItemDots { inProgress: boolean; approvalRequested: boolean }
export interface WorkItemParticipant { memberId: string; kind: "human" | "agent" }

/** 열린 단계 줄 없이 선 까닭. `ask`는 담당이 「다음으로」, `flow`는 이끄는 사람, `returns`는 담당이 자리를 정한다. */
export type WorkHalt = "ask" | "flow" | "returns";
/**
 * 프로젝트 업무가 흐름의 어디에 섰나(ADR-0236 D5 ~ D8 · openapi `WorkItemFlow`). 시각도, 쥔 쪽의 이름도 없다. 단계를 모르는 옛 서버는
 * 이 칸을 싣지 않고, 그때 화면은 단계를 말하지 않는다.
 */
export interface WorkFlow {
  stageId: string | null;
  /** 열린 줄. 확인은 이 값을 보내서, 늦은 누름이 다음 확인에 닿지 않는다. */
  stepId: string | null;
  /** 열린 줄을 확인할 한 사람. 에이전트 단계면 null. */
  reviewerMemberId: string | null;
  /** 거짓이면 그 사람이 떠났거나 정지 · 게스트다. 대신할 사람은 없다. */
  reviewerAvailable: boolean;
  held: boolean;
  halt: WorkHalt | null;
  /** 앞 업무가 끝나지 않았다. 「막힘」이 아니라 「기다림」이다. */
  blocked: boolean;
  /** 이 답이 실은 제목과 설명의 판. 받기는 이 값을 보내서, 읽지 않은 글을 받지 않는다(ADR-0236 D8). */
  textVersion: string | null;
  /** 거짓이면 담당이 아직 받지 않았다: 남이 맡겼거나, 받은 뒤 남이 글을 고쳤다. */
  assigneeAccepted: boolean;
  /** 거짓이면 담당이 프로젝트를 떠났거나 정지 · 게스트다. 쥘 수 있는 것은 담당의 도구뿐이라 아무도 가져가지 못한다. 옛 서버는 말하지 않는다(참). */
  assigneeAvailable: boolean;
  /** 담당이 앱에서 이 단계로 옮겼고 그 뒤 쥔 도구가 없다: 손으로 하고 있다. 도구가 쥐었다 놓았으면 아니다. 옛 서버는 말하지 않는다(거짓). */
  byHand: boolean;
}

/** 앞 업무 하나. 완료여야만 그것을 기다리는 업무를 시작할 수 있다. */
export interface WorkNeed { number: number; title: string; state: "open" | "done" | "cancelled" }

/**
 * 「내 업무」 한 줄이 업무 말고 더 말하는 것(#8202, ADR-0236 D6 · D7 · openapi `WorkItemNow`). `view: "mine_or_confirm"`의 줄에만 온다.
 * 시각은 없다. 채널 업무는 단계가 없어서 비어 있다.
 */
export interface WorkItemNow {
  /** `flow.stageId`의 지금 이름. */
  stageName: string | null;
  /** 열린 줄을 쥔 에이전트, 또는 쥔 도구의 주인. 도구의 주인은 그 일을 한 사람이 아니다. */
  holderMemberId: string | null;
  /** 아직 끝나지 않은 앞 업무 가운데 내가 볼 수 있는 것. */
  waitsFor: WorkNeed[];
  /** 내가 볼 수 없는 앞 업무도 기다린다. 어느 것인지, 몇인지는 오지 않는다. */
  waitsForHidden: boolean;
  /** 내가 답해야 이어진다: 내가 확인할 줄이거나, 담당인 내가 「다음으로」를 누를 차례다. 승인 요청은 여기에 들지 않고 `dots`에 있다. */
  yourTurn: boolean;
}

/**
 * 지금 담당의 코딩 도구가 마지막으로 남긴 한 줄(#8080, ADR-0222 증보 K5 · openapi `WorkItemToolReport`). 사람이 한 말이 아니라 「에이전트 보고」로
 * 그린다. 언제 남겼는지는 쓴 본인에게만 온다.
 */
export interface WorkToolReport { text: string; reportedAtMs: number | null }

export interface WorkItem {
  id: string;
  number: number;
  title: string;
  /** 채널 없는 업무도 있다(#8084) — 칸이 없거나 비면 null. */
  homeChannelId: string | null;
  /** 프로젝트의 업무(ADR-0236). 채널 업무에는 없다. */
  projectId?: string;
  /** 프로젝트 업무의 우선순위. 서버는 「없음」이면 칸을 빼고 보낸다 — 없으면 「없음」이다. */
  priority?: Exclude<WorkPriority, "none">;
  /** 아직 사람이 받지 않은 제안(ADR-0236 D8). 업무로 세지 않는다. */
  proposal?: true;
  status: WorkItemStatus;
  /** H3: 담당은 비어 있을 수 있다(사람 한 명 또는 없음). */
  assigneeMemberId: string | null;
  doerMemberId: string | null;
  requestedByMemberId: string;
  onBehalfOfMemberId: string;
  /** 등록한 사람. 프로젝트 업무의 글을 고칠 수 있다(ADR-0236 D13). */
  createdByMemberId?: string;
  /** 연결이 만든 업무의 시각은 그 주인에게만 온다(ADR-0236 D10) — 없으면 null이고, 그 줄도 그대로 선다. */
  createdAtMs: number | null;
  closedAtMs: number | null;
  pendingHandoff: boolean;
  /** H2 · H6: 서버가 아직 싣지 않는다(W9-A2 · A4) — 그 전에는 비어 있다. */
  participants: WorkItemParticipant[];
  dots: WorkItemDots;
  /** H7(#7264): 날짜만(`YYYY-MM-DD`) · 사람이 쓴 설명. 서버가 싣지 않으면 null. */
  dueDate?: string | null;
  description?: string | null;
  /** ADR-0235 D6 · #7468: 신호 또는 명령줄 시작 출처. */
  startedFrom?: "signal" | "cli" | null;
  /** 만든 길(ADR-0216 D24 · #7452 · #7458): 개발자 연결 생성은 `"dev"`, 앱 · 누락 · 모르는 값은 null. */
  createdVia?: WorkItemCreatedVia | null;
  /** 프로젝트 업무만: 덩어리와 흐름. */
  milestoneId?: string | null;
  flow?: WorkFlow;
  now?: WorkItemNow;
  /** 목록과 하나 읽기에만 온다. 쓰기의 답과 옛 서버에는 없다. */
  toolReport?: WorkToolReport;
}

/** 서버가 싣는 넷. 이름표가 든 `workState.ts`를 부르지 않는다: 이 파일은 로그인 화면의 묶음에도 실린다(#8029). */
const PRIORITIES: readonly Exclude<WorkPriority, "none">[] = ["urgent", "high", "normal", "low"];
const EVENT_KINDS: readonly WorkItemEventKind[] = ["prompt", "thought", "action", "elicitation", "response", "error"];
const ORIGINS: readonly WorkItemOrigin[] = ["server", "agent", "human", "external"];

/** 닫힌 목록 밖의 출처는 null — 그리는 쪽은 약한 쪽(「에이전트 보고」)으로 그린다(D3). */
export function parseOrigin(value: unknown): WorkItemOrigin | null {
  return ORIGINS.find((o) => o === value) ?? null;
}

/** H6 점: 서버가 이 사람에게 정해 준 한 값(`activity`). 승인 요청이 진행 중을 이긴다 — 둘이 함께 켜지지 않는다. */
function dotsFromWire(activity: string | undefined): WorkItemDots {
  return { inProgress: activity === "working", approvalRequested: activity === "approval" };
}

function statusFromWire(state: string | undefined, openStatus: string | undefined): WorkItemStatus | null {
  // H5 · H10: 예정 · 진행 중은 `open` 안의 하위 값 `openStatus`(#7264)다. 칸이 없는 옛 행과 모르는 값은 예정으로 읽는다.
  if (state === "open") return openStatus === "in_progress" ? "inProgress" : "planned";
  if (state === "done") return "done";
  if (state === "cancelled") return "cancelled";
  return null;
}

const HALTS: readonly WorkHalt[] = ["ask", "flow", "returns"];

function flowFromWire(value: unknown): WorkFlow | undefined {
  if (record(value) === null) return undefined;
  return {
    stageId: str(value, "stageId") ?? null,
    stepId: str(value, "stepId") ?? null,
    reviewerMemberId: str(value, "reviewerMemberId") ?? null,
    reviewerAvailable: bool(value, "reviewerAvailable") !== false,
    held: bool(value, "held") === true,
    halt: HALTS.find((h) => h === str(value, "halt")) ?? null,
    blocked: bool(value, "blocked") === true,
    textVersion: str(value, "textVersion") || null,
    assigneeAccepted: bool(value, "assigneeAccepted") !== false,
    assigneeAvailable: bool(value, "assigneeAvailable") !== false,
    byHand: bool(value, "byHand") === true,
  };
}

const NEED_STATES = ["open", "done", "cancelled"] as const;

/** 앞 업무들. 읽지 못한 줄은 그 줄만 빠진다. */
export function workNeedsFromWire(rows: readonly unknown[]): WorkNeed[] {
  return rows.flatMap((row) => {
    const number = num(row, "number");
    const title = str(row, "title");
    const state = NEED_STATES.find((s) => s === str(row, "state"));
    return number === undefined || title === undefined || state === undefined ? [] : [{ number, title, state }];
  });
}

function nowFromWire(value: unknown): WorkItemNow | undefined {
  if (record(value) === null) return undefined;
  return {
    stageName: str(value, "stageName") || null,
    holderMemberId: str(value, "holderMemberId") || null,
    waitsFor: workNeedsFromWire(arrayField(value, "waitsFor") ?? []),
    waitsForHidden: bool(value, "waitsForHidden") === true,
    yourTurn: bool(value, "yourTurn") === true,
  };
}

function toolReportFromWire(value: unknown): WorkToolReport | undefined {
  const text = str(value, "text");
  return text ? { text, reportedAtMs: num(value, "reportedAtMs") ?? null } : undefined;
}

/** 한 줄. 모르는 상태 · 필수 칸이 빠진 줄은 null(그 줄만 버린다). */
export function workItemFromWire(value: unknown): WorkItem | null {
  const status = statusFromWire(str(value, "state"), str(value, "openStatus"));
  const id = str(value, "id");
  const number = num(value, "number");
  const title = str(value, "title");
  const homeChannelId = str(value, "homeChannelId") || null;
  const requestedByMemberId = str(value, "requestedByMemberId");
  const onBehalfOfMemberId = str(value, "onBehalfOfMemberId");
  const projectId = str(value, "projectId") || undefined;
  const priority = PRIORITIES.find((p) => p === str(value, "priority"));
  if (status === null || id === undefined || number === undefined || title === undefined
    || requestedByMemberId === undefined || onBehalfOfMemberId === undefined) return null;
  return {
    id, number, title, homeChannelId, status, projectId, priority,
    proposal: bool(value, "proposal") === true ? true : undefined,
    assigneeMemberId: str(value, "assigneeMemberId") ?? null,
    doerMemberId: str(value, "doerMemberId") ?? null,
    requestedByMemberId, onBehalfOfMemberId,
    createdByMemberId: str(value, "createdByMemberId"),
    createdAtMs: num(value, "createdAtMs") ?? null,
    closedAtMs: num(value, "closedAtMs") ?? null,
    pendingHandoff: record(record(value)?.pendingHandoff) !== null,
    participants: [],
    dots: dotsFromWire(str(value, "activity")),
    dueDate: str(value, "dueDate") ?? null,
    description: str(value, "description") ?? null,
    startedFrom: (() => {
      const sf = str(value, "startedFrom");
      if (sf === "signal" || sf === "cli") return sf;
      if (str(value, "signalId") !== undefined || str(value, "signal_id") !== undefined) return "signal";
      return null;
    })(),
    createdVia: str(value, "createdVia") === "dev" ? "dev" : null,
    milestoneId: str(value, "milestoneId"),
    flow: flowFromWire(record(value)?.flow),
    now: nowFromWire(record(value)?.now),
    toolReport: toolReportFromWire(record(value)?.toolReport),
  };
}

/** 목록 응답. 배열이 아니면 모양 오류, 읽지 못한 줄은 그 줄만 빠진다. */
export function workItemListFromWire(value: unknown): { items: WorkItem[]; nextCursor: string | null; doneCount: number | null } {
  const rows = arrayField(value, "workItems");
  if (rows === null) throw new WireShapeError();
  const items = rows.map(workItemFromWire).filter((item): item is WorkItem => item !== null);
  // 완료 수는 남의 담당으로 거른 팀 보기에서 빠진다(H8) — 없으면 null(수를 그리지 않는다).
  return { items, nextCursor: str(value, "nextCursor") ?? null, doneCount: num(record(value)?.counts, "done") ?? null };
}

export interface WorkItemEvent {
  /** 원장 둘 가운데 어디서 온 줄인가. `seq` · `supersedesSeq`는 업무 원장 줄에만 있다. */
  source: "work_item" | "agent_run" | null;
  seq: number | null;
  supersedesSeq: number | null;
  runEventKind: string | null;
  refApprovalId: string | null;
  kind: WorkItemEventKind;
  origin: WorkItemOrigin | null;
  resultOrigin: WorkItemOrigin | null;
  isIntermediate: boolean;
  actorMemberId: string | null;
  runId: string | null;
  body: string | null;
  createdAtMs: number;
}

/** 진행 기록 한 쪽. 모르는 종류는 그 줄만 버리고, 출처가 없거나 모르면 줄은 남긴다. */
export function workItemEventsFromWire(value: unknown): { events: WorkItemEvent[]; nextCursor: string | null } {
  const rows = arrayField(value, "events");
  if (rows === null) throw new WireShapeError();
  const events: WorkItemEvent[] = [];
  for (const row of rows) {
    const kind = EVENT_KINDS.find((k) => k === str(row, "kind"));
    const createdAtMs = num(row, "createdAtMs");
    if (kind === undefined || createdAtMs === undefined) continue;
    const source = str(row, "source");
    events.push({
      source: source === "work_item" || source === "agent_run" ? source : null,
      seq: num(row, "seq") ?? null,
      supersedesSeq: num(row, "supersedesSeq") ?? null,
      runEventKind: str(row, "runEventKind") ?? null,
      refApprovalId: str(row, "refApprovalId") ?? null,
      kind, createdAtMs,
      origin: parseOrigin(str(row, "origin")),
      resultOrigin: parseOrigin(str(row, "resultOrigin")),
      // 중간 과정 칸이 없으면 늘 보이는 쪽으로 둔다(접어서 숨기지 않는다).
      isIntermediate: bool(row, "isIntermediate") ?? false,
      actorMemberId: str(row, "actorMemberId") ?? null,
      runId: str(row, "runId") ?? null,
      body: str(row, "body") ?? null,
    });
  }
  // 다음 쪽이 앞 쪽보다 이른 줄을 실을 수 있어(#6446) 합칠 때 시각으로 다시 줄 세운다.
  events.sort((a, b) => a.createdAtMs - b.createdAtMs);
  return { events, nextCursor: str(value, "nextCursor") ?? null };
}

/**
 * 진행 기록 여러 쪽 합치기(#6446 · 검수 r1 4). 다음 쪽은 앞 쪽보다 이른 줄을 실을 수 있어 합칠 때 다시 줄 세운다.
 * - 업무 원장 줄(`source: work_item`)은 `seq`가 같으면 한 줄만 남긴다. run 줄은 열쇠가 없어 거르지 않는다(서버 커서가 겹침을 거른다).
 * - `supersedesSeq`가 가리키는 줄은 새 줄로 갈음되어 빠진다(어느 쪽에 실려 왔든).
 * - 차례는 시각, 같은 시각이면 `seq`(서버는 업무 원장 줄의 시각을 `seq` 순으로 찍는다), 그다음 받은 차례.
 * 한 커서 사슬(첫 쪽 → `nextCursor` …)의 쪽만 넘긴다 — run 줄은 열쇠가 없어 다른 읽기의 쪽을 섞으면 겹친다.
 */
export function mergeWorkItemEventPages(pages: readonly (readonly WorkItemEvent[])[]): WorkItemEvent[] {
  const seen = new Set<number>();
  const rows: WorkItemEvent[] = [];
  for (const page of pages) {
    for (const e of page) {
      if (e.source === "work_item" && e.seq !== null) {
        if (seen.has(e.seq)) continue;
        seen.add(e.seq);
      }
      rows.push(e);
    }
  }
  const superseded = new Set(rows.flatMap((e) => (e.supersedesSeq === null ? [] : [e.supersedesSeq])));
  const kept = rows.filter((e) => !(e.source === "work_item" && e.seq !== null && superseded.has(e.seq)));
  return kept
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.createdAtMs - b.e.createdAtMs || (a.e.seq ?? 0) - (b.e.seq ?? 0) || a.i - b.i)
    .map(({ e }) => e);
}

/** 사람의 말 상한 — 서버 `EVENT_BODY_MAX_CHARS`(openapi `CreateWorkItemEventRequest.body` maxLength)와 같다. */
export const WORK_ITEM_NOTE_MAX_CHARS = 200;
export type WorkItemNoteCheck = { ok: true; body: string } | { ok: false; reason: "empty" | "tooLong" };

/** 서버처럼 앞뒤 공백을 걷은 뒤 글자(코드 포인트) 수로 잰다. 제어 · 보이지 않는 글자 판정은 서버 몫. */
export function checkWorkItemNote(raw: string): WorkItemNoteCheck {
  const body = raw.trim();
  const length = [...body].length;
  if (length === 0) return { ok: false, reason: "empty" };
  if (length > WORK_ITEM_NOTE_MAX_CHARS) return { ok: false, reason: "tooLong" };
  return { ok: true, body };
}

// --- 함께(#7263, openapi `WorkItemParticipant`) ---------------------------------------------

export interface WorkItemParticipantRow extends WorkItemParticipant { addedByMemberId: string; addedAtMs: number }

/** 한 줄. 모르는 종류 · 빠진 칸은 null(그 줄만 버린다). */
export function workItemParticipantFromWire(value: unknown): WorkItemParticipantRow | null {
  const memberId = str(value, "memberId");
  const kind = str(value, "kind");
  const addedByMemberId = str(value, "addedByMemberId");
  const addedAtMs = num(value, "addedAtMs");
  if (memberId === undefined || (kind !== "human" && kind !== "agent") || addedByMemberId === undefined || addedAtMs === undefined) return null;
  return { memberId, kind, addedByMemberId, addedAtMs };
}

export function workItemParticipantsFromWire(value: unknown): WorkItemParticipantRow[] {
  const rows = arrayField(value, "participants");
  if (rows === null) throw new WireShapeError();
  return rows.map(workItemParticipantFromWire).filter((p): p is WorkItemParticipantRow => p !== null);
}

// --- 링크(#7265 서버 DTO `WorkItemLinkDto` — openapi에는 아직 없다) -------------------------------

export type WorkItemLinkState = "open" | "awaiting_review" | "ci_passed" | "ci_failed" | "merged" | "closed" | "deployed";
const LINK_STATES: readonly WorkItemLinkState[] = ["open", "awaiting_review", "ci_passed", "ci_failed", "merged", "closed", "deployed"];
const LINK_KINDS = ["pr", "branch", "commit", "issue", "release"] as const;

export interface WorkItemLink {
  id: string;
  system: "github" | "linear";
  kind: (typeof LINK_KINDS)[number];
  url: string;
  attachedByKind: "human" | "agent";
  attachedByMemberId: string;
  /** `dev`: 사람의 코딩 도구가 붙였다(ADR-0222 증보 K5). 사람이 확인하기 전까지 에이전트가 붙인 링크처럼 그린다. */
  attachedVia: "dev" | null;
  confirmedByMemberId: string | null;
  confirmedAtMs: number | null;
  /** 모르는 상태 값은 null(상태 없이 링크만 그린다). */
  state: WorkItemLinkState | null;
  stateOrigin: "agent" | "external" | null;
  stateAtMs: number | null;
  /** 서버가 정한 「이 링크가 업무 신호를 움직이나」(사람이 앱에서 붙였거나 사람이 확인함). */
  countsForSignal: boolean;
  /** 코딩 도구가 붙인 링크는 붙인 본인에게만 시각이 온다. 없으면 null이고 줄은 그대로 그린다. */
  createdAtMs: number | null;
}

export function workItemLinkFromWire(value: unknown): WorkItemLink | null {
  const id = str(value, "id");
  const system = str(value, "system");
  const kind = LINK_KINDS.find((k) => k === str(value, "kind"));
  const url = str(value, "url");
  const attachedByKind = str(value, "attachedByKind");
  const attachedByMemberId = str(value, "attachedByMemberId");
  const countsForSignal = bool(value, "countsForSignal");
  if (id === undefined || (system !== "github" && system !== "linear") || kind === undefined || url === undefined
    || (attachedByKind !== "human" && attachedByKind !== "agent") || attachedByMemberId === undefined
    || countsForSignal === undefined) return null;
  const stateOrigin = str(value, "stateOrigin");
  return {
    id, system, kind, url, attachedByKind, attachedByMemberId, countsForSignal,
    createdAtMs: num(value, "createdAtMs") ?? null,
    attachedVia: str(value, "attachedVia") === "dev" ? "dev" : null,
    confirmedByMemberId: str(value, "confirmedByMemberId") ?? null,
    confirmedAtMs: num(value, "confirmedAtMs") ?? null,
    state: LINK_STATES.find((s) => s === str(value, "state")) ?? null,
    stateOrigin: stateOrigin === "agent" || stateOrigin === "external" ? stateOrigin : null,
    stateAtMs: num(value, "stateAtMs") ?? null,
  };
}

/** `GET …/links`: 링크 목록과 신호(세는 링크 가운데 가장 최근 상태). 모르는 줄은 그 줄만 빠진다. */
export function workItemLinksFromWire(value: unknown): { links: WorkItemLink[]; signal: { linkId: string; state: WorkItemLinkState; stateOrigin: "agent" | "external" } | null } {
  const rows = arrayField(value, "links");
  if (rows === null) throw new WireShapeError();
  const links = rows.map(workItemLinkFromWire).filter((l): l is WorkItemLink => l !== null);
  const sig = record(value)?.signal;
  const linkId = str(sig, "linkId");
  const state = LINK_STATES.find((s) => s === str(sig, "state"));
  const origin = (["agent", "external"] as const).find((o) => o === str(sig, "stateOrigin"));
  const signal = linkId !== undefined && state !== undefined && origin !== undefined ? { linkId, state, stateOrigin: origin } : null;
  return { links, signal };
}

/** 링크 한 줄의 꼬리표: 확인 전 에이전트 링크는 「에이전트가 붙인 링크」, 상태가 없으면 꼬리표 없음, 그 밖은 상태 출처. */
export function workItemLinkTagKey(link: WorkItemLink): MessageKey | null {
  const attachedByAgent = link.attachedByKind === "agent" || link.attachedVia === "dev";
  const confirmed = link.confirmedByMemberId !== null;
  if (link.state === null && !(attachedByAgent && !confirmed)) return null;
  return linkTagKey({ attachedByAgent, confirmed, statusOrigin: link.stateOrigin });
}

/** D3 꼬리표. 서버 · 사람 값은 표시 없음, GitHub은 「GitHub 기준」, 그 밖(없음 · 모름 포함)은 「에이전트 보고」. */
export function originTagKey(origin: WorkItemOrigin | null | undefined): MessageKey | null {
  if (origin === "server" || origin === "human") return null;
  if (origin === "external") return "workItems.origin.github";
  return "workItems.origin.agentReport";
}

/** 링크 꼬리표: 에이전트가 붙인 링크는 사람이 확인하기 전까지 상태 출처와 무관하게 그 꼬리표다. */
export function linkTagKey(link: { attachedByAgent: boolean; confirmed: boolean; statusOrigin: WorkItemOrigin | null }): MessageKey | null {
  if (link.attachedByAgent && !link.confirmed) return "workItems.origin.agentLink";
  return originTagKey(link.statusOrigin);
}

export const WORK_ITEM_STATUS_KEY: Record<WorkItemStatus, MessageKey> = {
  planned: "workItems.group.planned",
  inProgress: "workItems.group.inProgress",
  done: "workItems.group.done",
  cancelled: "workItems.state.cancelled",
};

/** 점 둘의 낭독 이름. 켜진 점만, 진행 중 → 승인 요청 순서로. */
export function dotLabelKeys(dots: WorkItemDots): MessageKey[] {
  const keys: MessageKey[] = [];
  if (dots.inProgress) keys.push("workItems.dot.inProgress");
  if (dots.approvalRequested) keys.push("workItems.dot.approvalRequested");
  return keys;
}

export const WORK_ITEM_ICON_LABEL = {
  search: "workItems.icon.search",
  filter: "workItems.icon.filter",
  activityView: "workItems.icon.activityView",
  close: "workItems.icon.close",
} as const satisfies Record<string, MessageKey>;

export type StatusGroup = "planned" | "inProgress" | "done";
/** 기본 묶기: 예정 · 진행 중 · 완료(취소는 완료 안, 완료는 접힘). 큰 번호가 위. 받지 않은 제안은 업무가 아니라 빠진다(ADR-0236 D8). */
export function groupByStatus(items: readonly WorkItem[]): { group: StatusGroup; collapsed: boolean; items: WorkItem[] }[] {
  const pick = (want: (s: WorkItemStatus) => boolean) =>
    items.filter((i) => i.proposal !== true && want(i.status)).sort((a, b) => b.number - a.number);
  return [
    { group: "planned", collapsed: false, items: pick((s) => s === "planned") },
    { group: "inProgress", collapsed: false, items: pick((s) => s === "inProgress") },
    { group: "done", collapsed: true, items: pick((s) => s === "done" || s === "cancelled") },
  ];
}
