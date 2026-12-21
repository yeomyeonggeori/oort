// =============================================================================
// 인용 점프가 빈손으로 돌아왔을 때의 고지
// =============================================================================
//
// 화면 안에 인라인으로 있던 문장을 밖으로 꺼냈다. 이유는 하나다 — **측정
// 하네스가 이 문장을 찍어야 하는데**(design-review H-5 는 「코드 확인 / 시각
// SKIPPED」로 남았다), 하네스가 `ConversationScreen` 을 통째로 마운트할 수는
// 없다(쿼리·실시간·세션이 전부 딸려 온다).
//
// 그런데 하네스가 문장을 **베껴 적으면** 그 사진은 증거가 아니다. 배송되는
// 문장이 바뀌어도 사진은 옛말을 계속 하고, 리뷰는 있지도 않은 화면을 본다.
// 그래서 두 곳이 **같은 상수**를 든다.
//
// ## 이것은 실패가 아니라 사실 진술이다 (H-5)
//
// 사람이 인용을 눌렀고, 원본은 **존재하며**, 아직 안 불러왔을 뿐이다. 그래서
// danger 가 아니라 `NoticeBlock` 이고, 첫 줄은 **무슨 일인지**, 둘째 줄은
// **무엇을 하면 되는지**다.
// =============================================================================

import type { MessageService } from '@momo/core/i18n/types';
import { koreanConversationFormat } from './conversationFormat';

interface JumpNotice {
  headline: string;
  detail: string;
}

/**
 * 고지를 **소리로** 말할 때의 한 덩이 (#2584 리뷰 M-2).
 *
 * 상자는 두 줄(무슨 일인지 · 무엇을 하면 되는지)이고, 머리줄은 제목이라 마침표가
 * 없다. 이어 읽을 때 그 자리에 쉼을 둔다. 화면과 낭독이 **같은 상수**에서 오므로
 * 둘은 갈라질 수 없다.
 */
export function jumpNoticeSpeech(notice: JumpNotice): string {
  return notice.detail.trim() === ''
    ? notice.headline
    : `${notice.headline}. ${notice.detail}`;
}

/**
 * **무엇을** 찾다 못 찾았는가 (#1193 · #1196).
 *
 * 같은 기계를 **네 곳**이 탄다. 인용을 누른 사람에게 「인용한 원본」이라고 말하는
 * 것과 ADE 카드의 「대화로」를 누른 사람에게 같은 낱말로 말하는 것은 다른 일이다:
 * 뒤의 사람은 인용을 누른 적이 없고, 그 화면에서 그 문장은 **거짓**이다. 화면이
 * 「모르면 모른다고 말한다」를 지키는 자리에서 아는 것을 틀리게 말할 수는 없다.
 *
 * #1193 은 그 갈래를 **열기만 했다** — `quote` 와 `session` 둘뿐이었고, 고정 목록과
 * 검색 진입은 여전히 남의 낱말로 말했다(#1196):
 *
 *   - 고정(`pin`) — 고정 목록에서 원본으로 가는 점프가 「인용한 원본」이라고
 *     말했다. 그 사람은 인용이 아니라 **고정**을 눌렀다. #1193 이 `onJumpToPinned`
 *     의 주어를 `'quote'` 로 둔 채 갈래만 열어 둔 자리이고, 이 값이 그 소비다.
 *   - 검색(`search`) — 진입 앵커의 문장은 화면 안에 인라인으로 적혀 있었다. 그
 *     경로가 이제 같은 착지 기계를 타므로(#1196) 문장도 같은 곳에 산다. **낱말은
 *     한 글자도 안 바뀐다** — 옮겨 온 것이지 새로 쓴 것이 아니다.
 *
 * 조사가 낱말마다 갈린다: 「원본은 · 원본을」과 「메시지는 · 메시지를」. 그래서
 * 주어를 접두사로 갈아 끼울 수 없고, 문장을 통째로 든다.
 */
export type JumpSubject =
  | 'quote'
  | 'pin'
  | 'search'
  | 'session'
  | 'notification'
  | 'memory'
  | 'approval'
  | 'renotify';

/**
 * 「위쪽에 있다」고 **단정할 수 있는** 주어의 문장.
 *
 * `older` 는 원본의 `seq` 를 알 때만 온다(`Timeline` 이 로드된 가장 오래된 seq 와
 * 견주어 판정한다). 셋 다 그 값을 가질 수 있다 — 인용은 서버가 실어 주고, 고정
 * 목록 항목은 언제나 갖고 있으며, 검색 결과는 `messageId` 와 `seq` 를 함께 든다.
 */
/**
 * 무엇을 하면 되는지 — **어느 주어에서도, 어느 이유에서도 이 한 문장이다.**
 *
 * 그리고 이 문장은 이제 지켜진다: 이대로 하면 그 줄이 도착하는 순간 화면이
 * 데려간다(`ConversationScreen.awaitingJump`, #1209 리뷰 High). 그 전까지 이
 * 문장은 넷 중 하나에서만 참이었다.
 */


