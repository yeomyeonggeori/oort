import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink, FolderSearch, Minus, Plus, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { cn } from "@/design/lib/cn";
import { applyKeyboardModality } from "@/design/focusModality";
import {useStageHero, type StageSource} from "./useStageHero";
import { Button } from "@/design/ui/button";
import { useInlineConfirm } from "@/design/ui/inlineConfirm";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { AttachmentDownloadButton } from "@/features/attachments/AttachmentDownloadButton";
import {
  useAttachmentDownload,
  useAttachmentDownloadAnnouncement,
} from "@/features/attachments/attachmentDownloadStore";
import { useAttachmentPreview } from "@/features/attachments/content";
import { canCopyImage, copyImageToClipboard } from "@/features/attachments/copyImage";
import {
  cardActionNoticeText,
  cardDownloadProgressText,
  cardSavedLocationText,
  DOWNLOAD_COPY,
  downloadFailureCopy,
} from "@/features/downloads/downloadsCopy";
import {
  imageLightboxViewState,
  lightboxInfoLines,
  lightboxPositionLabel,
  nextImageLightboxIndex,
  updateAttachmentIdSet,
} from "@/features/attachments/imageLightboxModel";
import {
  useImageLightboxZoom,
  type LightboxPhotoBindings,
} from "@/features/attachments/useImageLightboxZoom";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { IS_TAURI } from "@/lib/env";
import {
  attachmentDisplayName,
  type MessageAttachment,
} from "@momo/core/features/attachments/model";
import { Tooltip } from "@/design/ui/tooltip";

// =============================================================================
// 이미지 미리보기 (#1686 · #3820 · #4751 · #4770 · #5190).
//
// 화면 전체가 뷰어이고, 무대는 블러된 앱 위의 어두운 한 겹이다(흰 머리 띠 없음). 사진은 남는 영역에 `object-contain`으로 가장 크게,
// 가운데에 선다. 폰 뷰어(`clients/mobile/.../AttachmentViewer.tsx`)를 본으로 삼아 **칩이 아니라 글자가 사진 둘레에 떠 있다**:
//
//   위 (40px 한 줄)  왼쪽 보낸 사람(굵게) · 그 아래 날짜·시각, 칩 없이 글자만. 오른쪽 받기 · 복사 · 닫기(X).
//                   세로 가운데가 신호등 원 중심(y 20)이다. 데스크탑 셸에서는 왼쪽 신호등 자리(`--titlebar-inset`)를 비운다.
//   양옆 가운데      이전 · 다음 (두 장 이상일 때만)
//   아래 가운데      썸네일 줄(두 장 이상, 맨몸) 아래에 한 캡슐 `[−] 맞춤 [+] │ 3장 중 2번`
//
// 줄·양옆·아래는 스킴과 무관하게 어둡다(`color-scheme: dark`, 폰 뷰어의 검은 무대와 같은 이유): 유리와 글자 토큰이 다크 값으로 읽혀
// 라이트 앱 위에서도 흰 알약이 뜨지 않는다. 글자 뒤에는 `--lightbox-scrim` 판이 깔려 확대한 밝은 사진 위에서도 읽힌다. 유리를
// 끄면(투명도 줄이기·고대비) 같은 `glass` 유틸이 불투명 면으로 돌아가고, 무대도 불투명한 어두운 면이 된다(`--lightbox-stage-solid`).
//
// 확대 (#4770 · #5190): 맞춤~4배. 트랙패드 오므리기·벌리기와 ⌘+스크롤은 커서가 중심이고, 두 번 클릭은 맞춤 ↔ 실제 크기다. 키는 + − 0
// (⌘ 조합도)이고, 캡슐의 − + 가 같은 길이다. 확대 중에는 끌어서 움직이고 화살표 키도 사진을 옮기며(넘기기는 꺼진다), 빈 무대 클릭
// 닫기도 꺼진다. Esc·닫기는 확대 중이면 맞춤을 마친 뒤 hero로 닫는다. 다른 장으로 넘기면 맞춤으로 돌아온다. 입력·계산은
// `useImageLightboxZoom.ts`와 `imageLightboxModel.ts`가 한다.
//
// 데스크탑은 포인터·키보드라 폰과 다르게 가는 곳이 있다(인계 파일의 대응표): 조작 숨김(탭)이 없고, 아래로 쓸어 닫기 대신 Esc·X·빈 무대
// 클릭이며, 저장·공유 대신 받기·복사다.
// =============================================================================

/**
 * 둥근 유리 아이콘 버튼의 한 벌. `Button`(ghost, icon: 34px 원)에 `glass`(블러 + 가는 테두리)를 얹는다. 위 줄과 양옆 칸은
 * 포인터를 받지 않으므로(빈 곳을 누르면 무대가 닫는다) 버튼이 `pointer-events-auto`로 자기 자리를 되찾는다.
 */
