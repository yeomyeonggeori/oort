import { ATTACH_COPY, attachmentDisplayName, formatBytes } from "@momo/core/features/attachments/model";
import type { LocaleService, PlainMessageKey } from "@momo/core/i18n";
import {
  isActive,
  itemRatio,
  type DownloadButtonView,
  type DownloadFailure,
  type DownloadItem,
  type DownloadList,
  type RowAction,
} from "./downloadsModel";
import type { RowActionResult } from "./downloadsStore";

// =============================================================================
// 다운로드 패널의 문장 (#4587). 웹 표면이라 해요체다(합쇼체·em-dash·「-하는 중」 없음: 진행 낱말은
// 「명사 + 중」이다, `design_preflight_web.sh`의 progress_word). 이름은 경로가 아니다: 어떤
// 문장도 다운로드 폴더의 경로를 말하지 않는다(셸이 경로를 웹뷰에 주지 않는다).
// =============================================================================

export const DOWNLOAD_COPY = {
  title: "downloads.panel.title",
  openFolder: "downloads.panel.openFolder",
  /** 저장 위치는 고르는 것이 아니라 알리는 것이다(OS의 다운로드 폴더 고정). */
  saveLocation: "downloads.panel.saveLocation",
  empty: "downloads.panel.empty",
  emptyHint: "downloads.panel.emptyHint",
  open: "downloads.action.open",
  reveal: "downloads.action.reveal",
  redownload: "downloads.action.redownload",
  retryDownload: "downloads.action.retryDownload",
  retry: "common.action.retry",
  saving: "common.state.saving",
  downloaded: "downloads.card.downloaded",
  savedLocation: "downloads.card.savedLocation",
  missing: "downloads.row.missing",
  openFailed: "downloads.error.openFailed",
  revealFailed: "downloads.error.revealFailed",
  notOpenable: "downloads.error.notOpenable",
  folderFailed: "downloads.error.folderFailed",
} as const satisfies Record<string, PlainMessageKey>;

const FAILURE_COPY: Record<DownloadFailure, PlainMessageKey> = {
  network: "downloads.failure.network",
  auth: "downloads.failure.auth",
  gone: "downloads.failure.gone",
  "too-large": "downloads.failure.tooLarge",
  denied: "downloads.failure.denied",
  "disk-full": "downloads.failure.diskFull",
  failed: "downloads.failure.failed",
};

export function downloadFailureCopy(
  formatMessage: LocaleService["formatMessage"],
  failure: DownloadFailure
): string {
  return formatMessage(FAILURE_COPY[failure]);
}

const ACTION_LABEL: Record<RowAction, PlainMessageKey> = {
  open: DOWNLOAD_COPY.open,
  reveal: DOWNLOAD_COPY.reveal,
  redownload: DOWNLOAD_COPY.redownload,
  retry: DOWNLOAD_COPY.retry,
};

export function rowActionLabel(
  formatMessage: LocaleService["formatMessage"],
  action: RowAction
): string {
  return formatMessage(ACTION_LABEL[action]);
}

/** 행의 제목: 디스크에 놓인 이름이 있으면 그것이다(Finder에서 찾을 이름). */
export function rowTitle(formatMessage: LocaleService["formatMessage"], item: DownloadItem): string {
  return item.fileName ?? attachmentDisplayName(formatMessage, item);
}

/**
 * 행의 두 번째 줄. 받는 중은 잰 바이트, 끝남은 크기, 지워졌으면 그 사실, 실패는 이유와 다음 행동이다.
 * 퍼센트는 잰 값이 있을 때만 말한다(`itemRatio`가 null이면 받은 바이트만).
 */
export function rowStatusLine(
  formatMessage: LocaleService["formatMessage"],
  item: DownloadItem
): string {
  switch (item.phase) {
    case "receiving": {
      const ratio = itemRatio(item);
      return ratio === null
        ? item.receivedBytes > 0
          ? formatBytes(item.receivedBytes)
          : formatBytes(item.sizeBytes)
        : `${formatBytes(item.receivedBytes)} / ${formatBytes(item.totalBytes ?? item.sizeBytes)}`;
    }
    case "saving":
      return formatMessage(DOWNLOAD_COPY.saving);
    case "failed":
      return downloadFailureCopy(formatMessage, item.failure ?? "failed");
    case "done":
      return item.present === false
        ? formatMessage(DOWNLOAD_COPY.missing)
        : formatBytes(item.sizeBytes > 0 ? item.sizeBytes : item.receivedBytes);
  }
}

