import type { RosterMember } from "../../lib/api";
import { APPROVAL_EXPIRED_SENTENCE, REQUEST_WORD } from "../agents/runPhase";
import { approvalCardNoteSpoken } from "../timeline/approvalNote";
import { memberFor, type Directory } from "../workspace/directory";

// =============================================================================
// 승인의 기한 — 「곧 만료」와 「이미 만료」를 클라이언트가 어떻게 아는가 (#3738)
//
// 실측(2026-10-13): 그록봇이 올린 `channel.create` 승인 카드를 사람이 보지 못했고
// 1시간 뒤 `approval_expired`로 끝났다. 그 사이 화면은 「작업 중」→「신호 소실」로만
// 말했다. 이 파일은 그 뒤 두 번째 방어선이다: 놓친 카드가 **죽기 전에** 한 번 더
// 말하고, 죽은 뒤에는 **다음 행동**(다시 제안해 달라고 하기)을 건넨다.
//
// ## 시계는 클라이언트의 것이고, 기한은 서버의 것이다
//
// 기한(`expires_at_ms`)은 서버가 카드 props 에 박아 보낸 사실이다. 카드 메시지는
// 스냅샷이라 서버가 만료시켜도 이 메시지의 `status` 는 저절로 바뀌지 않는다(REST
// 가 바뀐다). 그래서 「만료됐다」는 판정은 **스냅샷의 status 가 expired 이거나
// 기한이 지났거나**, 둘 중 하나로 선다. 기한만 보면 서버가 일찍 거둔 승인을 못
// 잡고, status 만 보면 새로고침 전까지 죽은 카드에 버튼이 서 있다.
//
// 기기 시계가 어긋나 있으면 이 판정도 어긋난다. 그 비용은 낮다: 일찍 만료로 읽으면
// 사람은 새 제안을 청하고(무해), 늦게 읽으면 누른 결정이 서버에서 거절된다(기존
// 경로가 말한다).
// =============================================================================

/** 만료 이 시간 전부터 경고한다. 이슈 #3738 「만료 10분 전 경고」. */
export const EXPIRY_WARN_MS = 10 * 60_000;

export type ExpiryPhase = "none" | "soon" | "expired";

/**
 * 남은 시간으로 본 국면.
 *
 * `soon` 은 (0, 10분] 이다 — 정확히 10분 남은 순간부터 경고하고, 0 이하는 만료다.
 * 기한을 모르면(`undefined`) `none` 이다: 없는 기한을 지어 경고하지 않는다.
 */
export function expiryPhase(
  expiresAtMs: number | null | undefined,
  nowMs: number
): ExpiryPhase {
  if (expiresAtMs === null || expiresAtMs === undefined) return "none";
  const remaining = expiresAtMs - nowMs;
  if (remaining <= 0) return "expired";
  return remaining <= EXPIRY_WARN_MS ? "soon" : "none";
}

// ## 경고 줄은 시간을 말하지 않는다 (#5174 화면 검수 3회차 L7)
//
// 승인 카드가 남은 시간을 말하는 자리는 **조용한 줄 하나**다(`remainingTime`, 한 시간 안이면 분 단위, 10분 안이면
// 「10분 안에 만료돼요」: 푸시·폰·결정 무대가 같은 문장을 쓴다). 이 파일이 경고 줄에 「N분 안에 만료돼요」를 따로
// 짓던 때는 한 카드가 두 줄에서 다른 시간을 말했다(「1분 안에」 · 「10분 안에」). 경고 줄은 놓쳤을 때의 결과만
// 말한다: 문장은 사전 `timeline.approvalExpiry.soon` 한 곳에 있고, 시간 말이 거기 다시 들어가면 카드 렌더 시험
// (`approvalExpiry.test.tsx`)이 시간 말의 개수가 둘이 되어 붉어진다.

/** 만료 뒤 카드가 컨트롤 대신 말하는 줄. */
export const EXPIRED_CARD_COPY =
  "승인 시간이 지나서 더 이상 결정할 수 없어요.";

