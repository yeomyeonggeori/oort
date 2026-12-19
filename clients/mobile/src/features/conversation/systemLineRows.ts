import type {TimelineItem} from '@momo/core/features/timeline/model';
import {parseChannelAutomationNotice} from '@momo/core/features/timeline/channelAutomationNotice';
import {isRunCancelledNotice} from '@momo/core/features/timeline/runCancelNotice';
import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {hostedSeatRequestCard} from '@momo/core/features/hostedAgents/seatRequestCard';
import type {Message} from '@momo/core/lib/api';

// =============================================================================
// 폰 대화가 **시스템 줄로 그리는 행**의 판정과 그 둘레의 묶음 규칙 (#5067).
//
// 판정은 코어(`isRunCancelledNotice` · `huddleRecordOf`)가 든다 — 서버 표식(`type: system` · `props.kind`)을 읽는 일이라 웹과 폰이
// 같은 함수를 쓴다. 이 파일은 폰이 그 위에 얹는 두 가지만 든다: 줄로 그릴 **말이 있는가**, 그리고 **다음 행의 묶음**.
// =============================================================================

/**
 * 말풍선 대신 가운데의 시스템 줄(`SystemLine`)로 그릴 행인가. 서버가 문장을 안 줬으면(본문 없음·지워진 행) 줄로 그릴 말이 없다 — 그때는 숨기지 않고
 * 일반 행으로 남는다: 조용히 사라지는 서버 행보다 못생긴 행이 낫다.
 */
export function isSystemLineMessage(
  message: Pick<Message, 'type' | 'props' | 'body' | 'state'> &
    Partial<Pick<Message, 'id' | 'seq' | 'authorMemberId'>>,
): boolean {
  if (
    parseChannelAutomationNotice({
      id: message.id ?? '',
      seq: message.seq ?? 0,
      type: message.type,
      props: message.props,
      authorMemberId: message.authorMemberId ?? '',
    }) !== null
  ) {
    return true;
  }
  return (
    (isRunCancelledNotice(message) && (message.body ?? '').trim() !== '') ||
    isHuddleRecordMessage(message) ||
    // 「추가 요청」 카드(`SeatRequestCard`)도 요청한 사람의 말이 아니라 묶음을 끊는다.
    hostedSeatRequestCard(message) !== null
  );
}

/**
 * 다시 읽거나 재연결 합치기 때 같은 비공개 알림 · 신호 설정 변경 서버 안내가
 * 타임라인에 두 번 서지 않도록 `dedupeKey` 기준 1줄만 남긴다 (#7471).
 */
export function dedupeChannelNoticeTimelineItems(items: TimelineItem[]): TimelineItem[] {
  const seen = new Set<string>();
  let changed = false;
  const out: TimelineItem[] = [];
  for (const item of items) {
    if (item.kind === 'message') {
      const notice = parseChannelAutomationNotice(item.message);
      if (notice !== null) {
        if (seen.has(notice.dedupeKey)) {
          changed = true;
          continue;
        }
        seen.add(notice.dedupeKey);
      }
    }
    out.push(item);
  }
  return changed ? out : items;
}

/**
 * 서버가 허들마다 채널에 남기는 기록 글(`type: system` · `props.kind: huddle` v1, ADR-0122 증보 D-H5, #2768)인가. 이 행은 말풍선이 아니라 카드(통화 중) ·
 * 한 줄(끝남)로 그려지고(`HuddleRecordRow`) 작성자 묶음을 끊는다 — 작성자는 허들을 시작한 사람이지만 그의 말이 아니다. 모르는 종류 · 더 높은 판은 거짓이라
 * 기존 줄로 그려진다.
 */
export function isHuddleRecordMessage(
  message: Pick<Message, 'type' | 'props' | 'state'>,
): boolean {
  return huddleRecordOf(message) !== null;
}

/**
 * 시스템 줄 **바로 다음 행은 새 묶음으로 시작한다**.
 *
 * 줄의 작성자는 멈춘 사람이라서, 코어의 저자 묶음 판정은 그 줄을 「그 사람의 직전 글」로 본다. 멈춘 사람이 곧바로(5분 안에) 새 글을 쓰면 그 글이 이어지는 행이 되어
 * 이름 머리가 걷히는데, 위에는 가운데의 시스템 줄이 있다 — 누구의 글인지 읽을 근거가 없는 행이 된다(코어 `buildTimelineItems` 의 구분선 규칙이 막으려던 같은 일:
 * 「구분선이 저자 묶음의 시각적 실을 끊으면 건너편 행이 자기 저자를 다시 소개해야 한다」). 중단 줄은 구분선처럼 묶음을 끊는다.
 *
 * 코어 `buildTimelineItems` 를 고치지 않는 이유: 웹은 같은 줄을 일반 행으로 그리므로 그쪽 묶음은 그대로가 맞다. 날짜·안 읽음·복구 구분선은 이미 스스로 다음 행의 묶음을
 * 끊으므로 여기서 건드리지 않는다. 바꿀 것이 없으면 입력 배열을 그대로 돌려준다.
 */
export function startGroupAfterSystemLine(items: TimelineItem[]): TimelineItem[] {
  let afterSystemLine = false;
  let changed = false;
  const next = items.map(item => {
    if (item.kind !== 'message' && item.kind !== 'pending') return item;
    const needsStart = afterSystemLine && !item.startsGroup;
    afterSystemLine = item.kind === 'message' && isSystemLineMessage(item.message);
    if (!needsStart) return item;
    changed = true;
    return {...item, startsGroup: true};
  });
  return changed ? next : items;
}