/** 상단 단추의 이름. 점·링은 색과 모양이라 보조기술에는 이 문장이 상태를 말한다. */
export function downloadButtonLabel(
  formatMessage: LocaleService["formatMessage"],
  view: DownloadButtonView
): string {
  const progress = view.activity === "progress";
  if (progress && view.badge === "failed") {
    return formatMessage("downloads.button.progressFailed", { activeCount: view.activeCount });
  }
  if (progress && view.badge === "done") {
    return formatMessage("downloads.button.progressDone", {
      activeCount: view.activeCount,
      unseenCount: view.unseenCount,
    });
  }
  if (progress) {
    return formatMessage("downloads.button.progress", { activeCount: view.activeCount });
  }
  if (view.badge === "failed") return formatMessage("downloads.button.failed");
  if (view.badge === "done") {
    return formatMessage("downloads.button.done", { unseenCount: view.unseenCount });
  }
  return formatMessage("downloads.button.title");
}

/**
 * 막 끝난 건을 낭독할 한 줄. 이전 목록과 지금 목록을 비교해 **새로 끝난** 첫 건을 말한다(끝난 것이
 * 없거나 아무것도 안 바뀌면 null). 점은 색이라 이 낭독이 없으면 보조기술은 끝난 줄을 모른다.
 */
export function finishedAnnouncement(
  formatMessage: LocaleService["formatMessage"],
  before: DownloadList,
  after: DownloadList
): string | null {
  for (const item of after) {
    const previous = before.find((candidate) => candidate.id === item.id);
    if (previous === undefined || !isActive(previous) || isActive(item)) continue;
    const name = rowTitle(formatMessage, item);
    return formatMessage(
      item.phase === "done"
        ? "downloads.announcement.finished"
        : "downloads.announcement.failed",
      { name }
    );
  }
  return null;
}

/** 파일 카드 · 미리보기의 받는 중 한 줄. 잰 값이 없으면 퍼센트를 지어내지 않는다. */
export function cardDownloadProgressText(
  formatMessage: LocaleService["formatMessage"],
  progress: { saving: boolean; percent: number | null }
): string {
  if (progress.saving) return formatMessage(DOWNLOAD_COPY.saving);
  if (progress.percent !== null) {
    return formatMessage("attachments.status.downloadingPercent", { percent: progress.percent });
  }
  return formatMessage(ATTACH_COPY.downloading);
}

/**
 * 맥 앱 카드의 저장 위치 한 줄. 셸은 경로를 주지 않으므로 다운로드 폴더 기준이다.
 * 이름 충돌 등으로 실제 저장 이름이 달라졌고 원본·충돌 접미사(` (n)`)를 뗀 이름 모두
 * 무작위 토큰이 아닐 때만 디스크 이름을 함께 적는다.
 */
export function cardSavedLocationText(
  formatMessage: LocaleService["formatMessage"],
  attachment: { name: string; mime: string },
  fileName: string | null
): string {
  const originalName = attachment.name.trim();
  const originalHuman =
    originalName !== "" &&
    attachmentDisplayName(formatMessage, { name: originalName, mime: attachment.mime }) === originalName;
  if (fileName !== null && originalHuman && fileName !== originalName) {
    const withoutCollision = fileName.replace(/ \(\d+\)(?=\.[^.]+$|$)/u, "");
    const savedHuman =
      attachmentDisplayName(formatMessage, { name: fileName, mime: attachment.mime }) === fileName &&
      attachmentDisplayName(formatMessage, { name: withoutCollision, mime: attachment.mime }) ===
        withoutCollision;
    if (savedHuman) {
      return formatMessage("downloads.card.savedLocationNamed", { fileName });
    }
  }
  return formatMessage(DOWNLOAD_COPY.savedLocation);
}

/** 카드 안 「열기」 · 「Finder에서 보기」 실패 안내 한 줄. 성공과 지워짐은 null이다. */
export function cardActionNoticeText(
  formatMessage: LocaleService["formatMessage"],
  action: "open" | "reveal",
  result: RowActionResult
): string | null {
  if (result === "ok" || result === "missing") return null;
  if (result === "not-openable") return formatMessage(DOWNLOAD_COPY.notOpenable);
  return formatMessage(action === "open" ? DOWNLOAD_COPY.openFailed : DOWNLOAD_COPY.revealFailed);
}
