import {
  canRetry,
  effectiveTotal,
  isOpenableFileName,
  itemRatio,
  type DownloadFailure,
  type DownloadItem,
  type DownloadList,
} from "@/features/downloads/downloadsModel";

// =============================================================================
// 첨부 카드 · 사진 미리보기 · 라이트박스가 함께 읽는 내려받기 상태 모델 (#6674).
//
// 이 파일은 순수하다: React, 저장소, DOM, 셸 호출이 없다.
//
// 규칙:
//   · 맥 앱은 `downloadsStore` 목록에서 같은 첨부(workspaceId · channelId · attachmentId)의
//     가장 최근 항목을 읽어 상태로 옮긴다.
//   · 맥 앱에서 끝난 기록(`phase === "done"`)은 **디스크 존재 확인이 참(`present === true`)일 때만**
//     완료로 그린다. 파일이 지워졌거나(`present === false`) 재시작 직후 아직 묻지 않았으면
//     (`present === null`) 처음 모습(`idle`)이다 — 없는 파일에 「열기」를 세우지 않는다.
//   · 진행률은 잰 바이트와 전체 크기가 모두 있을 때만 퍼센트를 낸다(모르면 `null`, 0%를 짓지 않는다).
//   · 화면 낭독은 **단계 전이**마다 한 번만 한다(진행률 숫자 변화 · 앱 재시작 복원은 낭독하지 않는다).
// =============================================================================

export type AttachmentDownloadStatus =
  | { readonly phase: "idle" }
  | {
      readonly phase: "downloading";
      /** 0..1 잰 비율. 첫 바이트 전이거나 전체 크기를 모르면 null(흐르는 막대). */
      readonly ratio: number | null;
      /** 0..100 정수 퍼센트. ratio가 null이면 null. */
      readonly percent: number | null;
      /** 맥 앱 셸이 받은 바이트를 다운로드 폴더에 쓰는 구간. */
      readonly saving: boolean;
      readonly receivedBytes: number;
      readonly totalBytes: number | null;
    }
  | {
      readonly phase: "done";
      /** 맥 앱(true)은 열기 · Finder에서 보기 · 저장 위치를 보이고, 브라우저(false)는 완료 표시만. */
      readonly desktop: boolean;
      /** 맥 앱 `downloadsStore` 항목 id(열기 · Finder에서 보기 호출에 쓴다). 브라우저는 null. */
      readonly downloadId: string | null;
      /** 셸이 다운로드 폴더에 실제로 저장한 파일 이름(경로 아님). 브라우저는 null. */
      readonly fileName: string | null;
      /** 셸 열기 허용 목록(`isOpenableFileName`) 통과 여부. 브라우저는 false. */
      readonly openable: boolean;
    }
  | {
      readonly phase: "failed";
      readonly failure: DownloadFailure;
      readonly retryable: boolean;
      /** 맥 앱 실패 항목 id(다시 받기 시 기존 실패 행을 새 건으로 바꾼다). 브라우저는 null. */
      readonly downloadId: string | null;
    };

export type AttachmentDownloadPhase = AttachmentDownloadStatus["phase"];

/** `useSyncExternalStore` 스냅샷 안정성을 위한 단일 idle 참조. */
export const IDLE_ATTACHMENT_DOWNLOAD: Extract<AttachmentDownloadStatus, { phase: "idle" }> = {
  phase: "idle",
};

/** 다운로드 목록(최신순)에서 이 첨부의 가장 최근 항목을 찾는다. */
export function latestDownloadForAttachment(
  list: DownloadList,
  workspaceId: string,
  channelId: string,
  attachmentId: string
): DownloadItem | null {
  for (const item of list) {
    if (
      item.source.workspaceId === workspaceId &&
      item.source.channelId === channelId &&
      item.source.attachmentId === attachmentId
    ) {
      return item;
    }
  }
  return null;
}

/**
 * 0..1 비율을 화면 퍼센트(1..100)로 옮긴다.
 *   · 첫 바이트 전이거나 전체 크기를 모르면(`ratio === null`) null(0%를 짓지 않는다).
 *   · 바이트가 오기 시작한 구간(`0 < ratio < 1`)은 1..99로 묶어 첫 작은 청크가 0%로 보이거나
 *     끝나기 전 99.6%가 100%로 앞서 보이는 일을 막는다.
 */
export function ratioToPercent(ratio: number | null, saving: boolean): number | null {
  if (ratio === null) return null;
  if (saving || ratio >= 1) return 100;
  return Math.min(99, Math.max(1, Math.floor(ratio * 100)));
}

/** 두 내려받기 상태 스냅샷이 값으로 같은가(불필요한 리렌더 방지). */
export function statusEqual(a: AttachmentDownloadStatus, b: AttachmentDownloadStatus): boolean {
  if (a === b) return true;
  if (a.phase !== b.phase) return false;
  if (a.phase === "idle") return true;
  if (a.phase === "downloading" && b.phase === "downloading") {
    return (
      a.ratio === b.ratio &&
      a.percent === b.percent &&
      a.saving === b.saving &&
      a.receivedBytes === b.receivedBytes &&
      a.totalBytes === b.totalBytes
    );
  }
  if (a.phase === "done" && b.phase === "done") {
    return (
      a.desktop === b.desktop &&
      a.downloadId === b.downloadId &&
      a.fileName === b.fileName &&
      a.openable === b.openable
    );
  }
  if (a.phase === "failed" && b.phase === "failed") {
    return (
      a.failure === b.failure &&
      a.retryable === b.retryable &&
      a.downloadId === b.downloadId
    );
  }
  return false;
}

