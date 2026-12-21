import {
  listChannelMedia,
  mergeChannelMediaPages,
  type ChannelMediaItem,
  type ChannelMediaPage,
} from '@momo/core/features/attachments/channelMedia';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  CHANNEL_MEDIA_PREVIEW_LIMIT,
  reorderChannelMediaItems,
} from './channelMediaModel';
import {reportChannelMediaError} from './channelMediaSurface';
import {isAccessRevokedError} from './saveAttachment';

// =============================================================================
// 대화 「사진 · 동영상」 목록 읽기 훅 (#7678, ADR-0151 증보 11).
//
//   - `useChannelMediaPreview`: 대화 정보 줄 전용. 목록 요청 **1번**(`limit: 6`)으로 최근 6장과
//     개수(`total` · `totalCapped`)를 함께 얻는다.
//   - `useChannelMediaFeed`: 「사진 · 동영상」 페이지 전용. 열릴 때 첫 쪽을 받고, 끝에 닿으면
//     같은 커서로 두 번 요청하지 않으며(`requestedCursorsRef`), 오프라인이 되어도 이미 받은 칸은
//     그대로 남긴다.
// =============================================================================

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export interface ChannelMediaPreviewState {
  items: ChannelMediaItem[];
  total: number | null;
  totalCapped: boolean;
  status: 'idle' | 'loading' | 'ready' | 'error';
}

/**
 * 대화 정보의 「사진 · 동영상」 줄이 쓰는 1회성 미리보기 읽기.
 * `limit: 6` 한 번의 요청으로 최근 6장과 첫 쪽 개수(`total` · `totalCapped`)를 함께 얻는다.
 */
export function useChannelMediaPreview({
  workspaceId,
  channelId,
  enabled,
}: {
  workspaceId: string;
  channelId: string;
  enabled: boolean;
}): ChannelMediaPreviewState {
  const [state, setState] = useState<ChannelMediaPreviewState>({
    items: [],
    total: null,
    totalCapped: false,
    status: enabled ? 'loading' : 'idle',
  });

  useEffect(() => {
    if (!enabled) {
      setState({items: [], total: null, totalCapped: false, status: 'idle'});
      return;
    }
    const controller = new AbortController();
    let live = true;
    setState({items: [], total: null, totalCapped: false, status: 'loading'});
    void listChannelMedia(workspaceId, channelId, {
      limit: CHANNEL_MEDIA_PREVIEW_LIMIT,
      signal: controller.signal,
    })
      .then(page => {
        if (!live) return;
        setState({
          items: reorderChannelMediaItems(page.items).slice(
            0,
            CHANNEL_MEDIA_PREVIEW_LIMIT,
          ),
          total: page.total ?? null,
          totalCapped: page.totalCapped === true,
          status: 'ready',
        });
      })
      .catch(error => {
        if (!live || isAbortError(error)) return;
        reportChannelMediaError(workspaceId, error);
        setState(prev => ({...prev, status: 'error'}));
      });
    return () => {
      live = false;
      controller.abort();
    };
  }, [workspaceId, channelId, enabled]);

  return state;
}

export interface ChannelMediaFeedState {
  /** 글 안의 차례(1 · 2 · 3)로 맞춘 전체 불러온 항목. */
  items: ChannelMediaItem[];
  total: number | null;
  totalCapped: boolean;
  nextCursor: string | null;
  /** 첫 쪽 읽기 상태. 이미 받은 항목이 있으면 오프라인 · 추가 실패에도 `ready`를 지킨다. */
  status: 'loading' | 'ready' | 'error';
  loadingMore: boolean;
  loadMoreError: boolean;
  /** 401 · 403으로 이 대화의 열람 권한이 회수됐는가. */
  accessRevoked: boolean;
  /** 404 · 405 · 501로 표면 열쇠가 꺼졌는가. */
  surfaceDisabled: boolean;
  retry: () => void;
  loadMore: () => void;
  retryLoadMore: () => void;
  /** 저장 중 401 · 403 등으로 열람 회수가 확인됐을 때 목록·진행 중 요청을 즉시 닫는다. */
  revoke: () => void;
}

/**
 * 「사진 · 동영상」 페이지의 쪽 이어 받기 훅.
 */