/** 만료 뒤의 다음 행동 버튼. */
export const REPROPOSE_LABEL = "다시 요청";

/**
 * 닫힌 카드가 「다시 요청」을 건네는 이유 (#4986). 요청 고리 상태표(agent-request-loop §2.2)에서
 * 다음 행동이 「다시 요청」인 상태는 만료·거부·실패 셋이다. 초안 문장이 이유마다 다르다.
 */
export type ReproposeReason = "expired" | "declined" | "failed";

/**
 * 거부·실패로 닫힌 묶음 카드가 건네는 「다시 요청」의 이유. 그 밖의 상태는 null이다(만료는 제 푸터가 따로
 * 맡고, 끝·취소·진행 중에는 다음 행동이 없다). 거부는 거부한 본인에게는 건네지 않는다: 다음 행동은 요청한
 * 쪽의 몫이고, 방금 스스로 닫은 사람에게는 되돌릴 것이 없다. `state` 는 `RequestBundleState` 다.
 */
export function closedCardReproposeReason(
  state: string,
  viewerDecided: boolean
): Exclude<ReproposeReason, "expired"> | null {
  if (state === "failed") return "failed";
  return state === "declined" && !viewerDecided ? "declined" : null;
}

/**
 * 닫힌 묶음 카드가 「다시 요청」을 건네는 이유의 **한 표** (#5171) — 웹과 폰이 같은 함수를 읽는다.
 *
 * - **만료**: 보는 사람과 상관없이. 다만 카드가 이미 **영수증 줄**을 말하고 있으면(이 사람이 결정을 보냈다가 「이미 만료」로
 *   따라잡은 카드 등) 서지 않는다: 그 카드의 푸터는 영수증 줄이 차지하고 만료 푸터(이유 문장 + 단추)는 그때 서지 않는다. 영수증 줄이
 *   있는지는 카드가 컨트롤 대신 말할 줄을 정하는 그 함수(`approvalCardNoteSpoken`)에게 묻는다 — 닫힌 카드에서 그 줄은 영수증뿐이고, 공백뿐인
 *   줄은 줄이 아니다.
 * - **실패**: 늘. 영수증 줄과 함께 서기도 한다(방금 내가 승인했다가 실패로 닫힌 카드, #4986).
 * - **거부**: 거부한 본인을 빼고. 영수증 줄과 함께 서기도 한다.
 * - 그 밖의 상태(끝·취소·실행 중·생각 중·결정 대기)에는 없다.
 *
 * `state` 는 `RequestBundleState`, `receiptNote` 는 이 기기·세션이 낸 결정 영수증의 문장이다(없으면 비워 둔다).
 */
export function cardReproposeReason(
  state: string,
  viewerDecided: boolean,
  receiptNote?: string | null
): ReproposeReason | null {
  if (state === "expired") {
    const spoken =
      approvalCardNoteSpoken({
        receiptNote,
        settled: true,
        hasTarget: true,
        pendingHere: false,
        offline: false,
      });
    return spoken ? null : "expired";
  }
  return closedCardReproposeReason(state, viewerDecided);
}

/**
 * 「다시 요청」이 서는 곳 (#3738, #5171): 카드를 올린 이가 에이전트로 풀리고 카드가 선 채널을 알 때만 있다. 올린 이가 에이전트로
 * 풀리지 않으면(디렉터리에 없음) 단추를 세우지 않는다. 누르면 아무 일도 없는 컨트롤은 고장 난 버튼으로 읽힌다. 웹과 폰이 같은 함수를
 * 읽는다(원래 웹 `AgentCard` 안에 있던 판정을 옮겼다).
 */
export function reproposeTarget(
  card: { requestedByMemberId?: string; channelId?: string },
  directory: Directory
): { agent: RosterMember; channelId: string } | null {
  const requester =
    card.requestedByMemberId !== undefined
      ? memberFor(directory, card.requestedByMemberId)
      : null;
  const channelId = card.channelId;
  return requester?.kind === "agent" && channelId !== undefined
    ? { agent: requester, channelId }
    : null;
}

