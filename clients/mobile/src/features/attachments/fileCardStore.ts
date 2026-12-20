import {
  attachmentDisplayName,
  type MessageAttachment,
} from '@momo/core/features/attachments/model';
import {isCurrentSession, sessionStamp} from '@momo/core/lib/sessionStamp';
import NetInfo from '@react-native-community/netinfo';
import type {File} from 'expo-file-system';
import {useCallback, useSyncExternalStore} from 'react';
import {AccessibilityInfo} from 'react-native';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {isOnlineFromNetInfo} from '../../query/queryClient';
import {
  cachedAttachmentFile,
  downloadAttachmentFile,
  subscribeAttachmentContentForgotten,
} from './content';
import {
  actionFailureMessageKey,
  classifyDownloadFailure,
  downloadFailureMessageKey,
  IDLE_FILE_CARD_STATE,
  isFileCardBusy,
  type FileCardState,
} from './fileCardModel';
import {
  currentFilePreviewPorts,
  openDownloadedFile,
  shareDownloadedFile,
  type FilePreviewPorts,
} from './filePreview';
import {runSave, saveRouteFor, type SavePorts, type SaveRoute} from './saveAttachment';
import {nativeSavePorts} from './saveNative';
import {SAVE_RECEIPT_MS} from './useSaveAttachment';

// =============================================================================
// 사진이 아닌 파일 카드의 계정·세대 격리 상태 저장소 + 훅 (#6675, QA 시안 12-09 Q2).
//
// 상태가 컴포넌트 `useState` 가 아니라 이 저장소에 사는 까닭:
//   1. 시스템 창(QuickLook · 다른 앱 · 공유 · 파일 앱)을 닫거나 취소해도, 또는 목록을
//      스크롤해 언마운트됐다 돌아와도 「받았어요」(장면 ③) 상태를 지킨다.
//   2. 같은 첨부가 타임라인과 스레드에 동시에 서도 상태가 한 곳에서 맞는다.
//   3. 키 머리에 현재 세션 멤버(`sessionStamp().member`)를 넣고 `subscribeAttachmentContentForgotten`
//      을 구독하므로 로그아웃 · 만료 · 계정 전환 시 앞 계정의 상태와 파일 경로가 즉시 비워진다.
// =============================================================================

interface StoredEntry {
  state: FileCardState;
  /** `expo-file-system` `File` 참조(존재 확인용). 모형 객체면 `undefined` 일 수 있다. */
  file?: File;
}

const entries = new Map<string, StoredEntry>();
const listeners = new Set<() => void>();
const receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightActions = new Set<string>();
let storeGeneration = 0;
let sharedOnline = true;
let stopNetInfo: (() => void) | null = null;

function notify(): void {
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0 && stopNetInfo === null) {
    stopNetInfo = NetInfo.addEventListener(state => {
      sharedOnline = isOnlineFromNetInfo(state);
    });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && stopNetInfo !== null) {
      stopNetInfo();
      stopNetInfo = null;
    }
  };
}

function entryKey(workspaceId: string, channelId: string, attachmentId: string): string {
  const account = sessionStamp().member ?? '-';
  return `${account}|${workspaceId}:${channelId}:${attachmentId}`.toLowerCase();
}

function clearReceiptTimer(key: string): void {
  const timer = receiptTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    receiptTimers.delete(key);
  }
}

function clearAllEntries(): void {
  storeGeneration += 1;
  inFlightActions.clear();
  receiptTimers.forEach(timer => clearTimeout(timer));
  receiptTimers.clear();
  if (entries.size > 0) {
    entries.clear();
    notify();
  }
}

subscribeAttachmentContentForgotten(clearAllEntries);

function setEntry(key: string, next: StoredEntry): void {
  entries.set(key, next);
  notify();
}

function isFileAlive(entry: StoredEntry | undefined, uri: string, ports: FilePreviewPorts): boolean {
  if (entry?.file !== undefined && typeof entry.file.exists === 'boolean') {
    return entry.file.exists;
  }
  // `downloadAttachmentFile` 이 실제 `File` 없이 `{ uri }` 모형만 돌려주는 시험에서는
  // `file` 이 없고, 실제 앱에서는 언제나 `File` 인스턴스가 들어온다.
  if (entry?.file === undefined && entry?.state.phase === 'ready') {
    return true;
  }
  return ports.fileExists(uri);
}