/**
 * 왜 못 갔는지에 따라 다른 문장을 든다.
 *
 * - `older` — 원본의 `seq` 를 안다. 그러면 「위쪽에 있다」고 **단정할 수 있다**.
 * - `unknown` — 라이브 프레임으로 온 인용에는 원본 `seq` 가 없다. 어디 있는지
 *   모르면 모른다고 말한다. 「위에 있습니다」는 그 경우 거짓일 수 있다.
 *
 * 세션 앵커(#1193)는 **언제나** `unknown` 이다: 세션 원장이 순서값을 나르지
 * 않으므로 없는 seq 를 지어내는 대신 아는 만큼만 말한다.
 */
export function jumpMissedNotice(
  reason: 'older' | 'unknown',
  subject: JumpSubject = 'quote',
  formatMessage: MessageService['formatMessage'] = koreanConversationFormat,
): JumpNotice {
  // **한 벌뿐이다** (#1209 리뷰 N2). `older` 갈래는 「아직 불러오지 않았습니다.
  // 위로 올려 **이어서** 불러오세요.」였고, 그래서 한 상자가 같은 사실을 세 번
  // 말했다 — 제목이 「더 위쪽에 있습니다」라고 말한 뒤에 「아직 안 불러왔다」를
  // 다시 말하고, 그러고 나서 무엇을 하라고 말한다. 「더 위쪽에 있다」는 이미
  // 「아직 안 불러왔다」를 뜻한다.
  //
  // 더 나쁜 것은 두 갈래가 **같은 손동작을 다른 이름으로** 불렀다는 것이다
  // (「이어서 불러오세요」 vs 「이전 대화를 더 불러오세요」). 한 상자가 같은
  // 세션에서 둘 다 보여 줄 수 있으므로, 사람은 배울 동작이 둘인 줄 알게 된다.
  //
  // 그래서 이유가 정하는 것은 **제목뿐**이다(어디 있는지 아는가). 무엇을 하면
  // 되는지는 어느 갈래에서도 같은 한 가지이므로 문장도 하나다.
  const detail = formatMessage('chat.jump.loadOlder');
  if (subject === 'session') {
    // **`reason` 을 보지 않는다** (리뷰 N1). 세션 원장은 순서값을 나르지 않으므로
    // 이 주어로 오는 점프는 언제나 seq 를 모르고(`ConversationScreen` 이
    // `seq: null` 로 건다), 그래서 「더 위쪽에 있습니다」는 이 자리에서 말할
    // 자격이 없는 문장이다. 배송되지 않는 문구를 들고 있는 것은 다음 사람에게
    // 「이 갈래도 화면에 나온다」는 거짓 정보이고, 테스트가 그것을 지키면 그
    // 거짓말은 초록으로 보존된다.
    return {
      headline: formatMessage('chat.jump.sessionMissing'),
      detail,
    };
  }
  if (subject === 'notification') {
    // 다섯 번째 주어 (#2569). 알림을 누른 사람은 인용도 검색도 한 적이 없다 —
    // 남의 낱말로 말하면 #1193·#1196 이 걷어낸 그 거짓말이 돌아온다.
    //
    // 세션 앵커와 같은 이유로 `reason` 을 보지 않는다: 알림은 식별자만 나르므로
    // (ADR-0120 D2-A) 순서값이 없고, 그래서 「더 위쪽에 있습니다」는 이 자리에서
    // 말할 자격이 없는 문장이다.
    return {
      headline: formatMessage('chat.jump.notificationMissing'),
      detail,
    };
  }
  if (subject === 'memory') {
    // 여섯 번째 주어 (#3166). 요약 카드·「기억 n개 참고」 시트의 근거를 누른 사람은
    // 인용도 고정도 누른 적이 없다. 근거는 seq를 나르므로 `older`를 단정할 수 있다.
    // 이 갈래만 해요체다(새 표면) — 옆 문장들의 말투를 옮기지 않는다.
    return {
      headline:
        reason === 'older'
          ? formatMessage('chat.jump.memoryOlder')
          : formatMessage('chat.jump.memoryMissing'),
      detail,
    };
  }
  if (subject === 'approval') {
    // 일곱 번째 주어 (#4705). 고정·고정 풀기 승인 카드의 「전문 보기」를 누른 사람은 인용도
    // 고정 목록도 누른 적이 없고, ADE 카드의 「이 작업을 시작한 메시지」를 찾는 것도 아니다.
    // 카드는 메시지·채널 id 만 나르므로(순서값 없음) 세션 앵커처럼 `reason` 을 보지 않는다.
    // 이 갈래도 해요체다(새 표면).
    return {
      headline: formatMessage('chat.jump.approvalMissing'),
      detail,
    };
  }
  if (subject === 'renotify') {
    // A2 #7509 (시안 R4-d): 받은편지함 「다시 알림」에서 원문으로 갔는데 원문이 지워졌거나 채널에 없을 때.
    return {
      headline: formatMessage('timeline.renotify.missingMessage'),
      detail: '',
    };
  }
  const keys = {
    quote: ['chat.jump.quoteOlder', 'chat.jump.quoteMissing'],
    pin: ['chat.jump.pinOlder', 'chat.jump.pinMissing'],
    search: ['chat.jump.searchOlder', 'chat.jump.searchMissing'],
  } as const;
  const [olderKey, missingKey] = keys[subject];
  return {
    headline: formatMessage(
      reason === 'older'
        ? olderKey
        : missingKey),
    detail,
  };
}
