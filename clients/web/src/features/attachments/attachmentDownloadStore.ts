import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { LocaleService } from "@momo/core/i18n";
import { canRetry, type DownloadList } from "@/features/downloads/downloadsModel";
import {
  downloadFailureOf,
  downloads,
  onDownloadsCleared,
  type DownloadsStore,
  type RowActionResult,
} from "@/features/downloads/downloadsStore";
import { IS_TAURI } from "@/lib/env";
import { getCurrentSlot, subscribeAccountErased, subscribeAccountSwitch } from "@/lib/session";
import { createSlotEraseGeneration } from "@/lib/slotEraseGeneration";
import { downloadAttachment } from "./content";
import {
  downloadAnnouncementKind,
  IDLE_ATTACHMENT_DOWNLOAD,
  latestDownloadForAttachment,
  needsPresenceProbe,
  nextBrowserProgress,
  statusEqual,
  statusFromDownloadList,
  type AttachmentDownloadPhase,
  type AttachmentDownloadStatus,
  type DownloadAnnouncementKind,
} from "./attachmentDownloadModel";

// =============================================================================
// 파일 카드 · 사진 미리보기 · 라이트박스의 공용 내려받기 상태 저장소 (#6674).
//
// 두 환경의 진실 원천을 한 인터페이스로 묶는다:
//   · 맥 앱(`IS_TAURI`)  `downloadsStore`가 진실 원천이다(디스크 저장 · 최근 기록 복원 ·
//                        `download_probe` · `download_open` · `download_reveal` 그대로).
//                        재시작 뒤 `present === null`인 복원 항목을 만나면 중복 없이 한 번
//                        `refreshPresence()`를 부르고, 창이 다시 포커스를 받으면 파일 존재를
//                        다시 확인한다(일시 실패했던 복원 항목도 포커스 복귀 때 다시 묻는다).
//   · 브라우저(`!IS_TAURI`) 계정 슬롯별 인메모리 맵이다(새로고침하면 비워짐 · 저장소 접근 0).
//                        `downloadAttachment(..., onProgress)`의 잰 바이트로 진행률을 갱신하고
//                        같은 첨부를 그리는 카드 · 사진 타일 · 라이트박스가 즉시 같은 상태를 본다.
// =============================================================================

export interface DownloadableAttachment {
  id: string;
  name: string;
  mime?: string;
  sizeBytes?: number;
}

const EMPTY_LIST: DownloadList = [];
const NOOP_UNSUB = (): void => undefined;
const PROGRESS_INTERVAL_MS = 250;
const ANNOUNCE_DEDUP_MS = 50;

const DownloadsStoreContext = createContext<DownloadsStore>(downloads);

/** 테스트 전용(또는 격리 스토어 주입): 트리 아래의 첨부 카드 · 미리보기 · 라이트박스에 가짜 의존 스토어를 꽂는다. */
export function DownloadsStoreProvider({
  store,
  children,
}: {
  store: DownloadsStore;
  children: ReactNode;
}) {
  return createElement(DownloadsStoreContext.Provider, { value: store }, children);
}

// ---- 브라우저 세션 내려받기 상태 (계정 슬롯별 인메모리) ---------------------

const slotBrowserStates = new Map<number, Map<string, AttachmentDownloadStatus>>();
const inflightBrowser = new Map<string, Promise<void>>();
const browserListeners = new Set<() => void>();
const browserEraseGen = createSlotEraseGeneration();

function attachmentKey(workspaceId: string, channelId: string, attachmentId: string): string {
  return `${workspaceId}|${channelId}|${attachmentId}`;
}

function inflightKey(slot: number, key: string): string {
  return `${slot}|${key}`;
}

function notifyBrowserListeners(): void {
  for (const listener of browserListeners) listener();
}

function subscribeBrowserDownloads(listener: () => void): () => void {
  browserListeners.add(listener);
  return () => {
    browserListeners.delete(listener);
  };
}

function getBrowserDownloadStatus(key: string): AttachmentDownloadStatus {
  const map = slotBrowserStates.get(getCurrentSlot());
  return map?.get(key) ?? IDLE_ATTACHMENT_DOWNLOAD;
}