/**
 * 「다시 제안해 달라고 하기」가 입력창에 넣는 초안.
 *
 * 멘션은 `@handle` 한 토큰이다(서버가 멘션을 판정한다 — 클라이언트는 본문에서
 * 이름을 해석하지 않는다). 뒤에 공백을 둬서 사람이 이어 쓸 수 있게 한다.
 * 이유를 생략하면 만료다(이 함수의 처음 쓰임).
 */
export function reproposeDraft(
  handle: string,
  reason: ReproposeReason = "expired"
): string {
  switch (reason) {
    case "declined":
      return `@${handle} 아까 올린 요청이 거부됐어요. 내용을 바꿔서 다시 제안해 주세요. `;
    case "failed":
      return `@${handle} 아까 요청한 일을 끝내지 못했어요. 다시 해 주세요. `;
    default:
      return `@${handle} 아까 올린 승인 요청이 만료됐어요. 다시 제안해 주세요. `;
  }
}

/**
 * 인박스 「처리할 일」 줄의 기한 말. 서버가 정한 기한이 이미 지난 줄은 결정 컨트롤이
 * 서지 않는다(`FeedItem.deadlinePassed`) — 여기는 그 줄이 무엇을 말하는지만 정한다.
 */
export const EXPIRED_ROW_COPY = REQUEST_WORD.expired;

/**
 * 서버 만료 스윕이 승인 카드 아래에 남기는 줄의 한국어 문구 (#4705, ADR-0186 v5 검수 L4).
 *
 * 스윕(`approval_sweep.rs`)은 만료한 승인마다 `tool_result` 한 줄을 쓰고 본문은 영어 기본
 * 문구(「Tool call expired without a human approval.」), props 는 `is_error: true` 에
 * `status: "expired"` 다. 그대로 그리면 소유자 1:1 대화에 영어 문장과 「실패」 칩이 선다. 아무도
 * 부르지 않은 카드가 조용히 만료된 것은 실패가 아니라 소식이 없는 것이다(ADR-0132: 침묵은 실패가
 * 아니다). 그래서 한국어 한 줄과 「만료됨」(중립)으로 그린다.
 */
export const EXPIRED_LINE_TITLE = REQUEST_WORD.expired;
export const EXPIRED_LINE_NOTE = APPROVAL_EXPIRED_SENTENCE;

/**
 * 스윕 줄이 말할 문장. 서버가 이미 **한국어**로 쓴 줄(인플레이스 카드의 「시간이 지나 요청을 처리하지
 * 않았어요. 다시 불러 주세요.」)은 다음 행동까지 말하므로 그대로 두고, 영어 기본 문구(한글이 하나도
 * 없는 본문)와 빈 본문만 위의 한국어 한 줄로 바꾼다. 영어 문구의 글자를 맞춰 보지 않는다: 서버가
 * 문구를 바꿔도(한국어로 고쳐도) 이 판정은 그대로 맞다.
 */
export function expiryLineSentence(body: string | null | undefined): string {
  return expiryLineBody(body) ?? EXPIRED_LINE_NOTE;
}

export function expiryLineBody(body: string | null | undefined): string | undefined {
  const text = typeof body === "string" ? body.trim() : "";
  return /[\u3131-\u318e\uac00-\ud7a3]/.test(text) ? text : undefined;
}

/** 스윕이 남긴 줄인가: `status` 가 정확히 `expired` 이고 어느 승인의 줄인지(`approval_id`)를 안다. */
export function isApprovalExpiryLine(
  props: Record<string, unknown> | undefined
): boolean {
  if (props === undefined || props === null) return false;
  const approvalId = props["approval_id"];
  return (
    (props["status"] === "expired" || props["code"] === "approval_expired") &&
    typeof approvalId === "string" &&
    approvalId !== ""
  );
}