const GLASS_ROUND_BUTTON = "glass pointer-events-auto tap-target";

function LightboxImage({
  workspaceId,
  channelId,
  attachment,
  offline,
  photo,
  onStageClick,
  onReady,
  onUnavailable,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  offline: boolean;
  /** 사진에 펼치는 확대 묶음(끌기·두 번 클릭·변환 변수). */
  photo: LightboxPhotoBindings;
  onReady: () => void;
  onUnavailable: () => void;
  /** 사진 둘레의 빈 무대를 눌렀을 때(바깥 클릭: 닫기). */
  onStageClick: (event: MouseEvent<HTMLElement>) => void;
}) {
  const formatMessage = useFormatMessage();
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    attachment.id,
    true
  );
  const state = imageLightboxViewState({
    hasImage: true,
    previewStatus: preview.status,
    offline,
  });

  useEffect(() => {
    if (state !== 'ready') onUnavailable();
  }, [state, onUnavailable]);

  if (state === "loading") {
    return (
      <div
        role="status"
        data-testid="image-lightbox-loading"
        className="flex h-preview-frame w-pane max-w-full items-center justify-center rounded-md bg-surface-hover"
      >
        <span className="text-body text-ink-muted">
          {formatMessage("attachments.lightbox.loading")}
        </span>
      </div>
    );
  }

  if (state === "offline") {
    return (
      <div
        data-testid="image-lightbox-offline"
        className="w-pane max-w-full overflow-hidden rounded-md border border-line bg-surface-raised"
      >
        <InlineBanner
          tone="neutral"
          separator={false}
          message={formatMessage("attachments.lightbox.offlineLoad")}
        />
      </div>
    );
  }

  if (state === "error" || preview.status === "failed") {
    return (
      <div
        data-testid="image-lightbox-error"
        className="w-pane max-w-full overflow-hidden rounded-md border border-line bg-surface-raised"
      >
        <InlineBanner
          separator={false}
          message={formatMessage("attachments.lightbox.previewFailed")}
          actionLabel={formatMessage("common.action.retry")}
          onAction={preview.retry}
        />
      </div>
    );
  }

  // 위 상태 함수와 PreviewState의 두 유니온이 서로 다른 모듈에 있어 TypeScript는
  // ready의 상관관계를 자동으로 좁히지 못한다. 이 갈래는 런타임에는 닿지 않는다.
  if (preview.status !== "ready") return null;

  return (
    <div
      className="flex min-h-0 min-w-0 w-full flex-1 flex-col items-center self-stretch"
      onClick={onStageClick}
    >
      {offline ? (
        <InlineBanner
          tone="neutral"
          separator={false}
          className="w-fit max-w-full rounded-md"
          message={formatMessage("attachments.lightbox.offlineCached")}
          testId="image-lightbox-offline-cached"
        />
      ) : null}
      <div
        data-testid="image-lightbox-ready"
        className="flex min-h-0 min-w-0 w-full flex-1 items-center justify-center"
        onClick={onStageClick}
      >
        <img
          ref={photo.ref}
          onLoad={onReady}
          onError={onUnavailable}
          src={preview.dataUrl}
          alt={attachmentDisplayName(formatMessage, attachment)}
          draggable={false}
          data-zoomed={photo.zoomed ? "" : undefined}
          data-dragging={photo.dragging ? "" : undefined}
          className="lightbox-photo max-h-full max-w-full object-contain"
          onPointerDown={photo.onPointerDown}
          onPointerMove={photo.onPointerMove}
          onPointerUp={photo.onPointerUp}
          onPointerCancel={photo.onPointerCancel}
          onDoubleClick={photo.onDoubleClick}
        />
      </div>
    </div>
  );
}

/** 아래 썸네일 한 장. 고른 장은 굵은 테두리이고 나머지는 흐리다(폰 뷰어의 `thumbDim`), 누르면 그 장으로 간다. */
function LightboxThumb({
  workspaceId,
  channelId,
  attachment,
  index,
  count,
  selected,
  onSelect,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  index: number;
  count: number;
  selected: boolean;
  onSelect: (attachmentId: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    attachment.id,
    true
  );
  const ref = useRef<HTMLButtonElement | null>(null);
  // 줄이 창보다 길면 가로로 스크롤되므로, 고른 장이 늘 보이게 한다.
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onSelect(attachment.id)}
      aria-label={formatMessage("attachments.lightbox.thumbnail", {
        position: lightboxPositionLabel(formatMessage, index, count),
      })}
      aria-current={selected ? "true" : undefined}
      data-testid="image-lightbox-thumb"
      data-selected={selected ? "" : undefined}
      className={cn(
        "size-control-lg shrink-0 overflow-hidden rounded-md border-2 press focus-visible:focus-ring",
        selected
          ? "border-ink"
          : "border-transparent opacity-70 hover:border-line-strong hover:opacity-100"
      )}
    >
      {preview.status === "ready" ? (
        <img
          src={preview.dataUrl}
          alt=""
          draggable={false}
          className="size-full object-cover"
        />
      ) : (
        <span aria-hidden="true" className="block size-full bg-surface-hover" />
      )}
    </button>
  );
}