function setBrowserDownloadStatus(slot: number, key: string, status: AttachmentDownloadStatus): void {
  let map = slotBrowserStates.get(slot);
  if (map === undefined) {
    map = new Map();
    slotBrowserStates.set(slot, map);
  }
  if (map.get(key) === status) return;
  map.set(key, status);
  if (slot === getCurrentSlot()) notifyBrowserListeners();
}

function clearBrowserSlot(slot: number): void {
  browserEraseGen.bump(slot);
  const had = slotBrowserStates.delete(slot);
  const prefix = `${slot}|`;
  for (const key of [...inflightBrowser.keys()]) {
    if (key.startsWith(prefix)) inflightBrowser.delete(key);
  }
  for (const key of [...recentAnnouncements.keys()]) {
    if (key.startsWith(prefix)) recentAnnouncements.delete(key);
  }
  if (had && slot === getCurrentSlot()) notifyBrowserListeners();
}

subscribeAccountSwitch(() => {
  notifyBrowserListeners();
});

subscribeAccountErased(({ slot }) => {
  clearBrowserSlot(slot);
});

if (typeof onDownloadsCleared === "function") {
  onDownloadsCleared((slot) => {
    clearBrowserSlot(slot);
  });
}

function startBrowserDownload(
  workspaceId: string,
  channelId: string,
  attachment: DownloadableAttachment
): Promise<void> {
  const slot = getCurrentSlot();
  const key = attachmentKey(workspaceId, channelId, attachment.id);
  const runKey = inflightKey(slot, key);
  const existingRun = inflightBrowser.get(runKey);
  if (existingRun !== undefined) return existingRun;

  const existingStatus = slotBrowserStates.get(slot)?.get(key);
  if (existingStatus?.phase === "failed" && !existingStatus.retryable) {
    return Promise.resolve();
  }

  const startedErase = browserEraseGen.current(slot);
  const fallbackSize =
    typeof attachment.sizeBytes === "number" &&
    Number.isFinite(attachment.sizeBytes) &&
    attachment.sizeBytes > 0
      ? attachment.sizeBytes
      : 0;
  let current: Extract<AttachmentDownloadStatus, { phase: "downloading" }> = {
    phase: "downloading",
    ratio: null,
    percent: null,
    saving: false,
    receivedBytes: 0,
    totalBytes: null,
  };
  setBrowserDownloadStatus(slot, key, current);

  let lastPercent = -1;
  let lastAt = Number.NEGATIVE_INFINITY;

  const run = downloadAttachment(workspaceId, channelId, attachment, (loaded, total) => {
    if (!browserEraseGen.isCurrent(slot, startedErase)) return;
    const next = nextBrowserProgress(current, loaded, total, fallbackSize);
    if (next === current) return;
    const percent = next.percent ?? -1;
    const now = Date.now();
    if (percent === lastPercent && now - lastAt < PROGRESS_INTERVAL_MS) return;
    lastPercent = percent;
    lastAt = now;
    current = next;
    setBrowserDownloadStatus(slot, key, next);
  })
    .then(() => {
      if (!browserEraseGen.isCurrent(slot, startedErase)) return;
      setBrowserDownloadStatus(slot, key, {
        phase: "done",
        desktop: false,
        downloadId: null,
        fileName: null,
        openable: false,
      });
    })
    .catch((error: unknown) => {
      if (browserEraseGen.isCurrent(slot, startedErase)) {
        const failure = downloadFailureOf(error);
        setBrowserDownloadStatus(slot, key, {
          phase: "failed",
          failure,
          retryable: canRetry(failure),
          downloadId: null,
        });
      }
      throw error;
    })
    .finally(() => {
      if (inflightBrowser.get(runKey) === run) inflightBrowser.delete(runKey);
    });

  inflightBrowser.set(runKey, run);
  return run;
}

// ---- 맥 앱 존재 확인 중복 제거 (재시작 복원 1회 · 창 포커스 공유 1개) -------

const probedIdsByStore = new WeakMap<DownloadsStore, Set<string>>();
const focusWatchersByStore = new WeakMap<DownloadsStore, { count: number; teardown: () => void }>();

function probeRestoredOnce(store: DownloadsStore, itemId: string): void {
  let seen = probedIdsByStore.get(store);
  if (seen === undefined) {
    seen = new Set();
    probedIdsByStore.set(store, seen);
  }
  if (seen.has(itemId)) return;
  for (const item of store.getItems()) {
    if (item.phase === "done" && item.fileName !== null && item.present === null) {
      seen.add(item.id);
    }
  }
  seen.add(itemId);
  void store.refreshPresence();
}

