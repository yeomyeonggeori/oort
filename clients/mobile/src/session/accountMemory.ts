import type {LedgerRow} from '@momo/core/lib/accountSet';

import {forgetAttachmentTrays} from '../features/attachments/draftStore';
import {forgetDraftsOf} from '../features/conversation/drafts';
import {forgetFailedSendsOf} from '../features/conversation/failedSends';
import {stopSendLine} from '../features/conversation/sendLine';
import {resetConnectRoute} from '../features/onboarding/phoneFlow';
import {clearDraft as clearDelegateDraft} from '../features/work/delegate/session';
import {forgetSearchRecents, recentsScope} from '../features/search/searchRecents';
import {clearEntryDrafts} from '../lib/entryDrafts';
import {dismissDeliveredNotifications} from '../push/dismissDelivered';
import {clearPresentationState} from '../push/presentation';
import {clearPushActionSession} from '../push/pushActionSession';
import {clearPushFetchSession} from '../push/pushFetchSession';
import {clearPushOptOut} from '../push/pushOptOut';
import {forgetQueuedRepliesOf} from '../push/queuedReplies';

// =============================================================================
// 화면이 내려가도 남는 것 (#4289, ADR-0227 D5 · I-5): 모듈의 메모리와, 이 폰에 적힌 한 사람의 것.
//
// 앞 화면이 내려갈 때 스스로 비우는 것이 대부분이다(`session/useSession.tsx` 의 정리 효과와 각 화면의 것). 여기 있는 것은 그러지 않는 것들이다. 메모리의 갈래는
// `__tests__/accountMemoryTable.test.ts` 의 표에 있고, 표에 없는 새 메모리는 그 시험이 막는다.
// =============================================================================

/** 한 계정의 화면이 선 채로 칸이 바뀌었다: 열쇠에 계정이 없는 것을 비운다. 새 화면이 서기 전에 부른다. */
export function forgetScreenMemory(): void {
  clearEntryDrafts();
  resetConnectRoute();
  // 앞 세션이 이미 거뒀지만, 그 뒤에 내려가는 화면이 들고 있던 글을 넘기면 줄이 새로 선다.
  stopSendLine();
}

/** 이 계정이 폰에서 나갔고 다른 계정은 남는다: 그 사람의 것만 비운다. 마지막 계정이면 부르는 쪽이 모두 지운다. */
export function forgetAccountMemory(workspaceId: string, memberId: string): void {
  clearDelegateDraft(workspaceId);
  forgetSearchRecents(recentsScope(workspaceId, memberId));
  forgetAttachmentTrays(workspaceId);
  forgetDraftsOf(memberId);
  forgetFailedSendsOf(memberId);
  forgetQueuedRepliesOf(workspaceId, memberId);
}

/**
 * 화면이 서 있지 않은 알림 계정의 로그인이 끝났다: 알림 확장과 잠금 화면 단추에 놓은 그 사람의 자격, 확장에게 건넨 얼굴과 이름을 지운다(ADR-0227 D11). 내려가며 지울 화면이
 * 없어서 여기서 한다. 나간 것이면(`left`) 와 있는 알림과 「껐다」는 기억, 자격이 지워지기 전에 남은 답장까지다: 까닭은 `useSession.tsx` 의 `leave` 와 같다.
 */
export function forgetIdlePush({workspaceId, memberId}: LedgerRow, left: boolean): void {
  void clearPushFetchSession();
  const cleared = clearPushActionSession();
  void clearPresentationState();
  if (!left) return;
  void cleared.finally(() => forgetQueuedRepliesOf(workspaceId, memberId));
  clearPushOptOut();
  void dismissDeliveredNotifications();
}
