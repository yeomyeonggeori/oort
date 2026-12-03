import type { MessageService } from '@momo/core/i18n';

// =============================================================================
// 사진 카드의 문장 — 전부 해요체, 용도 먼저 (#4181).
//
// 첨부 코어 문장(`ATTACH_COPY`·`uploadIssueCopy`)은 합쇼체이고 웹과 공유하므로 건드리지
// 않는다. 이 카드는 폰에만 있고 권한을 사람 말로 설명하는 자리라서 이슈가 해요체를
// 못 박았다(「사람 말·해요체」). 권한 4상태 어디에도 「허용하십시오」식 지시는 없다 —
// 무엇이 보이는지, 무엇이 기기 밖으로 나가는지, 다음에 무엇을 누르는지만 말한다.
//
// 마침표: 제목·라벨·한 줄 상태는 마침표가 없다. 설명(detail)과 두 문장 이상인 안내는 문장마다 마침표다.
// =============================================================================

export function photoCopy(formatMessage: MessageService['formatMessage']) {
  return {
  /** 카드 전체의 이름(낭독). */
  card: formatMessage('attachments.photoCard.card'),
  /** 뒤로 원. 메뉴로 접혀 들어간다. */
  back: formatMessage('attachments.photoCard.back'),
  backHint: formatMessage('attachments.photoCard.backHint'),
  /** 선택이 없을 때의 알약. 시스템 사진 창(`pickPhoto`)을 연다. */
  allPhotos: formatMessage('attachments.photoCard.allPhotos'),
  allPhotosHint: formatMessage('attachments.photoCard.allPhotosHint'),

  // ---- 권한 미결정 ----------------------------------------------------------
  askTitle: formatMessage('attachments.photoCard.askTitle'),
  askDetail:
    formatMessage('attachments.photoCard.askDetail'),
  allow: formatMessage('attachments.photoCard.allow'),
  allowHint: formatMessage('attachments.photoCard.allowHint'),

  // ---- 권한 거부 ------------------------------------------------------------
  deniedTitle: formatMessage('attachments.photoCard.deniedTitle'),
  deniedDetail:
    formatMessage('attachments.photoCard.deniedDetail'),
  openSettings: formatMessage('attachments.photoCard.openSettings'),
  pickFromAll: formatMessage('attachments.photoCard.pickFromAll'),

  // ---- 일부 허용(limited) — 정상 경로다 -------------------------------------
  limitedNote: formatMessage('attachments.photoCard.limitedNote'),
  // 알약의 「전체 사진」(시스템 창에서 전체 보관함에서 고르기)과 소리가 다르게 — 이 링크는 **앱에 보여
  // 주는 사진의 범위**를 바꾼다.
  limitedMore: formatMessage('attachments.photoCard.limitedMore'),
  limitedMoreHint: formatMessage('attachments.photoCard.limitedMoreHint'),

  // ---- 그리드 상태 ----------------------------------------------------------
  // 둘 다 **눈에 보이는 문구가 아니라 낭독 라벨**이다 — 보이는 쪽은 비어 있거나(확인) 중성 스켈레톤(불러오기)이라
  // 변신 도중 번쩍이지 않는다(design-review M5).
  checking: formatMessage('attachments.photoCard.checking'),
  loading: formatMessage('attachments.photoCard.loading'),
  loadFailed: formatMessage('attachments.photoCard.loadFailed'),
  retry: formatMessage('attachments.photoCard.retry'),
  emptyTitle: formatMessage('attachments.photoCard.emptyTitle'),
  emptyDetail: formatMessage('attachments.photoCard.emptyDetail'),
  emptyLimitedDetail: formatMessage(
      'attachments.photoCard.emptyLimitedDetail',
    ),

  // ---- 첨부 ----------------------------------------------------------------
  /** 선택이 있을 때의 알약. */
  attach: (count: number) => formatMessage('attachments.photoCard.attach', {count}),
  /** 파일로 바꾸는 중(사진마다 짧다. iCloud 에 있으면 길다). */
  preparing: (done: number, total: number) =>
    formatMessage('attachments.photoCard.preparing', {done,total}),
  /** 같은 말의 낭독판 — 진행 숫자는 장마다 다시 읽으면 시끄러워서 시작에 한 번만 알린다. */
  preparingStart: formatMessage('attachments.photoCard.preparingStart'),
  /** 한 장이 iCloud 에서 내려오는 동안. */
  downloading: formatMessage('attachments.photoCard.downloading'),
  /** 하나도 못 가져왔다. */
  resolveFailed: formatMessage('attachments.photoCard.resolveFailed'),
  /** iCloud 에서 받지 못했다. 다음 행동이 연결 확인이다. */
  cloudFailed:
    formatMessage('attachments.photoCard.cloudFailed'),
  /** 일부만 가져왔다. */
  partialFailed: (failed: number) => formatMessage('attachments.photoCard.partialFailed', {failed}),
  /** 상한에서 더 고르려 했다. */
  capped: (room: number) => formatMessage('attachments.photoCard.capped', {room}),
  /** 상한이 이미 찼다(트레이에 20개). */
  full: formatMessage('attachments.photoCard.full'),

  // ---- 낭독 ----------------------------------------------------------------
  /** 사진 한 장의 이름. 날짜가 있으면 날짜를 앞에. */
  photo: (dateLabel: string | null) =>
    dateLabel === null ? formatMessage('attachments.photoCard.photo') : formatMessage('attachments.photoCard.photoDated', {dateLabel}),
  // 「선택됨」은 `accessibilityState.selected` 가 읽는다. 값에 또 적으면 두 번 읽히고, 안 고른 칸마다
  // 「선택 안 됨」이 반복된다 — 값은 고른 칸의 순번만 말한다.
  order: (order: number) => formatMessage('attachments.photoCard.order', {order}),
} as const;
}

export type PhotoCopy = ReturnType<typeof photoCopy>;
