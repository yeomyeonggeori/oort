import {
  approvalRowControl,
  awaitedApprovalId,
  type RowControl,
} from "@momo/core/features/approvals/canDecide";
import type { FeedItem } from "@momo/core/features/inbox/model";
import type { ApprovalStatus } from "@momo/core/features/timeline/agentCardModel";
import {
  decisionErrorText,
  decisionNoteText,
  type DecisionOutcome,
} from "@momo/core/features/timeline/approvalDecision";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";

// =============================================================================
// 승인함의 판정들 (goal W-AP1). 순수 함수만, DOM 없이 단언 가능하게.
//
// 이 파일이 존재하는 이유는 취향이 아니라 이 표면이 **되돌릴 수 없는 액션**을
// 다루기 때문이다. 승인은 이 제품에서 되돌릴 수 없는 유일한 액션 계열이고,
// 그러므로 "언제 결정 컨트롤을 세우는가"와 "결정의 답을 무슨 색으로 말하는가"는
// 컴포넌트 안에서 삼항 연산자로 흩어져 있으면 안 된다. 흩어지면 조건 하나가
// 조용히 뒤집혀도 아무 테스트도 이름을 부르며 실패하지 않는다.
//
// 세 가지 판정이 여기 산다:
//   ① `approvalsPanelState` — 목록 한 판이 지금 무엇인가 (4상태 + 목록).
//   ② `approvalRowControl`  — 이 행에 결정 컨트롤을 붙일 자격이 있는가.
//   ③ `decisionNote`        — 원장이 답한 것을 사람에게 무엇이라 말하는가.
// =============================================================================

// ---- ① 목록 한 판의 상태 ---------------------------------------------------

/**
 * 이 표면의 의무 4상태(design-taste-web §5)에 목록을 더한 것.
 *
 * `unavailable`이 `error`와 **다른 칸**인 것이 이 goal의 핵심이다. 서버가
 * "그런 경로 없다"고 답한 것(404/405/501)은 장애가 아니라 아직 없는 기능이고,
 * 그 둘을 한 칸에 넣으면 화면은 기다리면 될 일을 다시 시도할 일로 말한다
 * (features/capabilities/serverSurfaces.ts 상단의 규약).
 */
export type PanelState = "unavailable" | "loading" | "error" | "empty" | "list";

export interface PanelInput {
  /** 첫 응답이 아직 오지 않았다. */
  isLoading: boolean;
  /** 서버가 이 경로를 모른다고 직접 답했다(`serverSaysAbsent`). */
  absent: boolean;
  /** 그 밖의 실패. 네트워크·5xx·권한. */
  error: boolean;
  /** 지금 손에 있는 행의 수. 캐시된 행도 포함한다. */
  count: number;
}

/**
 * 순서가 곧 정직함이다.
 *
 * 1. `absent`가 가장 먼저다. 캐시에 행이 남아 있더라도, 결정을 받아 줄 경로가
 *    없는 서버에서 결정 컨트롤이 달린 목록을 그리는 것은 누를 수 없는 버튼을
 *    세우는 일이다. 이 표면에서 그것은 "허가를 기다리는 일이 있다"는 거짓말이다.
 * 2. 그다음이 로딩이다. 단, **손에 행이 있으면 로딩으로 덮지 않는다**(P15):
 *    재조회 때마다 목록이 스켈레톤으로 바뀌면 결정하려던 행이 눈앞에서 사라진다.
 * 3. 오류도 같은 규칙이다. 마지막으로 받은 목록이 있으면 그것을 계속 보여 준다.
 * 4. 행이 없으면 빈 상태. 인박스에서 비어 있음은 실패가 아니라 설계가 작동한
 *    모습이고, 그 문구는 호출자가 갖는다.
 */
export function approvalsPanelState(input: PanelInput): PanelState {
  if (input.absent) return "unavailable";
  if (input.count > 0) return "list";
  if (input.isLoading) return "loading";
  if (input.error) return "error";
  return "empty";
}

