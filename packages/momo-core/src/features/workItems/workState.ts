import type { PlainMessageKey } from "../../i18n/keys";

// =============================================================================
// 업무가 지금 어떤지 여섯 가지와 우선순위 다섯 (#8146). 뜻과 이름은 여기 한 벌이고, 웹과 폰이 같이 읽는다.
//
// 단계(어디까지 왔나)와 상태(지금 어떤가)는 따로다: 단계의 이름은 프로젝트가 정하고, 이 표는 상태만 든다.
// `WorkItemStatus`(예정 · 진행 중 · 완료 · 취소)는 원장이 적는 값이고, 이 여섯은 화면이 한 줄에 하나만 세우는 말이다.
// 그림과 색은 클라이언트의 것이라 여기에 없다.
// =============================================================================

/**
 * - needsReply  지금 보는 사람의 답이 있어야 이어진다. 남이 답할 물음은 waiting이다(주황은 내 차례에만)
 * - blocked     까닭이 있어 멈췄다
 * - doing       누군가 하고 있다
 * - waiting     앞 업무나 다른 사람을 기다린다
 * - ready       아직 맡은 쪽이 없다
 * - done        끝났다
 */
export const WORK_STATES = ["needsReply", "blocked", "doing", "waiting", "ready", "done"] as const;
export type WorkState = (typeof WORK_STATES)[number];

export const WORK_STATE_KEY = {
  // 인박스 · 입력창 위 줄 · 부른 글 아래 한 장과 같은 말(#8107)이라 열쇠도 하나다.
  needsReply: "timeline.ask.needsReply",
  blocked: "workItems.workState.blocked",
  doing: "workItems.workState.doing",
  waiting: "workItems.workState.waiting",
  ready: "workItems.workState.ready",
  done: "workItems.workState.done",
} as const satisfies Record<WorkState, PlainMessageKey>;

/** 높은 것부터(ADR-0236 「우선순위」). 고르는 창의 글쇠 1 ~ 5가 이 차례다. */
export const WORK_PRIORITIES = ["urgent", "high", "normal", "low", "none"] as const;
export type WorkPriority = (typeof WORK_PRIORITIES)[number];

export const WORK_PRIORITY_KEY = {
  urgent: "workItems.workPriority.urgent",
  high: "workItems.workPriority.high",
  normal: "workItems.workPriority.normal",
  low: "workItems.workPriority.low",
  none: "workItems.workPriority.none",
} as const satisfies Record<WorkPriority, PlainMessageKey>;