function retainFocusPresenceCheck(store: DownloadsStore): () => void {
  if (typeof window === "undefined") return NOOP_UNSUB;
  const existing = focusWatchersByStore.get(store);
  if (existing !== undefined) {
    existing.count += 1;
    return () => releaseFocusPresenceCheck(store);
  }
  const onFocus = () => {
    if (!IS_TAURI) return;
    // 일시 오류로 `present === null`에 머물렀던 복원 항목도 창 포커스 복귀 때 다시 확인한다.
    probedIdsByStore.delete(store);
    if (store.getItems().some((item) => item.phase === "done" && item.fileName !== null)) {
      void store.refreshPresence();
    }
  };
  window.addEventListener("focus", onFocus);
  focusWatchersByStore.set(store, {
    count: 1,
    teardown: () => window.removeEventListener("focus", onFocus),
  });
  return () => releaseFocusPresenceCheck(store);
}

function releaseFocusPresenceCheck(store: DownloadsStore): void {
  const existing = focusWatchersByStore.get(store);
  if (existing === undefined) return;
  existing.count -= 1;
  if (existing.count <= 0) {
    existing.teardown();
    focusWatchersByStore.delete(store);
  }
}

// ---- 공용 액션과 훅 ---------------------------------------------------------

/** 첨부 내려받기를 시작한다(맥 앱은 `downloadsStore`, 브라우저는 세션 상태 스토어). */
export function startAttachmentDownload(
  workspaceId: string,
  channelId: string,
  attachment: DownloadableAttachment,
  store: DownloadsStore = downloads
): Promise<void> {
  if (IS_TAURI) {
    const latest = latestDownloadForAttachment(store.getItems(), workspaceId, channelId, attachment.id);
    if (latest !== null) {
      if (latest.phase === "receiving" || latest.phase === "saving") return Promise.resolve();
      if (latest.phase === "failed") {
        if (latest.failure !== null && !canRetry(latest.failure)) return Promise.resolve();
        return store.retry(latest.id);
      }
      if (latest.phase === "done" && latest.present === false) {
        return store.redownload(latest.id);
      }
    }
    return store.start({ workspaceId, channelId, attachment });
  }
  return startBrowserDownload(workspaceId, channelId, attachment);
}

export interface AttachmentDownloadController {
  status: AttachmentDownloadStatus;
  start: () => Promise<void>;
  retry: () => Promise<void>;
  open: () => Promise<RowActionResult>;
  reveal: () => Promise<RowActionResult>;
}

/**
 * 첨부 한 건의 내려받기 상태와 행동.
 * `FileCard`, `ImageTile`, `ImageLightbox`, `AttachmentDownloadButton`이 모두 이 훅을 써서
 * 같은 첨부는 어느 표면에서 시작해도 똑같은 진행 · 완료 · 실패 상태를 본다.
 */