// ---- ② 행 하나의 결정 컨트롤 -----------------------------------------------
// 판정은 코어 `@momo/core/features/approvals/canDecide` 한 곳이다. 여기서는 같은 이름으로 이어 준다.
export { approvalRowControl, awaitedApprovalId, type RowControl };

// ---- ③ 원장의 답을 사람의 문장으로 -----------------------------------------

/**
 * 결정 뒤 목록 위에 남는 한 줄.
 *
 * `tone`이 문자열이 아니라 판정인 것이 이 타입의 전부다. `InlineBanner`의
 * `error`는 `role="alert"`와 --danger를 쓴다: 스크린리더에 끼어들고 빨갛다.
 * 아래 `superseded`가 그 색을 받으면 화면은 **정상적인 상태 전이를 사고로**
 * 말하게 된다.
 */
export interface DecisionNote {
  /**
   *   neutral      기록됐거나, 이미 결정되어 있었다. 조용한 줄.
   *   unavailable  이 서버에 승인 라우트가 없다. 장애가 **아니다** — 목록 쪽이
   *                같은 404를 미제공으로 접으므로 같은 색이어야 한다(2R M1).
   *   error        진짜 실패. 다시 시도할 값이 있다.
   */
  tone: "neutral" | "unavailable" | "error";
  text: string;
  /** 이 안내가 말하는 승인: 결정 응답이 닿은 순간 상세 패널이 보여 주던 승인이다(#5174 L5). 없으면 어느 승인에도 묶이지 않는다. */
  approvalId?: string;
}

/**
 * 결정 영수증 문장이 눈에 보이는 자리는 하나다 (#5174, 화면 검수 3회차 L5).
 *
 * 같은 사실을 두 곳이 따로 지었다: 위 배너는 결정 응답(이벤트)에서 `decisionNote`로, 컨트롤 자리의 줄은 영수증
 * 저장소(상태)에서 `settledStatusLine`으로. 둘이 같은 상수를 읽어 글자가 같았고, 결정 직후에는 둘 다 섰다.
 * 이 함수가 자리를 **한 곳에서** 정한다: 상세 패널이 **같은 승인에 대해 같은 문장**을 이미 말하고 있으면 `true`고,
 * 그때 배너는 눈에서만 물러난다. 배너 노드는 없어지지 않는다: `role=status` 노드가 결과를 한 번 읽어 주고, 패널이
 * 닫히면(원장이 답해 #5116이 선택을 놓으면) 같은 노드가 눈에 보이게 올라와 결과를 남긴다(#5092). 다른 승인이거나
 * 문장이 다르면(이미 결정되어 있었다는 안내 등) 겹치지 않으므로 `false`다.
 */
export function receiptSaidInPane(
  note: DecisionNote | null,
  pane: { approvalId: string | undefined; line: string | null }
): boolean {
  return (
    note !== null &&
    note.approvalId !== undefined &&
    note.approvalId === pane.approvalId &&
    pane.line !== null &&
    pane.line === note.text
  );
}

/**
 * 이미 다른 곳에서 결정된 요청에 두 번째 결정을 보냈을 때 할 말.
 *
 * 폰 푸시에서 승인해 두고 웹 목록을 새로고침하지 않은 채 다시 누르는 것은 예외가
 * 아니라 정상 경로다. 서버는 그때 409에 **결정된 상태를 실은 영수증**으로 답하고
 * (`interpretReceipt`가 그것을 `superseded`로 읽는다), 그것은 실패가 아니라
 * "당신이 원하던 일은 이미 되어 있다"는 답이다.
 */
const SUPERSEDED_FALLBACK_KEY = "inbox.approval.supersededFallback" as const;