export function useChannelMediaFeed({
  workspaceId,
  channelId,
  online,
}: {
  workspaceId: string;
  channelId: string;
  online: boolean;
}): ChannelMediaFeedState {
  const [pages, setPages] = useState<ChannelMediaPage[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [accessRevoked, setAccessRevoked] = useState(false);
  const [surfaceDisabled, setSurfaceDisabled] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // 같은 커서로 두 번 요청 0건을 보장하는 참조.
  const inFlightCursorRef = useRef<string | null>(null);
  const requestedCursorsRef = useRef<Set<string>>(new Set());
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const accessRevokedRef = useRef(false);

  const feed = useMemo(() => mergeChannelMediaPages(pages), [pages]);
  const items = useMemo(() => reorderChannelMediaItems(feed.items), [feed.items]);
  const nextCursor = feed.nextCursor;
  const onlineRef = useRef(online);
  onlineRef.current = online;

  // 채널 · 워크스페이스 바뀜 또는 명시 재시도(`attempt`) 시 첫 쪽을 받는다.
  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    inFlightCursorRef.current = null;
    requestedCursorsRef.current.clear();
    hasLoadedRef.current = false;
    accessRevokedRef.current = false;
    setPages([]);
    setLoadingMore(false);
    setLoadMoreError(false);
    setAccessRevoked(false);
    setSurfaceDisabled(false);

    if (!onlineRef.current) {
      setStatus('ready');
      return;
    }

    const controller = new AbortController();
    setStatus('loading');

    void listChannelMedia(workspaceId, channelId, {signal: controller.signal})
      .then(page => {
        if (generationRef.current !== generation) return;
        hasLoadedRef.current = true;
        setPages([page]);
        setStatus('ready');
      })
      .catch(error => {
        if (generationRef.current !== generation || isAbortError(error)) return;
        const stillEnabled = reportChannelMediaError(workspaceId, error);
        if (!stillEnabled) {
          setSurfaceDisabled(true);
        }
        if (isAccessRevokedError(error)) {
          accessRevokedRef.current = true;
          setAccessRevoked(true);
        }
        setStatus('error');
      });

    return () => {
      controller.abort();
    };
  }, [workspaceId, channelId, attempt]);

  // 오프라인 상태로 열려 아직 첫 쪽을 못 받은 상태에서 다시 연결되면 첫 쪽을 자동으로 받는다.
  useEffect(() => {
    if (online && !hasLoadedRef.current && !accessRevoked && status === 'ready' && pages.length === 0) {
      setAttempt(n => n + 1);
    }
  }, [online, accessRevoked, status, pages.length]);

  useEffect(() => {
    return () => {
      loadMoreAbortRef.current?.abort();
    };
  }, []);

  const revoke = useCallback(() => {
    if (accessRevokedRef.current) return;
    accessRevokedRef.current = true;
    generationRef.current += 1;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    inFlightCursorRef.current = null;
    setPages([]);
    setLoadingMore(false);
    setLoadMoreError(false);
    setAccessRevoked(true);
  }, []);

  const retry = useCallback(() => {
    if (accessRevokedRef.current) return;
    setAttempt(n => n + 1);
  }, []);

  const fetchNextCursor = useCallback(
    (cursor: string | null) => {
      if (accessRevokedRef.current) return;
      if (cursor === null || cursor === '') return;
      if (!onlineRef.current) return;
      if (inFlightCursorRef.current === cursor) return;
      if (requestedCursorsRef.current.has(cursor)) return;

      const generation = generationRef.current;
      inFlightCursorRef.current = cursor;
      requestedCursorsRef.current.add(cursor);
      setLoadingMore(true);
      setLoadMoreError(false);

      const controller = new AbortController();
      loadMoreAbortRef.current = controller;

      void listChannelMedia(workspaceId, channelId, {
        cursor,
        signal: controller.signal,
      })
        .then(page => {
          if (generationRef.current !== generation) return;
          inFlightCursorRef.current = null;
          setPages(prev => [...prev, page]);
          setLoadingMore(false);
        })
        .catch(error => {
          if (generationRef.current !== generation || isAbortError(error)) return;
          inFlightCursorRef.current = null;
          const stillEnabled = reportChannelMediaError(workspaceId, error);
          if (!stillEnabled) {
            setSurfaceDisabled(true);
          }
          if (isAccessRevokedError(error)) {
            revoke();
            return;
          }
          // 실패한 커서는 명시적 「다시 시도」로 다시 받을 수 있게 집합에서 뺀다.
          requestedCursorsRef.current.delete(cursor);
          setLoadingMore(false);
          setLoadMoreError(true);
        });
    },
    [workspaceId, channelId, revoke],
  );

  const loadMore = useCallback(() => {
    if (loadMoreError || accessRevokedRef.current) return;
    fetchNextCursor(nextCursor);
  }, [fetchNextCursor, nextCursor, loadMoreError]);

  const retryLoadMore = useCallback(() => {
    if (accessRevokedRef.current) return;
    fetchNextCursor(nextCursor);
  }, [fetchNextCursor, nextCursor]);

  return {
    items,
    total: feed.total,
    totalCapped: feed.totalCapped,
    nextCursor,
    status,
    loadingMore,
    loadMoreError,
    accessRevoked,
    surfaceDisabled,
    retry,
    loadMore,
    retryLoadMore,
    revoke,
  };
}