export function useAttachmentDownload(
  workspaceId: string,
  channelId: string,
  attachment: DownloadableAttachment | null
): AttachmentDownloadController {
  const store = useContext(DownloadsStoreContext);
  const desktop = IS_TAURI;
  const attachmentId = attachment?.id ?? "";
  const active = attachment !== null;
  const key = active ? attachmentKey(workspaceId, channelId, attachmentId) : "";

  const subscribeDesktop = useCallback(
    (listener: () => void) => (desktop && active ? store.subscribe(listener) : NOOP_UNSUB),
    [store, desktop, active]
  );
  const getDesktopSnapshot = useCallback(
    () => (desktop && active ? store.getItems() : EMPTY_LIST),
    [store, desktop, active]
  );
  const desktopItems = useSyncExternalStore(subscribeDesktop, getDesktopSnapshot, getDesktopSnapshot);

  const subscribeBrowser = useCallback(
    (listener: () => void) => (!desktop && active ? subscribeBrowserDownloads(listener) : NOOP_UNSUB),
    [desktop, active]
  );
  const getBrowserSnapshot = useCallback(
    () => (!desktop && active ? getBrowserDownloadStatus(key) : IDLE_ATTACHMENT_DOWNLOAD),
    [desktop, active, key]
  );
  const browserStatus = useSyncExternalStore(subscribeBrowser, getBrowserSnapshot, getBrowserSnapshot);

  const lastStatusRef = useRef<AttachmentDownloadStatus>(IDLE_ATTACHMENT_DOWNLOAD);
  const status = useMemo(() => {
    const computed = !active
      ? IDLE_ATTACHMENT_DOWNLOAD
      : desktop
        ? statusFromDownloadList(desktopItems, workspaceId, channelId, attachmentId)
        : browserStatus;
    if (statusEqual(lastStatusRef.current, computed)) return lastStatusRef.current;
    lastStatusRef.current = computed;
    return computed;
  }, [active, desktop, desktopItems, workspaceId, channelId, attachmentId, browserStatus]);

  // 맥 앱 재시작으로 복원된 완료 항목(`present === null`)은 셸에 한 번 물어 파일이 남아 있을 때만 완료로 올린다.
  const probeId =
    active && desktop ? needsPresenceProbe(desktopItems, workspaceId, channelId, attachmentId) : null;
  useEffect(() => {
    if (probeId !== null) probeRestoredOnce(store, probeId);
  }, [store, probeId]);

  // Finder에서 파일을 지우고 앱으로 돌아오거나, 초기 존재 확인이 일시 실패한 뒤 창으로 돌아온 경우를 감지한다.
  const watchFocus = active && desktop && (status.phase === "done" || probeId !== null);
  useEffect(() => {
    if (!watchFocus) return;
    return retainFocusPresenceCheck(store);
  }, [store, watchFocus]);

  const start = useCallback(() => {
    if (attachment === null) return Promise.resolve();
    return startAttachmentDownload(workspaceId, channelId, attachment, store);
  }, [workspaceId, channelId, attachment, store]);

  const retry = useCallback(() => {
    if (attachment === null) return Promise.resolve();
    if (status.phase === "failed" && !status.retryable) return Promise.resolve();
    return startAttachmentDownload(workspaceId, channelId, attachment, store);
  }, [workspaceId, channelId, attachment, store, status]);

  const open = useCallback(async (): Promise<RowActionResult> => {
    if (!IS_TAURI || status.phase !== "done" || status.downloadId === null) return "failed";
    return store.open(status.downloadId);
  }, [store, status]);

  const reveal = useCallback(async (): Promise<RowActionResult> => {
    if (!IS_TAURI || status.phase !== "done" || status.downloadId === null) return "failed";
    return store.reveal(status.downloadId);
  }, [store, status]);

  return { status, start, retry, open, reveal };
}

// ---- 화면 낭독 중복 억제 · 동일 문장 재발화 ---------------------------------

const recentAnnouncements = new Map<string, { kind: DownloadAnnouncementKind; ts: number }>();

function announcementKey(attachmentId: string): string {
  return `${getCurrentSlot()}|${attachmentId}`;
}

function recordAnnouncement(attachmentId: string, kind: DownloadAnnouncementKind): void {
  recentAnnouncements.set(announcementKey(attachmentId), { kind, ts: Date.now() });
}

function claimAnnouncement(attachmentId: string, kind: DownloadAnnouncementKind): boolean {
  const now = Date.now();
  for (const [k, entry] of recentAnnouncements) {
    if (now - entry.ts > ANNOUNCE_DEDUP_MS) recentAnnouncements.delete(k);
  }
  const dedupKey = announcementKey(attachmentId);
  const last = recentAnnouncements.get(dedupKey);
  // 같은 첨부의 같은 전이(타임라인+스레드 패널 동시 마운트)만 짧은 창 안에서 한 번으로 합친다.
  // 다른 전이(예: started → failed → started 재시도)는 아무리 빨라도 덮어쓰고 정상 낭독한다.
  if (last !== undefined && last.kind === kind && now - last.ts <= ANNOUNCE_DEDUP_MS) return false;
  recentAnnouncements.set(dedupKey, { kind, ts: now });
  return true;
}

/**
 * 맥 앱 상단 바의 `DownloadButton` 라이브 영역이 가려지지 않고 살아 있는가.
 * 살아 있으면 `DownloadButton`이 이미 완료·실패를 한 번 낭독하므로, 비모달 타임라인 카드가 같은 문장을 두 번 읽지 않는다.
 * 모달(`ImageLightbox`)이 열리면 Radix Dialog가 상단 바를 `aria-hidden="true"`로 가리므로 이 함수는 false가 되어 라이트박스가 읽는다.
 */
