import type { FeedItem } from "../inbox/model";
import { waitsForParticipant } from "../timeline/approvalNote";

/**
 * 받은함이 일반 승인·거부 단추를 세우지 않고 **「열기」만** 세우는 행동 id의 닫힌 목록 (#5462).
 *
 * 계획 카드는 참조 그림과 고지를 본 채로 누르는 동의이고, 세트 카드는 등록할 칸을 골라야 결정된다. 둘 다 그 내용이 받은함 줄에는 없어서
 * 그 대화의 카드에서만 정한다. 서버가 찍는 `decisionMode`는 받은함이 따르지 않는다: 목록 밖의 승인은 받은함에서 그대로 정한다.
 */
export const INBOX_OPEN_ONLY_ACTION_IDS: ReadonlySet<string> = new Set([
  "expression.set.plan",
  "expression.set.create",
]);

/** 이 승인은 받은함에서 결정하지 않고 그 대화의 카드를 열어서 결정하는가. */
export function approvalOpensOnCard(
  item: Pick<FeedItem, "workspaceActionId">
): boolean {
  return (
    item.workspaceActionId !== undefined &&
    INBOX_OPEN_ONLY_ACTION_IDS.has(item.workspaceActionId)
  );
}

// =============================================================================
// 승인 결정 자격의 단일 출처 (#8126). 웹 인박스 · 배지 · 레일 · 내 업무 · 폰 인박스 ·
// 폰 홈 맨 위 · 하단 배지가 모두 이 판정 하나를 읽는다.
//
//   canDecide === false      → 결정 단추 0 · 배지 0 · 「응답 필요」 0
//   canDecide === true       → 결정 가능 (어디서 누르는지는 decisionMode · approvalOpensOnCard가 정함)
//   canDecide === undefined  → 옛 서버: waitsForParticipant로 거르고 나머지는 지금대로
// =============================================================================

export interface ApprovalDecideTarget {
  status?: string;
  canDecide?: boolean;
  workspaceActionId?: string;
  pinnedTargetId?: string;
  requiredRole?: string | null;
}

/**
 * 지금 보는 사람이 이 승인을 결정할 수 있는가.
 *
 * 끝난 승인(`status !== "pending"`)은 늘 거짓이다. 새 서버가 `canDecide`를 주면 그 값을 그대로 믿고,
 * 칸이 없는 옛 서버에서만 `waitsForParticipant`로 참여자 동의 카드를 거른다.
 */
export function canDecideApproval(
  approval: ApprovalDecideTarget,
  viewerId: string | undefined
): boolean {
  if (approval.status !== undefined && approval.status !== "pending") return false;
  if (approval.canDecide === false) return false;
  if (approval.canDecide === true) return true;
  const action =
    approval.workspaceActionId === undefined && approval.requiredRole === undefined
      ? null
      : {
          id: approval.workspaceActionId ?? "",
          requiredRole: approval.requiredRole,
          targetMemberId: approval.pinnedTargetId,
        };
  return !waitsForParticipant(action, viewerId);
}

export type FeedDecideItem = Pick<
  FeedItem,
  "kind" | "pending" | "approvalId" | "canDecide" | "workspaceActionId" | "pinnedTargetId"
>;

/** 피드 한 행이 지금 보는 사람이 결정할 대기 승인인가. */
export function canDecideFeedItem(
  item: FeedDecideItem,
  viewerId?: string
): boolean {
  if (item.kind !== "approval" || !item.pending || item.approvalId === undefined) return false;
  return canDecideApproval(
    {
      status: "pending",
      canDecide: item.canDecide,
      workspaceActionId: item.workspaceActionId,
      pinnedTargetId: item.pinnedTargetId,
    },
    viewerId
  );
}

/**
 * 인박스 · 업무 행이 지금 받을 컨트롤.
 *
 *   none    아무것도 붙지 않는다. 결정할 수 없는 행과, 이미 결정한 승인.
 *   open    승인·거부 대신 「열기」 하나. 그 대화의 카드를 열어서 결정한다.
 *   offline 자리는 지키고 왜 지금 결정할 수 없는지 말한다.
 *   decide  승인/거부 컨트롤. 결정을 보낼 `approvalId`를 함께 싣는다.
 */
export type RowControl =
  | { kind: "none"; approvalId?: undefined }
  | { kind: "offline"; approvalId?: undefined }
  | { kind: "open"; approvalId: string }
  | { kind: "decide"; approvalId: string };

/** 「내가 결정해야 하는 승인」의 id(`decide` · `open`). 배지와 「처리할 일」 수가 이 한 판정을 읽는다. */
export function awaitedApprovalId(control: RowControl): string | null {
  return control.approvalId ?? null;
}

/** 행 하나의 결정 컨트롤 판정. 웹 인박스 · 폰 인박스 · 홈 맨 위 · 배지가 모두 이 한 함수를 읽는다. */
export function approvalRowControl(
  item: FeedDecideItem,
  options: { offline: boolean; settled?: boolean; viewerId?: string }
): RowControl {
  if (options.settled === true || !canDecideFeedItem(item, options.viewerId)) {
    return { kind: "none" };
  }
  const approvalId = item.approvalId!;
  if (approvalOpensOnCard(item)) {
    return { kind: "open", approvalId };
  }
  if (options.offline) return { kind: "offline" };
  return { kind: "decide", approvalId };
}

/** 배지가 셀 결정 대기 승인 id 목록. 연결이 끊겨도 할 일은 사라지지 않으므로 `offline: false`로 묻는다. */
export function decidableApprovalIds(
  items: readonly FeedDecideItem[],
  viewerId?: string
): string[] {
  const out: string[] = [];
  for (const item of items) {
    const id = awaitedApprovalId(approvalRowControl(item, { offline: false, viewerId }));
    if (id !== null) out.push(id);
  }
  return out;
}