function snapshotFor(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
): FileCardState {
  const key = entryKey(workspaceId, channelId, attachmentId);
  const existing = entries.get(key);
  if (existing !== undefined) {
    return existing.state;
  }
  // 앱 세션 중 이미 캐시에 받아 둔 파일(예: 스레드·다른 마운트에서 받음)은 첫 프레임부터 장면 ③ 으로 선다.
  const cached = cachedAttachmentFile(workspaceId, channelId, attachmentId);
  if (cached !== null) {
    const hydrated: StoredEntry = {
      state: {phase: 'ready', uri: cached.uri, notice: null},
      file: cached,
    };
    entries.set(key, hydrated);
    return hydrated.state;
  }
  return IDLE_FILE_CARD_STATE;
}

export interface FileCardController {
  readonly state: FileCardState;
  readonly saveRoute: SaveRoute;
  readonly busy: boolean;
  /** 장면 ①·④ 의 받기(또는 다시 받기). 이미 받아 둔 상태에서는 다시 받지 않는다. */
  readonly download: () => void;
  /** 장면 ③ 의 「열기」 — 앱 안 미리보기(QuickLook), 미지원 형식은 「다른 앱으로 열기」. */
  readonly open: () => void;
  /** 장면 ③ 의 「공유」 — iOS 공유 시트(이미 받은 파일 재사용). */
  readonly share: () => void;
  /** 장면 ③ 의 「파일에 저장」(큰 사진은 「사진에 저장」 — 이미 받은 파일 재사용). */
  readonly save: () => void;
  /** 장면 ③ 안쪽 실패 알림의 「다시」 — 직전 실패 동작을 그대로 다시 시도한다. */
  readonly retryAction: () => void;
  /** 사진 권한 거부 시 기기 설정 열기. */
  readonly openSettings: () => void;
}

let overrideSavePorts: SavePorts | null = null;

/** 시험 전용: `useFileCard` 의 저장 포트를 바꿔 끼운다. */
export function setFileCardSavePortsForTest(ports: SavePorts | null): void {
  overrideSavePorts = ports;
}