/**
 * 승인/거부 영수증의 정본 문장 — **모바일과 같은 한 벌** (2R M2 + N1).
 *
 * 이 문장들은 모바일 `decisionReceiptCopy`(`InboxScreen.tsx`, goal M-AP1)와 글자까지
 * 같다. 같은 원장이 답한 같은 사실을 두 클라이언트가 다르게 말하면 둘 중 하나는
 * 반드시 낡는다.
 *
 * **약속하지 않는 것이 이 한 벌의 설계다.** 영수증은 *원장에 무엇이 적혔는지*까지만
 * 말하고 그 뒤에 무엇이 일어나는지는 말하지 않는다. `approve_run`
 * (`routes/approvals.rs:475-500`)은 락과 여기 사이에 실행이 hold를 떠났으면
 * **resume job 없이** 200으로 끝나고, 정상 경로에서도 재개는 outbox를 거치는
 * 비동기다. 그래서 "바로 실행합니다"는 계약이 지킬 수 없는 약속이었다.
 *
 * 거부 영수증에서 「이 실행은 이어지지 않습니다」를 **뗀 것이 2R M2의 정정이다**.
 * 참인 절이긴 했지만 앞을 내다보는 절이고, 영수증이 말할 수 있는 것은 원장에 적힌
 * 것뿐이라는 이 한 벌의 규칙을 스스로 어기고 있었다. (한 번에 결정되는
 * 지금(#3819)은 누르기 전에 말하는 확정 문장이 없고, 카드의 영향·결정 권한 행이 그
 * 자리를 진다.)
 */
export const APPROVED_RECEIPT_KEY = "inbox.approval.receiptApproved" as const;
export const REJECTED_RECEIPT_KEY = "inbox.approval.receiptRejected" as const;

/** 만료·취소로 끝난 요청에 말하는 문장. `supersededCopy`와 `settledStatusLine`이 한 벌을 나눠 쓴다. */
const EXPIRED_COPY_KEY = "inbox.approval.receiptExpired" as const;
const CANCELLED_COPY_KEY = "inbox.approval.receiptCancelled" as const;

/**
 * 이미 결정돼 있던 요청에는 **원장에 적힌 방향**을 말한다 (2R M2).
 *
 * 앞 판은 `outcome.status`를 버리고 "다른 곳에서 이미 결정되었습니다." 한 문장으로
 * 접었다. 그 문장은 사람이 자기가 누른 대로 됐다고 읽게 만든다 — 그런데 내가 승인을
 * 눌렀는데 원장에 **거부**가 적혀 있을 수 있다(폰에서 먼저 거부했거나, 다른 사람이
 * 결정했거나). 되돌릴 수 없는 액션 계열에서 방향을 삼키는 것은 결정을 삼키는 것과
 * 같은 크기의 거짓말이다.
 *
 * 네 갈래는 원장의 어휘 그대로이고, 모르는 상태는 지어내지 않고 서버가 준 note를
 * 먼저 쓴다.
 */
function supersededCopy(
  outcome: DecisionOutcome,
  formatMessage: LocaleService["formatMessage"]
): string {
  if (outcome.status === "approved") return formatMessage("inbox.approval.alreadyApproved");
  if (outcome.status === "rejected") return formatMessage("inbox.approval.alreadyRejected");
  if (outcome.status === "expired") return formatMessage(EXPIRED_COPY_KEY);
  if (outcome.status === "cancelled") return formatMessage(CANCELLED_COPY_KEY);
  return decisionNoteText(outcome, formatMessage) ?? formatMessage(SUPERSEDED_FALLBACK_KEY);
}

/**
 * 결정이 끝난 행이 컨트롤 자리에 말하는 한 줄(#5092). 끝난 상태가 아니면(`pending`) `null`.
 *
 * 문장은 위의 영수증 한 벌 그대로다: 원장에 **무엇이 적혔는지**까지만 말하고, 누가
 * 눌렀는지·그 뒤에 무엇이 일어나는지는 말하지 않는다. 같은 사실을 두 번째 문장으로
 * 짓지 않으려고 새 문구를 만들지 않는다. 상태 이름을 하나씩 비교하지 않고 표 하나로
 * 찾는 이유: 표에 없는 상태가 「끝났다」로 읽히는 길이 없다.
 */