function hasActiveTitlebarAnnouncement(): boolean {
  if (!IS_TAURI || typeof document === "undefined") return false;
  const node = document.querySelector('[data-testid="download-announcement"]');
  if (node === null) return false;
  return node.closest('[aria-hidden="true"], [inert]') === null;
}

/**
 * 내려받기 상태가 바뀔 때 화면 낭독 문장을 **한 번**만 낸다.
 *   · 진행률 숫자 변화(`downloading` 유지)는 낭독하지 않는다.
 *   · 앱 재시작 복원(`idle → done`)이나 라이트박스에서 다른 장으로 넘긴 변화는 낭독하지 않는다.
 *   · `enabled`가 거짓이면(예: 라이트박스가 열려 뒤쪽 사진 타일은 가려짐) 중복 낭독을 막고 이전 문장을 비운다.
 *   · `announceFailed`가 거짓이면(예: 라이트박스의 `InlineBanner`가 이미 `role="alert"`를 가짐) 실패 중복을 막고 문장을 비운다.
 *   · 타임라인과 스레드 패널에 같은 첨부가 동시에 열려 있어도 같은 전이는 한 번만 낭독한다.
 */
export function useAttachmentDownloadAnnouncement({
  attachmentId,
  phase,
  label,
  formatMessage,
  enabled = true,
  announceFailed = true,
}: {
  attachmentId: string | null;
  phase: AttachmentDownloadPhase;
  label: string;
  formatMessage: LocaleService["formatMessage"];
  enabled?: boolean;
  announceFailed?: boolean;
}): { announcement: string; announce: (text: string) => void } {
  const [announcement, setAnnouncement] = useState("");
  const currentTextRef = useRef("");
  const replayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevRef = useRef<{ id: string | null; phase: AttachmentDownloadPhase }>({
    id: attachmentId,
    phase,
  });

  const commit = useCallback((text: string) => {
    if (replayTimerRef.current !== null) {
      clearTimeout(replayTimerRef.current);
      replayTimerRef.current = null;
    }
    if (text !== "" && text === currentTextRef.current) {
      currentTextRef.current = "";
      setAnnouncement("");
      replayTimerRef.current = setTimeout(() => {
        replayTimerRef.current = null;
        currentTextRef.current = text;
        setAnnouncement(text);
      }, 0);
      return;
    }
    currentTextRef.current = text;
    setAnnouncement(text);
  }, []);

  useEffect(
    () => () => {
      if (replayTimerRef.current !== null) clearTimeout(replayTimerRef.current);
    },
    []
  );

  useEffect(() => {
    const previous = prevRef.current;
    prevRef.current = { id: attachmentId, phase };
    if (!enabled || attachmentId === null) {
      if (currentTextRef.current !== "") commit("");
      return;
    }
    if (previous.id !== attachmentId) {
      if (currentTextRef.current !== "") commit("");
      return;
    }
    const kind = downloadAnnouncementKind(previous.phase, phase);
    if (kind === null) return;
    if (kind === "failed" && !announceFailed) {
      recordAnnouncement(attachmentId, kind);
      if (currentTextRef.current !== "") commit("");
      return;
    }
    if ((kind === "finished" || kind === "failed") && hasActiveTitlebarAnnouncement()) {
      recordAnnouncement(attachmentId, kind);
      return;
    }
    if (!claimAnnouncement(attachmentId, kind)) return;
    if (kind === "started") {
      commit(formatMessage("downloads.row.receiving", { title: label }));
      return;
    }
    if (kind === "finished") {
      commit(formatMessage("downloads.announcement.finished", { name: label }));
      return;
    }
    commit(formatMessage("downloads.announcement.failed", { name: label }));
  }, [attachmentId, phase, label, formatMessage, enabled, announceFailed, commit]);

  return { announcement, announce: commit };
}

/** 테스트 전용. 모듈 전역 브라우저 다운로드 상태와 낭독 중복 창을 비운다. */
export function resetBrowserDownloadsForTest(): void {
  slotBrowserStates.clear();
  inflightBrowser.clear();
  recentAnnouncements.clear();
  browserEraseGen.reset();
  notifyBrowserListeners();
}