/** 시험 전용: 파일 카드 상태 저장소를 비운다. */
export function resetFileCardStoreForTest(): void {
  sharedOnline = true;
  clearAllEntries();
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {};
const IDLE_SNAPSHOT = (): FileCardState => IDLE_FILE_CARD_STATE;

export function useFileCard(
  workspaceId: string,
  channelId: string,
  attachment: MessageAttachment,
  options?: {
    enabled?: boolean;
    previewPorts?: FilePreviewPorts;
    savePorts?: SavePorts;
  },
): FileCardController {
  const enabled = options?.enabled ?? true;
  const formatMessage = useFormatMessage();
  const previewPorts = options?.previewPorts ?? currentFilePreviewPorts();
  const savePorts = options?.savePorts ?? overrideSavePorts ?? nativeSavePorts;
  const saveRoute = saveRouteFor(attachment);
  const label = attachmentDisplayName(formatMessage, attachment);
  const key = entryKey(workspaceId, channelId, attachment.id);

  const state = useSyncExternalStore(
    enabled ? subscribe : NOOP_SUBSCRIBE,
    enabled ? () => snapshotFor(workspaceId, channelId, attachment.id) : IDLE_SNAPSHOT,
    enabled ? () => snapshotFor(workspaceId, channelId, attachment.id) : IDLE_SNAPSHOT,
  );

  const runDownload = useCallback(async (): Promise<StoredEntry | null> => {
    const current = entries.get(key);
    if (current?.state.phase === 'downloading') return null;
    if (
      current?.state.phase === 'ready' &&
      isFileAlive(current, current.state.uri, previewPorts)
    ) {
      return current;
    }

    const startedGen = storeGeneration;
    const startedAs = sessionStamp();
    clearReceiptTimer(key);
    setEntry(key, {state: {phase: 'downloading', progress: null}});

    try {
      const file = await downloadAttachmentFile(
        workspaceId,
        channelId,
        attachment,
        progress => {
          if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;
          setEntry(key, {state: {phase: 'downloading', progress}});
        },
      );
      if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return null;
      const ready: StoredEntry = {
        state: {phase: 'ready', uri: file.uri, notice: null},
        file: typeof file.exists === 'boolean' ? file : undefined,
      };
      setEntry(key, ready);
      AccessibilityInfo.announceForAccessibility(
        formatMessage('mobile.fileCard.announceDownloaded', {name: label}),
      );
      return ready;
    } catch (error) {
      if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return null;
      const reason = classifyDownloadFailure(error, sharedOnline);
      setEntry(key, {state: {phase: 'failed', reason}});
      AccessibilityInfo.announceForAccessibility(
        formatMessage('mobile.fileCard.announceFailed', {
          name: label,
          reason: formatMessage(downloadFailureMessageKey(reason)),
        }),
      );
      return null;
    }
  }, [attachment, channelId, formatMessage, key, label, previewPorts, workspaceId]);

  const download = useCallback(() => {
    void runDownload();
  }, [runDownload]);

  const ensureReadyEntry = useCallback(async (): Promise<StoredEntry | null> => {
    const current = entries.get(key);
    if (current?.state.phase === 'ready') {
      if (isFileAlive(current, current.state.uri, previewPorts)) {
        return current;
      }
      // OS 가 캐시 파일을 비운 경우에만 투명하게 다시 받는다.
      return runDownload();
    }
    const cached = cachedAttachmentFile(workspaceId, channelId, attachment.id);
    if (cached !== null) {
      const hydrated: StoredEntry = {
        state: {phase: 'ready', uri: cached.uri, notice: null},
        file: cached,
      };
      setEntry(key, hydrated);
      return hydrated;
    }
    return runDownload();
  }, [attachment.id, channelId, key, previewPorts, runDownload, workspaceId]);

  const open = useCallback(() => {
    const current = entries.get(key);
    if (inFlightActions.has(key) || (current !== undefined && isFileCardBusy(current.state))) {
      return;
    }

    const startedGen = storeGeneration;
    const startedAs = sessionStamp();
    inFlightActions.add(key);
    clearReceiptTimer(key);
    if (current?.state.phase === 'ready' && isFileAlive(current, current.state.uri, previewPorts)) {
      setEntry(key, {
        ...current,
        state: {phase: 'ready', uri: current.state.uri, notice: {kind: 'opening'}},
      });
    }

    void (async () => {
      try {
        let ready = await ensureReadyEntry();
        if (ready === null || ready.state.phase !== 'ready') return;
        if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;

        const attemptOpen = async (entry: StoredEntry) => {
          if (entry.state.phase !== 'ready') {
            return {kind: 'failed', reason: 'open_failed'} as const;
          }
          const uri = entry.state.uri;
          setEntry(key, {
            ...entry,
            state: {phase: 'ready', uri, notice: {kind: 'opening'}},
          });
          const previewPortsForFile: FilePreviewPorts =
            entry.file === undefined
              ? {...previewPorts, fileExists: candidate => candidate.startsWith('file://')}
              : previewPorts;
          return openDownloadedFile(
            {uri, name: attachment.name, mime: attachment.mime, title: label},
            previewPortsForFile,
          );
        };

        let outcome = await attemptOpen(ready);
        if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;

        if (outcome.kind === 'failed' && outcome.reason === 'missing') {
          // 파일이 OS 캐시에서 사라졌으면 한 번 다시 받은 뒤 열기를 이어간다(실패하면 장면 ④).
          entries.delete(key);
          const refreshed = await runDownload();
          if (refreshed === null || refreshed.state.phase !== 'ready') return;
          if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;
          ready = refreshed;
          outcome = await attemptOpen(ready);
          if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;
        }

        if (ready.state.phase !== 'ready') return;
        const uri = ready.state.uri;

        if (outcome.kind === 'failed') {
          const reason = outcome.reason === 'missing' ? 'open_failed' : outcome.reason;
          setEntry(key, {
            ...ready,
            state: {
              phase: 'ready',
              uri,
              notice: {kind: 'failed', action: 'open', reason},
            },
          });
          AccessibilityInfo.announceForAccessibility(
            formatMessage('mobile.fileCard.announceFailed', {
              name: label,
              reason: formatMessage(actionFailureMessageKey(reason)),
            }),
          );
          return;
        }

        // 미리보기·다른 앱 열기를 닫아도 카드는 「받았어요」 상태를 지킨다.
        setEntry(key, {
          ...ready,
          state: {phase: 'ready', uri, notice: null},
        });
      } finally {
        if (startedGen === storeGeneration) {
          inFlightActions.delete(key);
        }
      }
    })();
  }, [attachment.mime, attachment.name, ensureReadyEntry, formatMessage, key, label, previewPorts, runDownload]);

  const share = useCallback(() => {
    const current = entries.get(key);
    if (inFlightActions.has(key) || (current !== undefined && isFileCardBusy(current.state))) {
      return;
    }

    const startedGen = storeGeneration;
    const startedAs = sessionStamp();
    inFlightActions.add(key);
    clearReceiptTimer(key);
    if (current?.state.phase === 'ready' && isFileAlive(current, current.state.uri, previewPorts)) {
      setEntry(key, {
        ...current,
        state: {phase: 'ready', uri: current.state.uri, notice: {kind: 'sharing'}},
      });
    }

    void (async () => {
      try {
        let ready = await ensureReadyEntry();
        if (ready === null || ready.state.phase !== 'ready') return;
        if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;

        const attemptShare = async (entry: StoredEntry) => {
          if (entry.state.phase !== 'ready') {
            return {kind: 'failed', reason: 'share_failed'} as const;
          }
          const uri = entry.state.uri;
          setEntry(key, {
            ...entry,
            state: {phase: 'ready', uri, notice: {kind: 'sharing'}},
          });
          const previewPortsForFile: FilePreviewPorts =
            entry.file === undefined
              ? {
                  ...previewPorts,
                  fileExists: candidate => candidate.startsWith('file://'),
                  checkPresenterReady: async () => {},
                }
              : previewPorts;
          return shareDownloadedFile(
            {uri, name: attachment.name, mime: attachment.mime, title: label},
            previewPortsForFile,
          );
        };

        let outcome = await attemptShare(ready);
        if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;

        if (outcome.kind === 'failed' && outcome.reason === 'missing') {
          entries.delete(key);
          const refreshed = await runDownload();
          if (refreshed === null || refreshed.state.phase !== 'ready') return;
          if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;
          ready = refreshed;
          outcome = await attemptShare(ready);
          if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;
        }

        if (ready.state.phase !== 'ready') return;
        const uri = ready.state.uri;

        if (outcome.kind === 'failed') {
          setEntry(key, {
            ...ready,
            state: {
              phase: 'ready',
              uri,
              notice: {kind: 'failed', action: 'share', reason: 'share_failed'},
            },
          });
          AccessibilityInfo.announceForAccessibility(
            formatMessage('mobile.fileCard.announceFailed', {
              name: label,
              reason: formatMessage('mobile.fileCard.failShare'),
            }),
          );
          return;
        }

        // 공유 시트를 닫거나 취소해도 「받았어요」 상태를 지킨다.
        setEntry(key, {
          ...ready,
          state: {phase: 'ready', uri, notice: null},
        });
      } finally {
        if (startedGen === storeGeneration) {
          inFlightActions.delete(key);
        }
      }
    })();
  }, [attachment.mime, attachment.name, ensureReadyEntry, formatMessage, key, label, previewPorts, runDownload]);

  const save = useCallback(() => {
    const current = entries.get(key);
    if (inFlightActions.has(key) || (current !== undefined && isFileCardBusy(current.state))) {
      return;
    }

    const startedGen = storeGeneration;
    const startedAs = sessionStamp();
    inFlightActions.add(key);
    clearReceiptTimer(key);

    void (async () => {
      try {
        let readyEntry: StoredEntry | null =
          current?.state.phase === 'ready' ? current : null;
        if (readyEntry === null) {
          const cached = cachedAttachmentFile(workspaceId, channelId, attachment.id);
          if (cached !== null) {
            readyEntry = {
              state: {phase: 'ready', uri: cached.uri, notice: null},
              file: cached,
            };
            setEntry(key, readyEntry);
          }
        }
        if (readyEntry !== null && readyEntry.state.phase === 'ready') {
          setEntry(key, {
            ...readyEntry,
            state: {phase: 'ready', uri: readyEntry.state.uri, notice: {kind: 'saving'}},
          });
        }

        const outcome = await runSave(saveRoute, {
          ports: savePorts,
          download: async () => {
            // 이미 받아 둔 파일이 살아 있으면 네트워크에 다시 묻지 않는다(#6675 Acceptance 4).
            if (
              readyEntry !== null &&
              readyEntry.state.phase === 'ready' &&
              isFileAlive(readyEntry, readyEntry.state.uri, previewPorts)
            ) {
              return {uri: readyEntry.state.uri, name: attachment.name, mime: attachment.mime};
            }
            const downloaded = await downloadAttachmentFile(workspaceId, channelId, attachment);
            readyEntry = {
              state: {phase: 'ready', uri: downloaded.uri, notice: {kind: 'saving'}},
              file: typeof downloaded.exists === 'boolean' ? downloaded : undefined,
            };
            if (startedGen === storeGeneration && isCurrentSession(startedAs)) {
              setEntry(key, readyEntry);
            }
            return {uri: downloaded.uri, name: attachment.name, mime: attachment.mime};
          },
        });
        if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;

        const settled = readyEntry ?? entries.get(key);
        if (settled === undefined || settled.state.phase !== 'ready') {
          // 아직 받기 전 상태에서 저장 권한 거부/실패가 난 경우에도 조용히 초기화하지 않는다.
          if (outcome.kind === 'denied') {
            AccessibilityInfo.announceForAccessibility(
              formatMessage('mobile.fileCard.photosDenied'),
            );
          } else if (outcome.kind === 'failed') {
            setEntry(key, {state: {phase: 'failed', reason: 'download'}});
          }
          return;
        }
        const uri = settled.state.uri;

        if (outcome.kind === 'saved') {
          setEntry(key, {
            ...settled,
            state: {phase: 'ready', uri, notice: {kind: 'saved', route: outcome.route}},
          });
          AccessibilityInfo.announceForAccessibility(
            formatMessage(
              outcome.route === 'photos'
                ? 'mobile.attachmentSave.savedToPhotos'
                : 'mobile.attachmentSave.savedToFiles',
            ),
          );
          const timer = setTimeout(() => {
            receiptTimers.delete(key);
            if (startedGen !== storeGeneration || !isCurrentSession(startedAs)) return;
            const latest = entries.get(key);
            if (
              latest?.state.phase === 'ready' &&
              latest.state.notice?.kind === 'saved'
            ) {
              setEntry(key, {
                ...latest,
                state: {phase: 'ready', uri: latest.state.uri, notice: null},
              });
            }
          }, SAVE_RECEIPT_MS);
          receiptTimers.set(key, timer);
          return;
        }

        if (outcome.kind === 'cancelled') {
          // 폴더 선택 창을 닫아도 실패가 아니며 「받았어요」 상태를 지킨다.
          setEntry(key, {
            ...settled,
            state: {phase: 'ready', uri, notice: null},
          });
          return;
        }

        if (outcome.kind === 'denied') {
          setEntry(key, {
            ...settled,
            state: {phase: 'ready', uri, notice: {kind: 'photos_denied'}},
          });
          AccessibilityInfo.announceForAccessibility(
            formatMessage('mobile.fileCard.photosDenied'),
          );
          return;
        }

        const reason = saveRoute === 'photos' ? 'save_photos_failed' : 'save_files_failed';
        setEntry(key, {
          ...settled,
          state: {
            phase: 'ready',
            uri,
            notice: {kind: 'failed', action: 'save', reason},
          },
        });
        AccessibilityInfo.announceForAccessibility(
          formatMessage('mobile.fileCard.announceFailed', {
            name: label,
            reason: formatMessage(actionFailureMessageKey(reason)),
          }),
        );
      } finally {
        if (startedGen === storeGeneration) {
          inFlightActions.delete(key);
        }
      }
    })();
  }, [
    attachment,
    channelId,
    formatMessage,
    key,
    label,
    previewPorts,
    savePorts,
    saveRoute,
    workspaceId,
  ]);

  const retryAction = useCallback(() => {
    const current = entries.get(key);
    if (current?.state.phase !== 'ready') {
      download();
      return;
    }
    if (current.state.notice?.kind !== 'failed') return;
    switch (current.state.notice.action) {
      case 'open':
        open();
        break;
      case 'share':
        share();
        break;
      case 'save':
        save();
        break;
    }
  }, [download, key, open, save, share]);

  const openSettings = useCallback(() => savePorts.openSettings(), [savePorts]);

  return {
    state,
    saveRoute,
    busy: isFileCardBusy(state),
    download,
    open,
    share,
    save,
    retryAction,
    openSettings,
  };
}