/** `downloadsStore` 항목 하나를 카드 · 미리보기 · 라이트박스의 공용 상태로 옮긴다. */
export function statusFromDownloadItem(item: DownloadItem | null): AttachmentDownloadStatus {
  if (item === null) return IDLE_ATTACHMENT_DOWNLOAD;
  if (item.phase === "receiving" || item.phase === "saving") {
    const ratio = itemRatio(item);
    const saving = item.phase === "saving";
    const percent = ratioToPercent(ratio, saving);
    return {
      phase: "downloading",
      ratio,
      percent,
      saving,
      receivedBytes: item.receivedBytes,
      totalBytes: effectiveTotal(item),
    };
  }
  if (item.phase === "done") {
    // 파일이 그 자리에 확인됐을 때만 완료 표시. 지워졌거나(false) 아직 안 물었으면(null) 처음 모습.
    if (item.present !== true || item.fileName === null) return IDLE_ATTACHMENT_DOWNLOAD;
    return {
      phase: "done",
      desktop: true,
      downloadId: item.id,
      fileName: item.fileName,
      openable: isOpenableFileName(item.fileName),
    };
  }
  const failure = item.failure ?? "failed";
  return {
    phase: "failed",
    failure,
    retryable: canRetry(failure),
    downloadId: item.id,
  };
}

/** 다운로드 목록에서 이 첨부의 공용 상태를 계산한다. */
export function statusFromDownloadList(
  list: DownloadList,
  workspaceId: string,
  channelId: string,
  attachmentId: string
): AttachmentDownloadStatus {
  return statusFromDownloadItem(latestDownloadForAttachment(list, workspaceId, channelId, attachmentId));
}

/**
 * 재시작으로 복원된 완료 항목(`present === null`)이 있어 셸 존재 확인(`refreshPresence`)이 필요한가.
 * 필요하면 그 항목 id를, 아니면 null을 돌려준다.
 */
export function needsPresenceProbe(
  list: DownloadList,
  workspaceId: string,
  channelId: string,
  attachmentId: string
): string | null {
  const item = latestDownloadForAttachment(list, workspaceId, channelId, attachmentId);
  if (item === null || item.phase !== "done" || item.fileName === null || item.present !== null) {
    return null;
  }
  return item.id;
}

/**
 * 브라우저 세션 내려받기의 다음 진행 상태. `downloadsModel.receiveBytes`와 같은 규율이다:
 * 받은 양은 줄지 않고 전체를 넘지 않으며, 첫 바이트 전이거나 전체 크기를 모르면 ratio/percent는 null이다.
 */
export function nextBrowserProgress(
  current: Extract<AttachmentDownloadStatus, { phase: "downloading" }>,
  loaded: number,
  total: number | null,
  fallbackSizeBytes: number
): Extract<AttachmentDownloadStatus, { phase: "downloading" }> {
  const knownTotal = total !== null && total > 0 ? total : current.totalBytes;
  const bounded = knownTotal === null ? loaded : Math.min(loaded, knownTotal);
  const receivedBytes = Math.max(current.receivedBytes, Math.max(0, bounded));
  const effective =
    knownTotal !== null && knownTotal > 0
      ? knownTotal
      : fallbackSizeBytes > 0
        ? fallbackSizeBytes
        : null;
  const ratio = effective !== null && receivedBytes > 0 ? Math.min(1, receivedBytes / effective) : null;
  const percent = ratioToPercent(ratio, false);
  if (
    receivedBytes === current.receivedBytes &&
    knownTotal === current.totalBytes &&
    ratio === current.ratio &&
    percent === current.percent
  ) {
    return current;
  }
  return {
    phase: "downloading",
    ratio,
    percent,
    saving: false,
    receivedBytes,
    totalBytes: knownTotal,
  };
}

export type DownloadAnnouncementKind = "started" | "finished" | "failed";

/**
 * 상태가 바뀔 때 화면 낭독에 알릴 종류.
 *   · 진행률 숫자만 바뀌는 중(`downloading → downloading`)은 null(매 틱 읽지 않는다).
 *   · 앱 재시작 뒤 존재 확인으로 복원된 완료(`idle → done`)는 null(과거 기록은 소음이다).
 *   · 사용자가 내려받기를 시작하거나, 받던 건이 끝나거나 실패했을 때만 한 번 알린다.
 */
export function downloadAnnouncementKind(
  previous: AttachmentDownloadPhase,
  next: AttachmentDownloadPhase
): DownloadAnnouncementKind | null {
  if (previous === next) return null;
  if (next === "downloading") return "started";
  if (previous === "downloading" && next === "done") return "finished";
  if (previous === "downloading" && next === "failed") return "failed";
  return null;
}