const SETTLED_LINE: Readonly<Partial<Record<ApprovalStatus, PlainMessageKey>>> = {
  approved: APPROVED_RECEIPT_KEY,
  rejected: REJECTED_RECEIPT_KEY,
  expired: EXPIRED_COPY_KEY,
  cancelled: CANCELLED_COPY_KEY,
};

export function settledStatusLine(
  status: ApprovalStatus,
  formatMessage: LocaleService["formatMessage"]
): string | null {
  const key = SETTLED_LINE[status];
  return key === undefined ? null : formatMessage(key);
}

export function decisionNote(
  outcome: DecisionOutcome,
  formatMessage: LocaleService["formatMessage"]
): DecisionNote {
  if (outcome.kind === "committed" && outcome.status === "cancelled") {
    return { tone: "neutral", text: supersededCopy(outcome, formatMessage) };
  }
  if (outcome.kind === "superseded") {
    return { tone: "neutral", text: supersededCopy(outcome, formatMessage) };
  }
  if (outcome.kind === "error") {
    // 2R M1: 같은 404를 목록은 조용히 접고 이 줄만 빨갛게 그리면, 한 화면이
    // 같은 사실을 두 색으로 말한다.
    return {
      tone: outcome.errorCode === "surface_absent" ? "unavailable" : "error",
      text: decisionErrorText(outcome, formatMessage) ?? formatMessage("inbox.approval.decisionFailed"),
    };
  }
  if (outcome.status === "approved") {
    return { tone: "neutral", text: formatMessage(APPROVED_RECEIPT_KEY) };
  }
  if (outcome.status === "rejected") {
    return { tone: "neutral", text: formatMessage(REJECTED_RECEIPT_KEY) };
  }
  // 200을 받았지만 원장이 알아볼 수 없는 상태를 답했다. 무엇으로 기록됐는지
  // 우리가 모르므로, 안다고 말하지 않는다.
  return {
    tone: "neutral",
    text: formatMessage("inbox.approval.decisionSent"),
  };
}

// ---- ④ 배지와 반쪽 원장 (2R M3 · H1) ---------------------------------------

/**
 * 「결정 대기」 탭 배지의 수 (2R M3).
 *
 * 행 수가 아니라 **결정할 수 있는 행 수**다. 배지는 "당신이 지금 해야 할 일이
 * 몇 개인가"를 말하는 자리이고, 결정할 수 없는 행(이미 결정됐거나 자격이 없는
 * 행)이 그 수에 들어가면 사람은 인박스를 열고 셀 것을 찾지 못한다. 판정은
 * `approvalRowControl` 한 벌을 그대로 재사용한다 — 배지가 자기만의 규칙을
 * 갖는 순간, 배지와 목록이 다른 수를 말하기 시작한다.
 *
 * `offline: false`로 세는 이유: 연결이 끊긴 것은 **지금 못 누른다**는 사실이지
 * 할 일이 없다는 사실이 아니다. 끊겼다고 배지가 0이 되면 화면은 오프라인을
 * "처리 완료"로 말하게 된다.
 *
 * 카드를 열어서 결정하는 승인(`open`, #5462)도 센다: 단추가 받은함에 없을 뿐 결정은 여전히 내 몫이다.
 */
export function decidableCount(items: readonly FeedItem[]): number {
  return items.filter(
    (item) =>
      awaitedApprovalId(approvalRowControl(item, { offline: false })) !== null
  ).length;
}

/**
 * 「에이전트」 탭이 반쪽인가 (2R H1).
 *
 * 판정 자체는 **core로 올라갔다**(M-AP1 3R N-B): 모바일 인박스가 같은 자리를
 * 열면서 같은 문장을 두 번 짓게 됐고, 두 벌이 된 판정은 한쪽만 고쳐지는 날이 온다.
 * 여기서는 이름만 이어 준다 — 이 파일을 읽는 호출자가 승인함의 판정들을 한곳에서
 * 찾을 수 있도록.
 */
export { agentsFeedPartial } from "@momo/core/features/inbox/model";