/**
 * 위 줄의 「이미지 복사」. 바이트는 미리보기가 이미 든 `data:` 주소다(`copyImage.ts`). 아직 못 받았으면(불러오는 중·끊김) 눌러도 하지 않고
 * `aria-disabled`로 말한다: 비활성화하면 초점이 <body>로 던져진다. 성공하면 단추가 잠깐 「복사했어요」를 말한다(`useInlineConfirm`).
 */
function LightboxCopyButton({
  workspaceId,
  channelId,
  attachment,
  onStarted,
  onFailed,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  onStarted: () => void;
  onFailed: () => void;
}) {
  const formatMessage = useFormatMessage();
  const preview = useAttachmentPreview(workspaceId, channelId, attachment.id, true);
  // 받은 바이트는 준비된 미리보기에만 있다(`dataUrl`). 상태 이름을 문자열로 다시 적지 않고 값이 있느냐로 읽는다.
  const dataUrl = (preview as { dataUrl?: string }).dataUrl;
  const { confirmed, confirm } = useInlineConfirm();
  const label = formatMessage(confirmed ? "timeline.lightbox.copied" : "timeline.lightbox.copy");
  return (
    <>
      <Tooltip label={label} side="bottom">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={GLASS_ROUND_BUTTON}
          aria-label={label}
          aria-disabled={dataUrl === undefined ? true : undefined}
          data-testid="image-lightbox-copy"
          onClick={() => {
            if (dataUrl === undefined) return;
            onStarted();
            copyImageToClipboard(dataUrl).then(confirm, onFailed);
          }}
        >
          {confirmed ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </Button>
      </Tooltip>
      {/* 단추의 이름이 바뀌는 것만으로는 보조 기술이 읽지 않는다. 결과는 따로 읽어 준다. */}
      <span role="status" className="sr-only">
        {confirmed ? label : ""}
      </span>
    </>
  );
}

// 프로그램매틱 Dialog 정본 패턴을 그대로 쓴다: open prop + 바깥 button onClick +
// DialogContent opener. DialogTrigger는 쓰지 않는다. 이 Dialog의 role/data-state를
// escapeLayer.ts가 감지하므로 아래 라우트나 서랍은 같은 Esc를 함께 받지 않는다.
export function ImageLightbox({
  open,
  workspaceId,
  channelId,
  images,
  selectedId,
  opener,
  openedByKeyboard = false,
  source,
  offline,
  senderName,
  sentAtMs,
  onSelect,
  onOpenChange,
}: {
  open: boolean;
  workspaceId: string;
  channelId: string;
  images: MessageAttachment[];
  selectedId: string | null;
  opener: DialogFocusTarget | null;
  /**
   * 열기 단추를 키보드(Enter·Space)로 눌렀는가. 그러면 첫 초점(닫기)에 초점 링이 선다(#5275 H1). Enter·Space는 앱의 입력 방식 표지
   * (`focusModality.ts`)를 올리지 않아서, 마우스로 열었다 Esc로 닫고 같은 사진에서 Enter로 다시 여는 길처럼 표지가 아직 `pointer`인
   * 채로 열리면 링이 걷힌 채 첫 초점이 선다. 마우스로 열면 `false`라 링이 서지 않는다.
   */
  openedByKeyboard?: boolean;
  source?: StageSource;
  offline: boolean;
  /** 위 왼쪽 글자 블록의 첫 줄(보낸 사람). 모르면 파일 이름이 대신 선다. */
  senderName?: string | null;
  /** 위 왼쪽 글자 블록의 둘째 줄(보낸 시각). 아직 서버 시각이 없으면 생략한다. */
  sentAtMs?: number | null;
  onSelect: (attachmentId: string) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const locale = useLocaleService();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [downloadActionNotice, setDownloadActionNotice] = useState<string | null>(null);
  const [copyFailureIds, setCopyFailureIds] = useState<Set<string>>(
    () => new Set()
  );
  const formatMessage = useFormatMessage();
  const selectedIndex = images.findIndex((image) => image.id === selectedId);
  const selected = selectedIndex >= 0 ? images[selectedIndex] : null;
  const multi = selected !== null && images.length > 1;
  const copyFailed = selected ? copyFailureIds.has(selected.id) : false;
  const fileName = selected
    ? attachmentDisplayName(formatMessage, selected)
    : formatMessage("attachments.lightbox.fallbackTitle");
  const download = useAttachmentDownload(workspaceId, channelId, selected);
  const { announcement: downloadAnnouncement, announce: announceDownload } =
    useAttachmentDownloadAnnouncement({
      attachmentId: selected?.id ?? null,
      phase: download.status.phase,
      label: fileName,
      formatMessage,
      enabled: open && selected !== null,
      // 실패 배너(`InlineBanner`)가 이미 `role="alert"`를 가지므로 실패 중복 낭독을 막는다.
      announceFailed: false,
    });
  const selectedIdRef = useRef<string | null>(selected?.id ?? null);
  const openRef = useRef(open);
  const downloadBannerRef = useRef<HTMLDivElement | null>(null);
  const wasFocusedInDownloadBannerRef = useRef(false);
  selectedIdRef.current = selected?.id ?? null;
  openRef.current = open;
  const nonRetryableFailed = download.status.phase === "failed" && !download.status.retryable;
  const savedLocationText =
    selected !== null && download.status.phase === "done" && download.status.desktop
      ? cardSavedLocationText(formatMessage, selected, download.status.fileName)
      : "";
  useEffect(() => {
    setDownloadActionNotice(null);
  }, [selected?.id, download.status.phase]);
  // 내려받기 배너 안 단추(열기 · Finder에서 보기 · 다시 받기)가 상태 전환으로 언마운트됐을 때 초점이 <body>로 빠지지 않게 닫기로 되돌린다.
  useLayoutEffect(() => {
    if (!wasFocusedInDownloadBannerRef.current || !open) return;
    if (downloadBannerRef.current?.contains(document.activeElement)) return;
    wasFocusedInDownloadBannerRef.current = false;
    closeRef.current?.focus({ preventScroll: true });
  }, [open, selected?.id, download.status.phase]);
  const runDesktopAction = async (action: "open" | "reveal") => {
    const targetId = selected?.id ?? null;
    setDownloadActionNotice(null);
    const result = action === "open" ? await download.open() : await download.reveal();
    // 비동기 셸 응답이 돌아오기 전에 다른 장으로 넘겼거나 라이트박스를 닫았으면 무시한다.
    if (!openRef.current || selectedIdRef.current !== targetId) return;
    if (result === "missing") {
      announceDownload(formatMessage("downloads.announcement.missing", { name: fileName }));
      closeRef.current?.focus({ preventScroll: true });
      return;
    }
    const notice = cardActionNoticeText(formatMessage, action, result);
    if (notice !== null) {
      setDownloadActionNotice(notice);
      announceDownload(notice);
    }
  };
  const info = selected
    ? lightboxInfoLines({ senderName, sentAtMs, fileName, locale })
    : null;
  // 열린 사진이 바뀌거나(넘기기) 닫혔다 다시 열리면 맞춤에서 시작한다.
  const [interactive, setInteractive] = useState(false);
  const [photoNode, setPhotoNode] = useState<HTMLImageElement | null>(null);
  const zoom = useImageLightboxZoom({ resetKey: open ? (selected?.id ?? null) : null, enabled: interactive });
  const hero = useStageHero({open, selectedId, source, onClose: () => onOpenChange(false)});
  const {state: stageState, content: heroContent, panel: heroPanel, enter: enterHero, noPhoto: noHeroContent} = hero;
  const zoomPhotoRef = zoom.photo.ref;
  const zoomViewerRef = zoom.viewerRef;
  const requestClose = () => hero.requestClose(zoom.isZoomed());
  useLayoutEffect(() => {
    setInteractive(stageState.phase === 'open');
    if (stageState.phase === 'opening') {
      if (photoNode && (photoNode.complete || !photoNode.animate)) enterHero();
      else if (selected === null) noHeroContent();
    }
  }, [stageState.phase, enterHero, noHeroContent, photoNode, selected]);
  // 첫 초점의 입구는 Radix FocusScope가 열릴 때 한 번 부르는 자리(아래 `onOpenAutoFocus`) 하나다(#5275 B1). 그 전에 이 효과가 먼저
  // 닫기를 잡으면 안 된다: 움직임 줄이기에서는 `interactive`가 대화상자가 서는 같은 틱에 참이 되어, 이 효과가 FocusScope가 자기
  // `container`를 알기 전에 돌고 그 `focusin`은 아직 `container`가 없는 리스너가 삼킨다. 그러면 Radix가 「마지막으로 안에 있던
  // 초점」을 기억하지 못해서(비어 있다), 초점이 밖으로 나가도 되돌릴 곳을 모른다. Chromium은 탭 순서가 안에서 돌아 드러나지 않았고,
  // WebKit은 단추를 건너뛰는 탭 순서라 Shift+Tab 한 번에 무대 뒤 입력창으로 샜다. `scopeReady`는 FocusScope가 준비됐다는 알림이고,
  // 이 효과는 그 뒤에만 움직인다: 펼침이 끝나 크롬이 보일 때(`interactive`) 닫기로 옮긴다.
  const scopeReady = useRef(false);
  useEffect(() => {
    if (!open) {
      scopeReady.current = false;
      return;
    }
    if (interactive && scopeReady.current) closeRef.current?.focus({preventScroll: true});
  }, [open, interactive]);
  const photoRef = useCallback((node: HTMLImageElement | null) => {
    zoomPhotoRef(node);
    heroContent.current = node;
    setPhotoNode(node);
  }, [zoomPhotoRef, heroContent]);
  const panelRef = useCallback((node: HTMLDivElement | null) => {
    zoomViewerRef(node);
    heroPanel.current = node;
  }, [zoomViewerRef, heroPanel]);

  const move = (key: string) => {
    const next = nextImageLightboxIndex(selectedIndex, images.length, key);
    if (stageState.phase !== 'open') return false;
    if (next !== null) onSelect(images[next].id);
    return next !== null;
  };

  // 바깥 클릭. 무대가 창 전체라서 Radix는 「바깥」을 못 본다(패널 안이 곧 창이다): 빈 무대 자신이 눌렸을 때만 닫는다.
  // 칩·버튼·사진을 누른 클릭은 target이 달라 닫지 않는다. 확대 중에는 꺼진다: 끌다 놓은 자리나 사진 둘레의 빈 곳이
  // 닫기로 읽히면 안 된다(맞춤으로 돌아오면 다시 켜진다).
  const closeOnStageClick = (event: MouseEvent<HTMLElement>) => {
    if (zoom.isZoomed()) return;
    if (event.target === event.currentTarget) requestClose();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={panelRef}
        opener={opener}
        motion=""
        overlayMotion={stageState.phase === "opening" || stageState.phase === "closed" ? "opacity-0" : ""}
        overlayRef={hero.scrim}
        data-stage-phase={stageState.phase}
        data-testid="image-lightbox"
        className="lightbox-panel left-0 top-0 h-full max-w-none translate-x-0 gap-0 overflow-hidden rounded-none border-0 bg-transparent"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          // 키보드로 열었으면 링이 서게 입력 방식 표지를 올린다(H1): 표지가 `pointer`인 채면 `:focus-visible`이어도 링이 걷힌다.
          if (openedByKeyboard) applyKeyboardModality(document);
          scopeReady.current = true;
          // 크롬이 이미 보이면 닫기가, 펼치는 중이라 숨어 있으면(visibility: hidden은 초점을 받지 못한다) 대화상자 자신이 초점을 받는다.
          // Radix가 탭할 곳이 없을 때 하는 것과 같다. 열린 뒤 초점이 열기 단추(무대 뒤)에 남아 Tab이 밖으로 새는 틈이 없어지고,
          // 크롬이 서면 위 효과가 닫기로 옮긴다.
          const close = closeRef.current;
          close?.focus({preventScroll: true});
          if (document.activeElement !== close) hero.panel.current?.focus({preventScroll: true});
        }}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          requestClose();
        }}
        onKeyDown={(event) => {
          if (stageState.phase !== 'open') { event.preventDefault(); return; }
          // + − 0 (⌘ 조합도). 먹었으면 브라우저·웹뷰의 쪽 확대는 막는다.
          if (zoom.handleKey(event)) {
            event.preventDefault();
            return;
          }
          // 확대 중에는 화살표가 사진을 옮기고 ←/→ 넘기기는 꺼진다(맞춤으로 돌아오면 다시 켜진다).
          if (zoom.isZoomed()) {
            if (zoom.panKey(event)) event.preventDefault();
            return;
          }
          if (!move(event.key)) return;
          event.preventDefault();
        }}
        onClick={closeOnStageClick}
        onPointerDownCapture={event => {
          if (!interactive) { event.preventDefault(); event.stopPropagation(); }
        }}
      >
        <div ref={hero.backdrop} className={cn("pointer-events-none absolute inset-0 bg-lightbox-stage", (stageState.phase === "opening" || stageState.phase === "closed") && "opacity-0")} aria-hidden="true" />
        {/* 대화상자의 이름은 파일 이름이다. 눈에 보이는 첫 줄은 보낸 사람이라 이 둘을 따로 둔다. */}
        <DialogTitle className="sr-only">{fileName}</DialogTitle>
        <DialogDescription className="sr-only">
          {selected
            ? formatMessage("attachments.lightbox.description", {
                position: lightboxPositionLabel(formatMessage, selectedIndex, images.length),
              })
            : formatMessage("attachments.lightbox.emptyTitle")}
        </DialogDescription>

        <div
          className="lightbox-body"
          data-testid="image-lightbox-stage"
          data-multi={multi ? "" : undefined}
          data-thumbs={multi ? "" : undefined}
          onClick={closeOnStageClick}
        >
          {/* 내려받기 진행 · 완료 · 실패는 사진 위 무대 흐름의 불투명 면(`surface-raised`)에 선다.
              위 줄(칩·버튼)에 끼우면 좁은 폭이나 긴 이름에서 폭이 0으로 눌리고, 반투명 유리 위에서는
              글자 대비가 바닥에 따라 4.5:1 아래로 내려간다. */}
          {selected !== null && download.status.phase === "downloading" ? (
            <div
              data-testid="image-lightbox-download-status"
              className={cn(
                "pointer-events-auto mb-3 flex w-full max-w-pane-md shrink-0 flex-col gap-1 rounded-lg bg-surface-raised px-3 py-2 shadow-lg",
                !interactive && "invisible"
              )}
            >
              <span
                data-numeric={download.status.percent !== null ? "" : undefined}
                data-testid="attachment-download-progress-label"
                className="text-meta text-ink"
              >
                {cardDownloadProgressText(formatMessage, download.status)}
              </span>
              <progress
                data-upload-progress
                data-testid="attachment-download-progress"
                className="block h-marker w-full"
                {...(download.status.ratio === null ? {} : { value: download.status.ratio, max: 1 })}
                aria-label={formatMessage("downloads.row.receiving", { title: fileName })}
              />
            </div>
          ) : null}
          {selected !== null && download.status.phase === "done" && download.status.desktop ? (
            <div
              ref={downloadBannerRef}
              data-testid="image-lightbox-download-done"
              onFocusCapture={() => {
                wasFocusedInDownloadBannerRef.current = true;
              }}
              onBlurCapture={(event) => {
                if (
                  event.relatedTarget !== null &&
                  event.currentTarget.contains(event.relatedTarget as Node)
                ) {
                  return;
                }
                if (event.target instanceof Node && !event.target.isConnected) return;
                wasFocusedInDownloadBannerRef.current = false;
              }}
              className={cn(
                "pointer-events-auto mb-3 flex w-full max-w-pane-md shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-raised px-3 py-2 shadow-lg",
                !interactive && "invisible"
              )}
            >
              <span
                data-testid="attachment-download-location"
                className="flex min-w-0 items-center gap-1 text-meta text-ink-muted"
              >
                <Check aria-hidden="true" className="size-3 shrink-0 text-ok" />
                <span className="min-w-0 truncate" title={savedLocationText}>
                  {savedLocationText}
                </span>
              </span>
              <span className="flex shrink-0 flex-wrap items-center gap-2">
                {download.status.openable && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="attachment-download-open"
                    aria-label={formatMessage("downloads.row.actionLabel", {
                      title: fileName,
                      action: formatMessage(DOWNLOAD_COPY.open),
                    })}
                    onClick={() => void runDesktopAction("open")}
                  >
                    <ExternalLink aria-hidden="true" />
                    {formatMessage(DOWNLOAD_COPY.open)}
                  </Button>
                )}
                <Button
                  type="button"
                  variant={download.status.openable ? "ghost" : "secondary"}
                  size="sm"
                  data-testid="attachment-download-reveal"
                  aria-label={formatMessage("downloads.row.actionLabel", {
                    title: fileName,
                    action: formatMessage(DOWNLOAD_COPY.reveal),
                  })}
                  onClick={() => void runDesktopAction("reveal")}
                >
                  <FolderSearch aria-hidden="true" />
                  {formatMessage(DOWNLOAD_COPY.reveal)}
                </Button>
              </span>
              {downloadActionNotice !== null ? (
                <p
                  data-testid="attachment-download-action-notice"
                  className="w-full text-meta break-keep text-danger"
                >
                  {downloadActionNotice}
                </p>
              ) : null}
            </div>
          ) : null}
          {selected !== null && download.status.phase === "done" && !download.status.desktop ? (
            <div
              data-testid="image-lightbox-download-done"
              className={cn(
                "pointer-events-auto mb-3 flex w-fit max-w-pane-md shrink-0 items-center gap-1 rounded-lg bg-surface-raised px-3 py-2 text-meta text-ok shadow-lg",
                !interactive && "invisible"
              )}
            >
              <Check aria-hidden="true" className="size-3 shrink-0" />
              <span data-testid="attachment-download-done">
                {formatMessage(DOWNLOAD_COPY.downloaded)}
              </span>
            </div>
          ) : null}
          {selected !== null && download.status.phase === "failed" ? (
            <div
              ref={downloadBannerRef}
              onFocusCapture={() => {
                wasFocusedInDownloadBannerRef.current = true;
              }}
              onBlurCapture={(event) => {
                if (
                  event.relatedTarget !== null &&
                  event.currentTarget.contains(event.relatedTarget as Node)
                ) {
                  return;
                }
                if (event.target instanceof Node && !event.target.isConnected) return;
                wasFocusedInDownloadBannerRef.current = false;
              }}
              className={cn(
                "pointer-events-auto mb-3 w-full max-w-pane-md shrink-0 overflow-hidden rounded-lg bg-surface-raised shadow-lg",
                !interactive && "invisible"
              )}
            >
              <InlineBanner
                separator={false}
                message={downloadFailureCopy(formatMessage, download.status.failure)}
                actionLabel={
                  download.status.retryable
                    ? formatMessage(DOWNLOAD_COPY.retryDownload)
                    : undefined
                }
                actionAriaLabel={
                  download.status.retryable
                    ? formatMessage("downloads.row.actionLabel", {
                        title: fileName,
                        action: formatMessage(DOWNLOAD_COPY.retryDownload),
                      })
                    : undefined
                }
                onAction={
                  download.status.retryable
                    ? () => {
                        setDownloadActionNotice(null);
                        void download.retry().catch(() => undefined);
                      }
                    : undefined
                }
                testId="image-lightbox-download-error"
              />
            </div>
          ) : null}
          {copyFailed ? (
            <div className="pointer-events-auto mb-3 w-full max-w-pane-md shrink-0 overflow-hidden rounded-lg bg-surface-raised shadow-lg">
              <InlineBanner
                separator={false}
                message={formatMessage("timeline.lightbox.copyFailed")}
                testId="image-lightbox-copy-error"
              />
            </div>
          ) : null}
          {selected ? (
            <LightboxImage
              key={selected.id}
              workspaceId={workspaceId}
              channelId={channelId}
              attachment={selected}
              offline={offline}
              photo={{...zoom.photo, ref: photoRef}}
              onReady={enterHero}
              onUnavailable={noHeroContent}
              onStageClick={closeOnStageClick}
            />
          ) : (
            <EmptyInvite
              headline={formatMessage("attachments.lightbox.emptyTitle")}
              detail={formatMessage("attachments.lightbox.emptyDetail")}
              actions={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="tap-target"
                  onClick={requestClose}
                >
                  {formatMessage("common.action.close")}
                </Button>
              }
              className="w-pane max-w-full rounded-md bg-surface-raised"
              testId="image-lightbox-empty"
            />
          )}
        </div>

        <div
          className={cn("lightbox-chrome", !interactive && "invisible")}
          data-desktop-shell={IS_TAURI ? "" : undefined}
          data-zoomed={zoom.zoomed ? "" : undefined}
          data-testid="image-lightbox-header"
        >
          {info ? (
            <div
              data-testid="image-lightbox-info"
              title={info.fileName}
              // 칩이 아니라 글자다(#5190): 알약은 신호등과 12px로 붙어 겹쳐 보였고 두 줄이라 단추 줄과 가운데가 어긋났다. 두 줄 모두
              // `--ink`다(보조 글자색 아님): 글자 뒤는 어두운 무대와 `--lightbox-scrim` 판이고 그 합성의 대비는 tokens.contrast.test.ts가
              // 잰다. 위계는 굵기와 크기가 진다.
              className="pointer-events-auto flex min-w-0 max-w-pane flex-col justify-center text-ink"
            >
              <span className="truncate text-label font-semibold">
                {info.primary}
              </span>
              {info.secondary !== null ? (
                <time
                  data-numeric
                  dateTime={
                    sentAtMs !== null && sentAtMs !== undefined
                      ? new Date(sentAtMs).toISOString()
                      : undefined
                  }
                  className="truncate text-meta"
                  data-testid="image-lightbox-sent-at"
                >
                  {info.secondary}
                </time>
              ) : null}
            </div>
          ) : (
            <span aria-hidden="true" />
          )}

          <div className="flex shrink-0 items-center gap-2">
            {selected && !nonRetryableFailed ? (
              <AttachmentDownloadButton
                workspaceId={workspaceId}
                channelId={channelId}
                attachment={selected}
                tapTarget
                showDoneIcon
                className="glass pointer-events-auto size-icon-button rounded-full text-ink"
                onStarted={() => setDownloadActionNotice(null)}
              />
            ) : null}
            {selected && canCopyImage() ? (
              <LightboxCopyButton
                key={selected.id}
                workspaceId={workspaceId}
                channelId={channelId}
                attachment={selected}
                onStarted={() =>
                  setCopyFailureIds((current) =>
                    updateAttachmentIdSet(current, selected.id, false)
                  )
                }
                onFailed={() =>
                  setCopyFailureIds((current) =>
                    updateAttachmentIdSet(current, selected.id, true)
                  )
                }
              />
            ) : null}
            <Tooltip label={formatMessage("common.action.close")} side="bottom">
              <Button
                ref={closeRef}
                type="button"
                variant="ghost"
                size="icon"
                className={GLASS_ROUND_BUTTON}
                onClick={requestClose}
                aria-label={formatMessage("common.action.close")}
                data-testid="image-lightbox-close"
              >
                <X aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
        </div>

        {multi ? (
          <>
            <div className={cn("lightbox-side", !interactive && "invisible")} data-side="start">
              <Tooltip label={formatMessage("attachments.lightbox.previous")} side="bottom">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={GLASS_ROUND_BUTTON}
                  onClick={() => move("ArrowLeft")}
                  aria-label={formatMessage("attachments.lightbox.previous")}
                  data-testid="image-lightbox-previous"
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
            <div className={cn("lightbox-side", !interactive && "invisible")} data-side="end">
              <Tooltip label={formatMessage("attachments.lightbox.next")} side="bottom">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={GLASS_ROUND_BUTTON}
                  onClick={() => move("ArrowRight")}
                  aria-label={formatMessage("attachments.lightbox.next")}
                  data-testid="image-lightbox-next"
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
          </>
        ) : null}

        <div
          className={cn("lightbox-foot", !interactive && "invisible")}
          data-zoomed={zoom.zoomed ? "" : undefined}
        >
          {multi ? (
            <div
              role="group"
              aria-label={formatMessage("attachments.lightbox.list")}
              data-testid="image-lightbox-thumbs"
              className="pointer-events-auto flex max-w-full items-center gap-2 overflow-x-auto p-1"
            >
              {images.map((image, index) => (
                <LightboxThumb
                  key={image.id}
                  workspaceId={workspaceId}
                  channelId={channelId}
                  attachment={image}
                  index={index}
                  count={images.length}
                  selected={image.id === selected.id}
                  onSelect={id => { if (interactive) onSelect(id); }}
                />
              ))}
            </div>
          ) : null}
          {/* 아래 도구 줄 한 알약(Buzz의 아래 줄 자리): 확대 − 배율 + 와 장 번호. 배율 글자는 늘 서 있는 알림 영역이라 바뀔 때 보조 기술이
              읽는다(앞 판의 잠깐 떴다 지는 칩은 사라졌다). 폭 600 미만에서는 확대 묶음이 빠지고(핀치·두 번 탭), 한 장이면 알약째 빠진다. */}
          {selected ? (
            <div
              data-testid="image-lightbox-controls"
              data-solo={multi ? undefined : ""}
              className="glass lightbox-capsule rounded-full"
            >
              <div className="lightbox-zoom-group">
                <Tooltip label={formatMessage("timeline.lightbox.zoomOut")} side="bottom">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="aria-disabled:opacity-50"
                    aria-label={formatMessage("timeline.lightbox.zoomOut")}
                    aria-disabled={photoNode !== null && zoom.zoomed ? undefined : true}
                    data-testid="image-lightbox-zoom-out"
                    onClick={() => zoom.step(-1)}
                  >
                    <Minus aria-hidden="true" />
                  </Button>
                </Tooltip>
                <span
                  role="status"
                  data-numeric
                  data-testid="image-lightbox-zoom"
                  className="lightbox-readout text-meta text-ink"
                >
                  {zoom.label}
                </span>
                <Tooltip label={formatMessage("timeline.lightbox.zoomIn")} side="bottom">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="aria-disabled:opacity-50"
                    aria-label={formatMessage("timeline.lightbox.zoomIn")}
                    aria-disabled={photoNode === null || zoom.maxed ? true : undefined}
                    data-testid="image-lightbox-zoom-in"
                    onClick={() => zoom.step(1)}
                  >
                    <Plus aria-hidden="true" />
                  </Button>
                </Tooltip>
                {multi ? <span aria-hidden="true" className="mx-1 h-4 w-px bg-line-strong" /> : null}
              </div>
              {multi ? (
                <p
                  data-numeric
                  aria-live="polite"
                  aria-atomic="true"
                  data-testid="image-lightbox-position"
                  className="px-3 text-meta text-ink"
                >
                  {lightboxPositionLabel(formatMessage, selectedIndex, images.length)}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
          data-testid="attachment-download-announcement"
        >
          {downloadAnnouncement}
        </span>
      </DialogContent>
    </Dialog>
  );
}
