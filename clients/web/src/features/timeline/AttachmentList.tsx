import {
  Check,
  Expand,
  ExternalLink,
  FileText,
  FolderSearch,
  ImageIcon,
  RotateCw,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useSession } from "@/app/session";
import { currentAccountKey } from "@/app/queryClient";
import { useOffline } from "@/features/common/useOffline";
import { subscribeAccountErased } from "@/lib/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { AttachmentDownloadButton } from "@/features/attachments/AttachmentDownloadButton";
import {
  useAttachmentDownload,
  useAttachmentDownloadAnnouncement,
} from "@/features/attachments/attachmentDownloadStore";
import { AttachmentOpenPdfButton } from "@/features/attachments/AttachmentOpenPdfButton";
import {
  cardActionNoticeText,
  cardDownloadProgressText,
  cardSavedLocationText,
  DOWNLOAD_COPY,
  downloadFailureCopy,
} from "@/features/downloads/downloadsCopy";
import {
  canOpenPdf,
  pdfOpenFailureKey,
} from "@/features/attachments/pdfOpenModel";
import type { PdfOpenFailure } from "@/features/attachments/content";
import { useAttachmentPreview } from "@/features/attachments/content";
import { ImageLightbox } from "@/features/attachments/LazyImageLightbox";
import { lightboxAttachments } from "@/features/attachments/imageLightboxModel";
import {
  IMAGE_FIT_KNOWN,
  IMAGE_FIT_UNKNOWN,
  INLINE_IMAGE,
  inlineImageBox,
  isCompactImage,
  type NaturalSize,
} from "@/features/attachments/inlineImageModel";
import { useRevealOnHover } from "@/features/attachments/useRevealOnHover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { warmOn } from "@/lib/lazyPart";
import {
  ATTACH_COPY,
  attachmentDisplayName,
  attachmentImageSizeOf,
  formatBytes,
  mimeLabelKey,
  genericAttachmentNameKey,
  imageGridColumns,
  isImageMime,
  showsInlinePreview,
  type MessageAttachment,
} from "@momo/core/features/attachments/model";
import { IconButton } from "@/design/ui/icon-button";
import { themeFileCardIds } from "@momo/core/design/themeFileCard";
import { attachmentLayout } from "@momo/core/features/attachments/attachmentLayout";
import type { BubblePosition } from "@momo/core/features/timeline/bubbleLayout";
import { ThemeFileCard } from "./ThemeFileCard";

// =============================================================================
// 타임라인의 첨부 (ADR-0151 D2 / #1202 · #3820 Buzz 식 재배치).
//
// **메시지의 본문이지 떠 있는 패널이 아니다.** `MessageRow` 가 그리드·아바타·
// 타이포를 그대로 들고, 이것은 본문 자리만 채운다.
//
// ## 세 모양
//
//   이미지(상한 아래)  테두리 없는 인라인 그림. 한 장은 최대 폭·높이 안에서 비율을
//                      지키고, 여러 장은 정사각 격자(2열, 5장부터 3열).
//                      말풍선 꼴은 여섯 장까지 · 2열 홀수 장의 넓은 첫 장 · 「+N」(아래 말풍선 꼴 절).
//                      **파일명·크기·타입 줄이 없다.** 그림이 곧 내용이다.
//   PDF               컴팩트 파일 카드(아이콘 · 이름 · 「PDF · 크기」).
//   그 밖의 전부       같은 카드. 호버하면 내려받기가 선다(PDF 는 미리보기도).
//
// 앞 판(#2701)은 모든 첨부에 「이름 + 타입 · 크기 + 내려받기」 캡션 행을 붙였고
// (design-review H-2 가 그 행 문법을 카드와 맞추게 했다), 올린 파일의 이름이
// 무작위 토큰(`geGngQ…pQ.webp`)이면 그 캡션이 본문을 난잡하게 만들었다. 이제
// 이미지는 캡션을 갖지 않으므로 H-2 의 「같은 행 문법」은 파일 카드끼리의 약속으로
// 좁아졌다.
//
// ## 이름
//
// 화면과 보조기술의 이름은 `attachmentDisplayName` 만 거친다: 사람이 지은 이름은
// 그대로, 무작위 토큰 같은 이름은 「이미지」「PDF 문서」「파일」로 갈음한다.
//
// ## 행동은 드러날 때만 선다 (`useRevealOnHover`)
//
// 호버 · 키보드 포커스 · (파일 카드 한정) 터치. `opacity-0` 로 숨긴 버튼이 아니다.
//
// ## SVG
//
// SVG 는 이미지여도 카드다. 서버가 프록시 응답에 `nosniff` 와
// `Content-Disposition: attachment` 를 붙인 이유 — 올라온 SVG 안의 스크립트가 이
// 앱과 같은 출처에서 도는 것 — 를 화면이 뒤집지 않는다.
//
// ## 자리와 크기 (#5189, 규칙 정본 README §2.10 · 계산 `inlineImageModel.ts`)
//
// **크기를 아는 한 장은 첫 프레임부터 제 칸에 선다**(ADR-0151 증보 9, #5469): 보내는 기기가 선언한 가로세로(`media`, 코어가 범위를
// 다시 막은 값)나 한 번 잰 크기로 규칙 상자를 정하고, 받는 동안에도 같은 상자를 `<canvas>` 로 세운다(글만 얹는다). 디코드된 **실제 크기가
// 선언을 이긴다**: 같으면 칸은 움직이지 않고(정직한 선언의 계약), 다르면 한 번 고쳐 서며 그 크기를 기억한다 — 선언은 그림이 오기 전까지의
// 자리일 뿐이라 기억하지 않는다(거짓 선언이 「잰 크기」가 되지 않게). 아래는 선언도 기억도 없을 때(옛 메시지·옛 판이 보낸 사진)의 길이다.
//
// 서버가 이미지 치수를 주지 않을 때: 받는 중에는 높이 `preview-frame`(180) 상자가
// 서고, 디코드되면(`onLoad`) 자연 크기로 규칙이 상자를 정한다: 보통 그림은 360×320
// 안에서 비율을 지키고, **가로로 긴 그림은 높이 180 을 지키며 폭을 열이 허락하는 만큼
// 늘린다**(그래서 가로 캡처의 글자가 미리보기 없이 읽힌다). 열이 상자보다 좁으면
// `max-w-full h-auto` 가 비율대로 줄인다. 원본보다는 키우지 않는다. 모서리는
// `image-corner`: 반경이 10 을 넘지 않고 **렌더된 변의 1/4** 도 넘지 않아, 낮은 그림의
// 양끝이 알약이 되지 않는다. 자연 크기는 한 번 알면 기억한다(행이 언마운트됐다 돌아와도
// 처음부터 제 크기로 선다). 격자 타일은 정사각 고정이라 이동이 없다.
//
// 타임라인은 늘 **원본** 바이트(`content.ts`)를 그린다. 컴포저 트레이의 128px 초안
// 썸네일(`draftThumbnail.ts`)은 여기에 오지 않는다: 보낸 사람의 echo 행도, 받는 사람의
// 행도 같은 `AttachmentList` 가 같은 캐시(`previews`)의 같은 바이트를 그린다.
// =============================================================================

/** 사진에 마우스나 초점이 오면 크게 보기를 받아 둔다(#8029). */
const WARM_LIGHTBOX = warmOn(ImageLightbox);

/**
 * 한 번 읽은 자연 크기. 같은 이유로 모듈 전역이다: react-virtuoso 가 화면 밖 행을
 * 언마운트하므로 컴포넌트 상태에만 두면 스크롤을 올렸다 내릴 때마다 상자가 `unknown`
 * 에서 다시 자란다. 크기가 몇 바이트 안 되므로 상한은 넉넉히 둔다.
 */
const NATURAL_SIZE_LIMIT = 200;
const naturalSizes = new Map<string, NaturalSize>();

function naturalSizeKey(accountKey: string, id: string): string {
  return `${accountKey}|${id}`;
}

subscribeAccountErased(({ slot }) => {
  const prefix = `${slot}:`;
  for (const key of [...naturalSizes.keys()]) if (key.startsWith(prefix)) naturalSizes.delete(key);
});

function rememberNaturalSize(key: string, size: NaturalSize): void {
  naturalSizes.delete(key);
  naturalSizes.set(key, size);
  while (naturalSizes.size > NATURAL_SIZE_LIMIT) {
    const oldest = naturalSizes.keys().next();
    if (oldest.done) break;
    naturalSizes.delete(oldest.value);
  }
}

/** 단일 이미지가 오는 동안의 자리. 셔머 없는 중립 면이다(SKILL §5). */
const PREVIEW_FRAME_CLASS =
  "flex h-preview-frame w-pane max-w-full items-center justify-center overflow-hidden rounded-md bg-surface-hover press hover:bg-surface-raised focus-visible:focus-ring";

/** 그림이 온 뒤(또는 크기를 아는 한 장이 오는 동안)의 틀. 모서리는 그림과 같은 클래스다: 줄 꼴 `image-corner` · 말풍선 꼴 `bubble-att-picture`(둘 다 렌더된 변의 25% 상한 — 고정 반경은 낮은 띠를 알약으로 만든다). */
const CLIP_CLASS = "block max-w-full overflow-hidden press focus-visible:focus-ring";

// ---- 말풍선 꼴의 첨부 덩어리 (ADR-0189 증보 8 A-1 ~ A-4) ------------------------------------
// 모서리 · 격자 자리는 코어 `attachmentLayout`이 정하고(한 장은 규칙 상자 높이의 1/4 상한, 격자는 타일 한 변의 1/4 상한), 여기서는 px을 CSS 변수로 건넨다
// (JSX `style` 없음 — tokens.css `.bubble-att-*`가 읽는다). 줄 꼴은 `bubble`이 없어 지금 그대로다.

/** 행이 넘기는 말풍선 꼴의 자리. 없으면 줄 꼴이다. */
export interface AttachmentBubble {
  mine: boolean;
  /** 모서리 묶음 안의 자리(보낸 쪽 맞닿음). */
  position: BubblePosition;
  /** 위에 글 말풍선이 따로 서 있다(A-4): 첨부의 보낸 쪽 위 모서리가 맞닿는다. */
  hasText: boolean;
}
type Block = ReturnType<typeof attachmentLayout>[number];
type Corners = Block["corners"];
/** 격자 타일 한 변: `INLINE_IMAGE`가 tokens.css `--spacing-inline-image-tile`(2열) · `-sm`(3열)과 대조된 값을 든다(웹 상한 그대로). */
const BUBBLE_TILES = { 2: INLINE_IMAGE.tile, 3: INLINE_IMAGE.tileSmall } as const;
const CORNER_VARS = [["--att-tl", "topLeft"], ["--att-tr", "topRight"], ["--att-br", "bottomRight"], ["--att-bl", "bottomLeft"]] as const;
const WIDE_TILE = ["bubble-att-wide"] as const;
const COL_START = ["col-start-1", "col-start-2", "col-start-3"] as const;
const MORE_CLASS = ["bubble-att-more", "bubble-att-picture", "text-body", "font-semibold"] as const;
const BUBBLE_FILE_CLASS = ["relative", "flex", "w-pane", "max-w-full", "flex-col", "border", "bubble-att-file", "px-3", "py-2", "focus-visible:focus-ring"] as const;

function useCornerVars(ref: RefObject<HTMLElement | null>, corners: Corners | null) {
  const key = corners === null ? "" : CORNER_VARS.map(([, side]) => `${corners[side]}px`).join(" ");
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const values = key.split(" ");
    CORNER_VARS.forEach(([name], index) => (key === "" ? node.style.removeProperty(name) : node.style.setProperty(name, values[index])));
  }, [ref, key]);
}

/**
 * 크기를 아는 한 장이 오는 동안(ADR-0151 증보 9) 틀에 더하는 중립 면. 틀 안의 `<canvas>` 가 그림이 설 상자와 같은 치수 속성으로 그 비율을
 * 잡고(좁은 열에서는 그림과 같은 `h-auto max-w-full` 이 비율대로 줄인다), 글은 그 위에 얹는다. 낱말 하나씩 따로 적는 것은 직접 문구
 * 장부(`direct-copy`)가 띄어 쓴 클래스 문자열을 문구로 세기 때문이다(`inlineImageModel.ts` 의 `IMAGE_FIT_*` 와 같은 사정).
 */
const RESERVED_FRAME_EXTRA = ["bg-surface-hover", "hover:bg-surface-raised"] as const;

/**
 * 도우미가 Hermes에 맡겨 받은 그림의 틀 (ADR-0201 증보 v4 P6·P8, #5375). 워커가 올린 그림에는 가로세로 요약이 없다(ADR-0151
 * 증보 9 I9) — 크기를 모른 채 180 자리에서 서면 그림이 온 뒤 최대 320으로 자라 대화가 밀린다. 그래서 이 그림은 크기가 아니라
 * **고정된 정사각 틀**에 선다: 받는 동안·온 뒤·못 불러온 뒤가 같은 틀(폭 = 보통 상자의 높이 320, 좁은 열에서는 열 폭)이고, 그림은
 * 틀 안에 비율대로 들어간다(`object-contain`, 남는 곳은 틀의 중립 면). 비율은 명시 값이라 그림의 자연 비율이 이기지 않는다.
 * 기억한 자연 크기(`naturalSizes`)도 이 틀을 바꾸지 않는다(다시 마운트돼도 같은 틀).
 */
const PICTURE_FRAME_FIT = ["aspect-square", "w-inline-image-h", "max-w-full", "h-auto"] as const;

/** 이미지 위에 뜨는 행동 줄. 면 위에 얹으므로 사진 위에서도 읽힌다. */
const OVERLAY_CLASS =
  "absolute right-2 image-actions-top flex items-center gap-1 rounded-md bg-surface shadow-sm";

/** 낮은 그림(`isCompactImage`: 가로 캡처 띠)의 행동 줄은 오른쪽 끝에 더 붙는다. 세로 가운데는 `image-actions-top`이 맡는다. */
const OVERLAY_COMPACT_CLASS = "right-1";

function ImageTile({
  workspaceId,
  channelId,
  attachment,
  layout,
  position,
  onOpen,
  registerSource,
  pictureFrame = false,
  announceEnabled = true,
  bubbleCorners,
  cellClass,
  more = 0,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  /** 고정 틀에 세운다(`PICTURE_FRAME_FIT`). 한 장일 때만 뜻이 있다. */
  pictureFrame?: boolean;
  layout: "single" | "grid-2" | "grid-3";
  /** 여러 장일 때의 「n/N」. 같은 이름(「이미지」)의 버튼들이 서로 구별되게 한다. */
  position: string | null;
  onOpen: (opener: HTMLButtonElement) => void;
  registerSource: (id: string, node: HTMLImageElement | null) => void;
  /** 라이트박스가 이 이미지를 열고 있으면 뒤쪽 타일의 중복 낭독을 막는다. */
  announceEnabled?: boolean;
  /** 말풍선 꼴(A-1 · A-2): 표시 높이를 받아 코어가 정한 모서리. 없으면 `image-corner`. */
  bubbleCorners?: (height: number | undefined) => Corners;
  /** 말풍선 꼴 격자의 칸 자리(넓은 첫 장 · 보낸 쪽에 붙인 마지막 줄). */
  cellClass?: string;
  /** 여섯 장을 넘을 때 마지막 칸의 「+N」(A-2). */
  more?: number;
}) {
  const formatMessage = useFormatMessage();
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const { revealed, handlers } = useRevealOnHover();
  const label = attachmentDisplayName(formatMessage, attachment);
  const download = useAttachmentDownload(workspaceId, channelId, attachment);
  const { announcement, announce } = useAttachmentDownloadAnnouncement({
    attachmentId: attachment.id,
    phase: download.status.phase,
    label,
    formatMessage,
    enabled: announceEnabled,
  });
  const imageButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const figureRef = useRef<HTMLElement | null>(null);
  const wasFocusedInsideRef = useRef(false);
  const actionName =
    position === null
      ? formatMessage("attachments.action.expandNamed", { label })
      : formatMessage("attachments.action.expandNamedAt", { label, position });
  const preview = useAttachmentPreview(
    workspaceId,
    channelId,
    attachment.id,
    true
  );
  const single = layout === "single";
  const tileClass =
    layout === "grid-3" ? "size-inline-image-tile-sm" : "size-inline-image-tile";
  // 한 장일 때만 규칙 상자를 쓴다. 격자 타일은 크기가 정해져 있어(정사각, 말풍선 꼴의 넓은 첫 장은 두 칸 폭) 자연 크기가 필요 없다.
  const sizeKey = naturalSizeKey(currentAccountKey(), attachment.id);
  const [natural, setNatural] = useState<NaturalSize | null>(
    () => naturalSizes.get(sizeKey) ?? null
  );
  // 칸을 정하는 크기: 잰 것(디코드했거나 기억한 것)이 먼저고, 없으면 보내는 기기의 선언이다. 선언은 상태에도 기억에도 넣지 않는다 —
  // 읽는 자리마다 다시 고르므로 그림이 오면 실제 크기가 이기고, 거짓 선언이 「잰 크기」로 남을 길이 없다(증보 9 I6).
  const declared = attachmentImageSizeOf(attachment);
  // 고정 틀(맡겨 받은 그림)은 크기를 묻지 않는다: 오는 동안·온 뒤·못 불러온 뒤가 같은 틀이다.
  const fixedFrame = single && pictureFrame;
  const box = single && !fixedFrame ? inlineImageBox(natural ?? declared) : null;
  // 오는 동안(`waiting`)에도 크기를 아는 한 장이면 그림이 설 상자를 세운다. 못 불러온 경우는 읽을 수 있는 옛 틀로 돌아간다.
  const waiting = preview.status === "loading";
  const ready = preview.status === "ready";
  const reserved = fixedFrame ? !ready : single && box !== null && waiting;
  // 그림과 그 자리(`<canvas>`)가 같은 클래스를 쓴다: 자리를 세우는 상자와 그림이 서는 상자가 갈라질 길이 없다.
  // 말풍선 꼴은 원본 높이가 아니라 규칙 상자의 높이(`box.height`)를 코어에 넘겨야 줄어 선 낮은 그림이 알약이 되지 않는다(#6939).
  const corners = bubbleCorners?.(box?.height) ?? null;
  useCornerVars(figureRef, corners);
  const corner = corners === null ? "image-corner" : "bubble-att-picture";
  const pictureClass = single
    ? cn("block object-contain", corner, ...(fixedFrame ? PICTURE_FRAME_FIT : box === null ? IMAGE_FIT_UNKNOWN : IMAGE_FIT_KNOWN))
    : cn("block size-full object-cover", corner);
  const compact = isCompactImage(box);
  const denseDoneOverlay = !single || compact || (box !== null && box.width < 220);
  const ultraNarrowTile = layout === "grid-3" || (box !== null && box.width < 150);
  const nonRetryableFailed = download.status.phase === "failed" && !download.status.retryable;
  const savedLocationText =
    download.status.phase === "done" && download.status.desktop
      ? cardSavedLocationText(formatMessage, attachment, download.status.fileName)
      : "";
  useEffect(() => {
    setActionNotice(null);
  }, [download.status.phase]);
  useLayoutEffect(() => {
    if (!wasFocusedInsideRef.current) return;
    const figure = figureRef.current;
    if (figure === null || figure.contains(document.activeElement)) return;
    if (download.status.phase === "failed" && retryRef.current !== null) {
      retryRef.current.focus({ preventScroll: true });
      return;
    }
    imageButtonRef.current?.focus({ preventScroll: true });
  }, [download.status.phase]);
  const learnNaturalSize = (node: HTMLImageElement) => {
    const { naturalWidth: width, naturalHeight: height } = node;
    if (width <= 0 || height <= 0) return;
    rememberNaturalSize(sizeKey, { width, height });
    setNatural((current) =>
      current !== null && current.width === width && current.height === height
        ? current
        : { width, height }
    );
  };
  const runDesktopAction = async (action: "open" | "reveal") => {
    setActionNotice(null);
    const result = action === "open" ? await download.open() : await download.reveal();
    if (result === "missing") {
      announce(formatMessage("downloads.announcement.missing", { name: label }));
      if (wasFocusedInsideRef.current && !figureRef.current?.contains(document.activeElement)) {
        imageButtonRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    const notice = cardActionNoticeText(formatMessage, action, result);
    if (notice !== null) {
      setActionNotice(notice);
      announce(notice);
    }
  };

  return (
    <figure
      ref={figureRef}
      data-testid="attachment-image"
      data-preview={preview.status}
      data-download-phase={download.status.phase}
      data-wide={box?.wide ? "" : undefined}
      data-compact={compact ? "" : undefined}
      data-revealed={revealed ? "" : undefined}
      className={cn("relative m-0", single ? "w-fit max-w-full" : cellClass ?? tileClass)}
      {...handlers}
      onFocusCapture={() => {
        wasFocusedInsideRef.current = true;
      }}
      onBlurCapture={(event) => {
        if (
          event.relatedTarget !== null &&
          event.currentTarget.contains(event.relatedTarget as Node)
        ) {
          return;
        }
        // React 언마운트로 사라진 단추의 blur만 유지하고, 바깥 클릭 · 창 이탈은 이탈로 본다.
        if (event.target instanceof Node && !event.target.isConnected) return;
        wasFocusedInsideRef.current = false;
      }}
    >
      <button
        ref={imageButtonRef}
        type="button"
        data-row-action=""
        onClick={(event) => onOpen(event.currentTarget)}
        aria-label={actionName}
        title={label}
        className={
          ready
            ? cn(CLIP_CLASS, corner, !single && "size-full", ...(fixedFrame ? RESERVED_FRAME_EXTRA : []))
            : reserved
              ? cn(CLIP_CLASS, corner, ...RESERVED_FRAME_EXTRA)
              : cn(PREVIEW_FRAME_CLASS, corners !== null && corner, !single && "size-full")
        }
      >
        {preview.status === "ready" ? (
          <img
            ref={node => registerSource(attachment.id, node)}
            src={preview.dataUrl}
            alt={label}
            // 자연 크기를 아는 한 장: 규칙 상자를 HTML 치수로 준다(인라인 스타일이 아니라
            // 속성이다). `h-auto max-w-full` 이 열이 좁을 때(스레드 패널) 비율을 지킨 채
            // 줄이고, 상자 높이가 줄면 모서리 클래스(`image-corner` · `bubble-att-picture`)의 퍼센트가 반경을 함께 줄인다.
            {...(box === null ? {} : { width: box.width, height: box.height })}
            onLoad={single ? (event) => learnNaturalSize(event.currentTarget) : undefined}
            className={pictureClass}
          />
        ) : reserved ? (
          <>
            <canvas
              aria-hidden="true"
              data-testid="attachment-image-reserve"
              width={box === null ? 1 : box.width}
              height={box === null ? 1 : box.height}
              className={pictureClass}
            />
            {/* 글은 틀(`figure`, 이 칸의 `relative`) 위에 얹는다: 틀이 그림과 같은 크기라 같은 자리다. */}
            <span className="absolute inset-0 flex items-center justify-center px-2 text-meta text-ink-muted">
              {formatMessage(waiting ? ATTACH_COPY.previewLoading : ATTACH_COPY.previewFailed)}
            </span>
          </>
        ) : (
          <span className="px-2 text-meta text-ink-muted">
            {formatMessage(waiting ? ATTACH_COPY.previewLoading : ATTACH_COPY.previewFailed)}
          </span>
        )}
        {/* 나머지 장은 라이트박스에서 넘겨 본다. 몇 장인지는 단추 이름의 「n/N」이 말한다. */}
        {more > 0 && (
          <span aria-hidden="true" data-testid="attachment-image-more" className={cn(...MORE_CLASS)}>
            {formatMessage("chat.row.reactionMore", { count: more })}
          </span>
        )}
      </button>
      {revealed && !(compact && download.status.phase !== "idle") && (
        <div
          className={cn(OVERLAY_CLASS, compact && OVERLAY_COMPACT_CLASS)}
          data-testid="attachment-image-actions"
        >
          {!nonRetryableFailed && (
            <AttachmentDownloadButton
              workspaceId={workspaceId}
              channelId={channelId}
              attachment={attachment}
              joinsMessageRow
              onStarted={() => setActionNotice(null)}
            />
          )}
          <IconButton
            size="md"
            data-row-action=""
            data-testid="attachment-expand"
            onClick={(event) => onOpen(event.currentTarget)}
            label={actionName}
            tooltip={formatMessage(ATTACH_COPY.expandImage)}
            tooltipSide="bottom"
            className="touch-target rounded-sm text-ink-muted hover:text-ink"
          >
            <Expand aria-hidden="true" className="size-4" />
          </IconButton>
        </div>
      )}
      {download.status.phase === "downloading" && (
        <div
          data-testid="attachment-image-download-status"
          className="pointer-events-none absolute inset-x-1 bottom-1 flex flex-col gap-1 rounded-sm bg-surface px-2 py-1 shadow-sm"
        >
          <span
            data-numeric={download.status.percent !== null ? "" : undefined}
            data-testid="attachment-download-progress-label"
            className="truncate text-meta text-ink"
          >
            {cardDownloadProgressText(formatMessage, download.status)}
          </span>
          <progress
            data-upload-progress
            data-testid="attachment-download-progress"
            className="block h-marker w-full"
            {...(download.status.ratio === null ? {} : { value: download.status.ratio, max: 1 })}
            aria-label={formatMessage("downloads.row.receiving", { title: label })}
          />
        </div>
      )}
      {download.status.phase === "done" && !download.status.desktop && (
        <span
          data-testid="attachment-download-done"
          className="pointer-events-none absolute inset-x-1 bottom-1 flex w-fit max-w-full items-center gap-1 rounded-sm bg-surface px-2 py-1 text-meta text-ok shadow-sm"
        >
          <Check aria-hidden="true" className="size-3 shrink-0" />
          <span className="min-w-0 truncate">{formatMessage(DOWNLOAD_COPY.downloaded)}</span>
        </span>
      )}
      {download.status.phase === "done" && download.status.desktop && (
        denseDoneOverlay ? (
          <div
            data-testid="attachment-download-done"
            className="absolute inset-x-1 bottom-1 flex flex-col gap-1 rounded-sm bg-surface px-2 py-1 shadow-sm"
          >
            <div className="flex min-w-0 items-center justify-between gap-1">
              <span
                data-testid="attachment-download-location"
                title={savedLocationText}
                className="flex min-w-0 items-center gap-1 text-meta text-ink-muted"
              >
                <Check aria-hidden="true" className="size-3 shrink-0 text-ok" />
                <span className={ultraNarrowTile ? "sr-only" : "min-w-0 truncate"}>
                  {savedLocationText}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {download.status.openable && (
                  <IconButton
                    size="sm"
                    data-row-action=""
                    data-testid="attachment-download-open"
                    label={formatMessage("downloads.row.actionLabel", {
                      title: label,
                      action: formatMessage(DOWNLOAD_COPY.open),
                    })}
                    tooltip={formatMessage(DOWNLOAD_COPY.open)}
                    tooltipSide="bottom"
                    onClick={() => void runDesktopAction("open")}
                    className="touch-target rounded-sm text-ink-muted hover:text-ink"
                  >
                    <ExternalLink aria-hidden="true" className="size-4" />
                  </IconButton>
                )}
                <IconButton
                  size="sm"
                  data-row-action=""
                  data-testid="attachment-download-reveal"
                  label={formatMessage("downloads.row.actionLabel", {
                    title: label,
                    action: formatMessage(DOWNLOAD_COPY.reveal),
                  })}
                  tooltip={formatMessage(DOWNLOAD_COPY.reveal)}
                  tooltipSide="bottom"
                  onClick={() => void runDesktopAction("reveal")}
                  className="touch-target rounded-sm text-ink-muted hover:text-ink"
                >
                  <FolderSearch aria-hidden="true" className="size-4" />
                </IconButton>
              </span>
            </div>
            {actionNotice !== null && (
              <p
                data-testid="attachment-download-action-notice"
                className="line-clamp-2 text-meta break-keep text-danger"
                title={actionNotice}
              >
                {actionNotice}
              </p>
            )}
          </div>
        ) : (
          <div
            data-testid="attachment-download-done"
            className="absolute inset-x-1 bottom-1 flex flex-col gap-1 rounded-sm bg-surface p-2 shadow-sm"
          >
            <p
              data-testid="attachment-download-location"
              className="flex min-w-0 items-center gap-1 text-meta text-ink-muted"
            >
              <Check aria-hidden="true" className="size-3 shrink-0 text-ok" />
              <span className="min-w-0 truncate" title={savedLocationText}>
                {savedLocationText}
              </span>
            </p>
            <div className="flex flex-wrap items-center gap-1">
              {download.status.openable && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-row-action=""
                  data-testid="attachment-download-open"
                  aria-label={formatMessage("downloads.row.actionLabel", {
                    title: label,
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
                data-row-action=""
                data-testid="attachment-download-reveal"
                aria-label={formatMessage("downloads.row.actionLabel", {
                  title: label,
                  action: formatMessage(DOWNLOAD_COPY.reveal),
                })}
                onClick={() => void runDesktopAction("reveal")}
              >
                <FolderSearch aria-hidden="true" />
                {formatMessage(DOWNLOAD_COPY.reveal)}
              </Button>
            </div>
            {actionNotice !== null && (
              <p data-testid="attachment-download-action-notice" className="text-meta break-keep text-danger">
                {actionNotice}
              </p>
            )}
          </div>
        )
      )}
      {download.status.phase === "failed" && (
        // 타일 위에 얹는다(자리를 예약할 필요가 없다): 아래로 흘리면 격자 줄이 밀린다.
        <div className="absolute inset-x-1 bottom-1 flex flex-col items-start gap-1 rounded-sm border border-danger bg-surface px-2 py-1 shadow-sm">
          <span
            className="line-clamp-2 text-meta break-keep text-danger"
            data-testid="attachment-download-failed"
            title={downloadFailureCopy(formatMessage, download.status.failure)}
          >
            {downloadFailureCopy(formatMessage, download.status.failure)}
          </span>
          {download.status.retryable && (
            <Button
              ref={retryRef}
              type="button"
              variant="secondary"
              size="sm"
              data-row-action=""
              data-testid="attachment-download-retry"
              aria-label={formatMessage("downloads.row.actionLabel", {
                title: label,
                action: formatMessage(DOWNLOAD_COPY.retryDownload),
              })}
              onClick={() => {
                setActionNotice(null);
                void download.retry().catch(() => undefined);
              }}
            >
              <RotateCw aria-hidden="true" />
              {formatMessage(DOWNLOAD_COPY.retryDownload)}
            </Button>
          )}
        </div>
      )}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="attachment-download-announcement"
      >
        {announcement}
      </span>
    </figure>
  );
}

function ImageGroup({
  workspaceId,
  channelId,
  images,
  onOpen,
  registerSource,
  pictureFrame,
  lightboxAttachmentId,
  bubble,
}: {
  workspaceId: string;
  channelId: string;
  images: MessageAttachment[];
  onOpen: (attachmentId: string, opener: HTMLButtonElement) => void;
  registerSource: (id: string, node: HTMLImageElement | null) => void;
  pictureFrame?: boolean;
  lightboxAttachmentId: string | null;
  /** 말풍선 꼴: 한 장의 모서리(표시 높이를 받는다)와 격자(A-2: 여섯 장까지 · 넓은 첫 장 · 바깥 모서리만). */
  bubble?: { photo: (height: number | undefined) => Corners; grid: Block["grid"] };
}) {
  const columns = imageGridColumns(images.length);
  const grid = bubble?.grid ?? null;
  const tiles = (grid === null ? images : images.slice(0, grid.tiles.length)).map((attachment, index) => (
    <ImageTile
      key={attachment.id}
      workspaceId={workspaceId}
      channelId={channelId}
      attachment={attachment}
      layout={columns === 1 ? "single" : columns === 2 ? "grid-2" : "grid-3"}
      registerSource={registerSource}
      pictureFrame={pictureFrame}
      announceEnabled={lightboxAttachmentId !== attachment.id}
      position={images.length > 1 ? `${index + 1}/${images.length}` : null}
      onOpen={(opener) => onOpen(attachment.id, opener)}
      {...(bubble === undefined ? {} : grid === null ? { bubbleCorners: bubble.photo } : tileProps(grid.tiles[index], columns))}
    />
  ));
  if (columns === 1) return <>{tiles}</>;
  return (
    // 진짜 격자다: 열 수가 장수로 정해진다(폭이 넉넉하다고 한 줄로 늘어서지 않는다).
    <div
      data-testid="attachment-image-grid"
      data-columns={columns}
      className={cn("grid w-fit", grid === null ? "gap-1" : "bubble-att-grid", columns === 2 ? "grid-cols-2" : "grid-cols-3")}
    >
      {tiles}
    </div>
  );
}

/** 격자 타일 하나(코어 `photoGrid`의 칸): 모서리 · 칸 자리 · 「+N」. */
function tileProps(tile: NonNullable<Block["grid"]>["tiles"][number], columns: number) {
  const size = columns === 3 ? "size-inline-image-tile-sm" : "size-inline-image-tile";
  return {
    bubbleCorners: () => tile.corners,
    cellClass: cn(...(tile.span === 2 ? WIDE_TILE : [size]), COL_START[tile.column]),
    more: tile.more,
  };
}

function FileCard({
  workspaceId,
  channelId,
  attachment,
  corners = null,
}: {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  /** 말풍선 꼴(A-3): 테두리 없는 중립 채움 · 코어가 정한 모서리. 없으면 줄 꼴 카드. */
  corners?: Corners | null;
}) {
  const formatMessage = useFormatMessage();
  const [openFailure, setOpenFailure] = useState<PdfOpenFailure | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [failureHidden, setFailureHidden] = useState(false);
  const { revealed, handlers } = useRevealOnHover({ alwaysOnTouch: true });
  const Icon = isImageMime(attachment.mime) ? ImageIcon : FileText;
  const opensPdf = canOpenPdf(attachment);
  const label = attachmentDisplayName(formatMessage, attachment);
  const download = useAttachmentDownload(workspaceId, channelId, attachment);
  const { announcement, announce } = useAttachmentDownloadAnnouncement({
    attachmentId: attachment.id,
    phase: download.status.phase,
    label,
    formatMessage,
  });
  const cardRef = useRef<HTMLDivElement | null>(null);
  useCornerVars(cardRef, corners);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const openFailureRef = useRef<HTMLParagraphElement | null>(null);
  const wasFocusedInsideRef = useRef(false);
  const showFailed = download.status.phase === "failed" && !failureHidden;
  const downloading = download.status.phase === "downloading" ? download.status : null;
  const desktopDone =
    download.status.phase === "done" && download.status.desktop ? download.status : null;
  const isBrowserDone = download.status.phase === "done" && !download.status.desktop;
  const savedLocationText =
    desktopDone !== null
      ? cardSavedLocationText(formatMessage, attachment, desktopDone.fileName)
      : "";

  // 실패 줄이 타임라인 맨 아래 행에서 생기면 컴포저 뒤로 들어간다(캡처에서 실측:
  // 행이 자라도 목록은 따라 내려가지 않는다). 문장이 선 순간 그 줄만 보이는
  // 자리로 당긴다. `nearest` 라 이미 보이면 아무것도 움직이지 않고, behavior 를
  // 주지 않아 즉시 이동이다(움직임 연출 없음).
  useEffect(() => {
    if (openFailure !== null) openFailureRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [openFailure]);

  // 상태가 바뀌면 이전 행동 알림을 지우고, 새 실패가 오면 숨김 표시를 푼다.
  useEffect(() => {
    setActionNotice(null);
    if (download.status.phase === "failed") setFailureHidden(false);
  }, [download.status.phase]);

  // 상태 전환으로 포커스 있던 버튼이 언마운트됐을 때 초점이 <body>로 떨어지지 않게 카드 안으로 되돌린다.
  // `useLayoutEffect`로 페인트·`rowFocus.ts` MutationObserver보다 먼저 옮기고, 스크롤은 당기지 않는다.
  useLayoutEffect(() => {
    if (!wasFocusedInsideRef.current) return;
    const card = cardRef.current;
    if (card === null || card.contains(document.activeElement)) return;
    if (showFailed && retryRef.current !== null) {
      retryRef.current.focus({ preventScroll: true });
      return;
    }
    if (downloading !== null) {
      const busyButton = card.querySelector<HTMLElement>('[data-testid="attachment-download"]');
      if (busyButton !== null) {
        busyButton.focus({ preventScroll: true });
        return;
      }
    }
    card.focus({ preventScroll: true });
  }, [download.status.phase, showFailed, downloading]);

  // 한 카드에 실패 문장은 하나다 (design-review M1): 어느 행동을 새로 시작하든
  // 앞 행동의 실패는 지운다. 빨간 두 줄이 서로 다른 과거를 말하지 않게.
  const clearOnDownloadStart = () => {
    setOpenFailure(null);
    setActionNotice(null);
    setFailureHidden(false);
  };
  const clearOnPdfStart = () => {
    setOpenFailure(null);
    setActionNotice(null);
    if (download.status.phase === "failed") setFailureHidden(true);
  };
  const runDesktopAction = async (action: "open" | "reveal") => {
    setOpenFailure(null);
    setActionNotice(null);
    const result = action === "open" ? await download.open() : await download.reveal();
    if (result === "missing") {
      announce(formatMessage("downloads.announcement.missing", { name: label }));
      return;
    }
    const notice = cardActionNoticeText(formatMessage, action, result);
    if (notice !== null) {
      setActionNotice(notice);
      announce(notice);
    }
  };
  const handleRetry = () => {
    clearOnDownloadStart();
    void download.retry().catch(() => undefined);
  };

  const metaText =
    label === formatMessage(genericAttachmentNameKey(attachment.mime))
      ? formatBytes(attachment.sizeBytes)
      : formatMessage("attachments.meta.kindSize", {
          kind: formatMessage(mimeLabelKey(attachment.mime)),
          size: formatBytes(attachment.sizeBytes),
        });

  // 실패 상태(재시도 가능은 아래 「다시 받기」 단추가 맡고, 불가 사유는 다시 받아도 같다)에서는 위쪽 내려받기 아이콘을 숨긴다.
  const showTopDownloadButton = downloading !== null || (revealed && !showFailed);

  const card = (
    <div
      ref={cardRef}
      data-testid="attachment-card"
      data-download-phase={download.status.phase}
      data-revealed={revealed ? "" : undefined}
      // 키보드 진입점: 카드가 포커스를 받으면(`:focus-visible`) 행동이 서고 Tab 이 그
      // 안으로 이어진다. 카드에 포커스할 것이 없으면 호버 없는 사람은 미리보기·
      // 내려받기에 닿지 못한다(design-review B1). 행 로빙 그룹에도 합류한다.
      tabIndex={0}
      role="group"
      aria-label={label}
      data-row-action=""
      // 폭은 고정이다(`w-pane`). 앞 판은 내용 폭(`w-fit`)이라 이름이 짧으면 카드가
      // 줄고, 행동 줄을 이름 위에 얹으면 이름 끝을 가리고 위 가장자리에 걸치면 앞
      // 줄 글자를 가렸다(캡처에서 둘 다 실측). 고정 폭 + 고정 크기의 행동 자리가
      // 호버가 아무것도 움직이지 않는 유일한 배치다.
      className={corners === null ? cn(
        "relative flex w-pane max-w-full flex-col rounded-lg border bg-surface-raised px-3 py-2 focus-visible:focus-ring",
        showFailed ? "border-danger" : "border-line"
      ) : cn(...BUBBLE_FILE_CLASS, showFailed ? "border-danger" : "border-transparent")}
      {...handlers}
      onFocusCapture={() => {
        wasFocusedInsideRef.current = true;
      }}
      onBlurCapture={(event) => {
        if (
          event.relatedTarget !== null &&
          event.currentTarget.contains(event.relatedTarget as Node)
        ) {
          return;
        }
        // React 언마운트로 사라진 단추의 blur만 유지하고, 빈 곳 클릭 · 창 이탈 · 바깥 이동은 초점 이탈로 본다.
        if (event.target instanceof Node && !event.target.isConnected) return;
        wasFocusedInsideRef.current = false;
      }}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-control shrink-0 items-center justify-center rounded-md bg-surface-hover">
          <Icon aria-hidden="true" className="size-4 text-ink-muted" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="min-w-0 truncate text-body text-ink" title={label}>
            {label}
          </span>
          <span
            className={cn(
              "flex min-w-0 items-center gap-1 text-meta",
              isBrowserDone ? "text-ok" : "text-ink-muted"
            )}
            data-testid="attachment-meta"
          >
            {downloading !== null ? (
              <span
                data-numeric={downloading.percent !== null ? "" : undefined}
                data-testid="attachment-download-progress-label"
                className="min-w-0 truncate"
              >
                {cardDownloadProgressText(formatMessage, downloading)}
              </span>
            ) : isBrowserDone ? (
              <span
                data-testid="attachment-download-done"
                className="flex min-w-0 items-center gap-1"
              >
                <Check aria-hidden="true" className="size-3 shrink-0" />
                <span className="min-w-0 truncate">
                  {formatMessage(DOWNLOAD_COPY.downloaded)}
                </span>
              </span>
            ) : (
              <span className="min-w-0 truncate">{metaText}</span>
            )}
          </span>
        </span>
        {/* 행동 자리는 늘 같은 폭이다: 서 있지 않을 때는 같은 크기의 빈 상자가 자리를
            지킨다. 줄이 서고 접힐 때 이름 열이 움직이면 호버만으로 본문이 흔들린다. */}
        <span
          className="flex shrink-0 items-center gap-1"
          data-testid="attachment-card-actions"
          data-revealed={revealed ? "" : undefined}
        >
          {opensPdf &&
            (revealed ? (
              <AttachmentOpenPdfButton
                workspaceId={workspaceId}
                channelId={channelId}
                attachment={attachment}
                onStarted={clearOnPdfStart}
                onFailed={setOpenFailure}
              />
            ) : (
              <span aria-hidden="true" className="size-control shrink-0" />
            ))}
          {showTopDownloadButton ? (
            <AttachmentDownloadButton
              workspaceId={workspaceId}
              channelId={channelId}
              attachment={attachment}
              joinsMessageRow
              tooltipSide="row"
              onStarted={clearOnDownloadStart}
            />
          ) : (
            <span aria-hidden="true" className="size-control shrink-0" />
          )}
        </span>
      </div>
      {/* 받는 중(장면 ②): 카드 아래 가장자리에 절대 배치해 카드 높이 · 이웃 자리 이동 0px를 지킨다. */}
      {downloading !== null && (
        <span className="pointer-events-none absolute inset-x-4 bottom-0 block">
          <progress
            data-upload-progress
            data-testid="attachment-download-progress"
            className="block h-marker w-full"
            {...(downloading.ratio === null ? {} : { value: downloading.ratio, max: 1 })}
            aria-label={formatMessage("downloads.row.receiving", { title: label })}
          />
        </span>
      )}
      {/* 다 받음 · 맥 앱(장면 ③): 저장 위치 한 줄과 「열기」 · 「Finder에서 보기」. */}
      {desktopDone !== null && (
        <div
          data-testid="attachment-download-done"
          className="mt-2 flex flex-col gap-2 border-t border-line pt-2"
        >
          <p
            data-testid="attachment-download-location"
            className="flex min-w-0 items-center gap-1 text-meta text-ink-muted"
          >
            <Check aria-hidden="true" className="size-3 shrink-0 text-ok" />
            <span className="min-w-0 truncate" title={savedLocationText}>
              {savedLocationText}
            </span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {desktopDone.openable && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-row-action=""
                data-testid="attachment-download-open"
                aria-label={formatMessage("downloads.row.actionLabel", {
                  title: label,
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
              variant={desktopDone.openable ? "ghost" : "secondary"}
              size="sm"
              data-row-action=""
              data-testid="attachment-download-reveal"
              aria-label={formatMessage("downloads.row.actionLabel", {
                title: label,
                action: formatMessage(DOWNLOAD_COPY.reveal),
              })}
              onClick={() => void runDesktopAction("reveal")}
            >
              <FolderSearch aria-hidden="true" />
              {formatMessage(DOWNLOAD_COPY.reveal)}
            </Button>
          </div>
          {actionNotice !== null && (
            <p
              data-testid="attachment-download-action-notice"
              className="text-meta break-keep text-danger"
            >
              {actionNotice}
            </p>
          )}
        </div>
      )}
      {/* 실패(장면 ⑤): 까닭 한 줄과 「다시 받기」. */}
      {showFailed && download.status.phase === "failed" && (
        <div className="mt-2 flex flex-col items-start gap-2 border-t border-line pt-2">
          <p
            className="text-meta break-keep text-danger"
            data-testid="attachment-download-failed"
          >
            {downloadFailureCopy(formatMessage, download.status.failure)}
          </p>
          {download.status.retryable && (
            <Button
              ref={retryRef}
              type="button"
              variant="secondary"
              size="sm"
              data-row-action=""
              data-testid="attachment-download-retry"
              aria-label={formatMessage("downloads.row.actionLabel", {
                title: label,
                action: formatMessage(DOWNLOAD_COPY.retryDownload),
              })}
              onClick={handleRetry}
            >
              <RotateCw aria-hidden="true" />
              {formatMessage(DOWNLOAD_COPY.retryDownload)}
            </Button>
          )}
        </div>
      )}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="attachment-download-announcement"
      >
        {announcement}
      </span>
    </div>
  );
  if (!opensPdf) return card;
  return (
    <div className="flex min-w-0 flex-col">
      {card}
      {/* 열기 실패는 카드 **아래** 한 줄이다. 비어 있어도 서 있어서(높이 0)
          문장이 들어오는 순간 낭독된다. */}
      <p
        ref={openFailureRef}
        role="status"
        className={cn("max-w-pane-lg text-meta text-danger", openFailure !== null && "mt-1")}
        data-testid="attachment-open-failed"
      >
        {openFailure === null ? null : formatMessage(pdfOpenFailureKey(openFailure))}
      </p>
    </div>
  );
}

/**
 * 세팅 카드(#6244)를 고르는 데 쓰는 그 메시지의 사실. 쓴 이의 종류는 디렉터리가 아는 값 그대로다(모르면 `null` → 카드 0).
 */
export interface ThemeCardContext {
  authorKind: string | null;
  /** 메시지 종류(`Message.type`). 보통 대화 글(`text`)만 카드다 — 시스템 글 · 모르는 종류는 파일 줄. */
  messageType: string | null;
  /** 카드 머리 「○○ 님의 세팅」의 이름. */
  authorName: string;
  /** 보는 사람이 쓴 메시지(「내가 건넨 세팅」, 단추 없음). */
  mine: boolean;
  /** 그 채널이 파일 반출을 막는다(ADR-0231). 이 판에는 판정이 없어 늘 `false`다. */
  exportBlocked: boolean;
}

/**
 * 한 메시지의 첨부 전부. 없으면 아무것도 그리지 않는다.
 *
 * `muted` 는 아직 확정되지 않은 행(낙관적 echo)이라는 뜻이다. 바이트는 이미
 * 보관소에 있으므로 카드는 **진짜**이고, 그래서 seq 가 도착해도 이 자리에서
 * 자라거나 줄어들 것이 없다 — 그 동일함이 행이 튀지 않는 이유다.
 */
export function AttachmentList({
  channelId,
  attachments,
  muted,
  senderName,
  sentAtMs,
  pictureFrame,
  themeCard,
  bubble,
}: {
  /** 첨부는 채널에 속한다. 프록시 주소가 그 사실 위에 서 있다. */
  channelId: string;
  attachments: MessageAttachment[];
  muted?: boolean;
  /** 이미지 미리보기 위 왼쪽 칩에 쓰는 보낸 사람(#4751). 모르면 칩이 파일 이름을 대신 쓴다. */
  senderName?: string;
  /** 같은 칩의 보낸 시각. 서버 시각이 아직 없는 echo 행은 넘기지 않는다. */
  sentAtMs?: number;
  /**
   * 한 장 그림을 고정 틀에 세운다(#5375): 도우미가 Hermes에 맡겨 받은 그림처럼 가로세로 요약이 없는 그림이 늦게 떠도
   * 줄 높이가 바뀌지 않게. 판정은 행이 서버 소유 칩 칸으로 한다(`teamAiDelegatedAnswerOf`).
   */
  pictureFrame?: boolean;
  /** 세팅 파일 첨부를 카드로 그릴 때의 그 메시지 사실(#6244). 없으면 세팅 파일도 파일 줄이다. */
  themeCard?: ThemeCardContext;
  /** 말풍선 꼴의 첨부 덩어리(A-1 ~ A-4). 없으면 줄 꼴 그대로다. */
  bubble?: AttachmentBubble;
}) {
  // 워크스페이스는 셸이 이미 알고 있다. 타임라인 전체에 프롭으로 흘려보내는 대신
  // 여기서 읽는다 — `Composer` 가 같은 값을 같은 방법으로 읽는다.
  const { workspaceId } = useSession();
  const offline = useOffline();
  const [lightbox, setLightbox] = useState<{
    attachmentId: string;
  } | null>(null);
  // 닫힘 state를 먼저 반영해도 opener 자체는 남아 있어야 Radix의 closeAutoFocus가
  // WebKit에서도 원래 미리보기 버튼으로 돌아간다(dialog.tsx의 명시 opener 계약).
  const sources = useRef(new Map<string, HTMLImageElement>());
  const lightboxOpener = useRef<HTMLButtonElement | null>(null);
  // 마지막 클릭이 키보드(Enter·Space)에서 왔는가: 그런 클릭은 `detail`이 0이고 마우스는 1 이상이다(Chromium·WebKit 실측). 라이트박스가
  // 첫 초점(닫기)에 링을 세울지 가르는 데 쓴다(#5275 H1). 캡처 단계에서 적어 두면 아래 열기 단추의 onClick보다 먼저다.
  const lightboxByKeyboard = useRef(false);
  const images = lightboxAttachments(attachments);
  const files = attachments.filter((attachment) => !showsInlinePreview(attachment));
  // 카드 후보(사람이 쓴 글 · 세팅 파일 이름 · 메타데이터 크기 · 처음 넷)만 바이트를 받는다. 나머지는 지금과 같은 파일 줄이다.
  const cardIds = themeCard === undefined ? null : themeFileCardIds(files, themeCard.authorKind, themeCard.messageType);
  // 덩어리 차례는 글 → 사진(한 장 · 격자) → 파일 칸이다(A-4). 사진 한 장의 표시 높이는 그 칸이 안다.
  const blocksFor = bubble === undefined ? null : (photoHeight?: number) => attachmentLayout({
    mine: bubble.mine, cornerPosition: bubble.position, photoCount: images.length, photoHeight,
    tileSizes: BUBBLE_TILES, cards: files.map(() => "file" as const), hasText: bubble.hasText,
  });
  const blocks = blocksFor?.() ?? null;
  const photoAt = bubble?.hasText ? 1 : 0;
  const cardAt = photoAt + (images.length > 0 ? 1 : 0);
  if (attachments.length === 0) return null;
  return (
    <>
      <ul
        className={cn(blocks === null ? "mt-1 flex flex-col gap-1" : "bubble-att-list", muted && "opacity-70")}
        data-testid="attachment-list"
        data-after-text={bubble?.hasText ? "" : undefined}
        onClickCapture={(event) => {
          lightboxByKeyboard.current = event.detail === 0;
        }}
      >
        {images.length > 0 && (
          <li className="min-w-0" {...WARM_LIGHTBOX}>
            <ImageGroup
              workspaceId={workspaceId}
              channelId={channelId}
              images={images}
              pictureFrame={pictureFrame}
              lightboxAttachmentId={lightbox?.attachmentId ?? null}
              {...(blocksFor === null || blocks === null ? {} : { bubble: { photo: (height: number | undefined) => blocksFor(height)[photoAt].corners, grid: blocks[photoAt].grid } })}
              registerSource={(id, node) => {
                if (node) sources.current.set(id, node);
                else sources.current.delete(id);
              }}
              onOpen={(attachmentId, opener) => {
                lightboxOpener.current = opener;
                setLightbox({ attachmentId });
              }}
            />
          </li>
        )}
        {files.map((attachment, index) => {
          const fileRow = (
            <FileCard
              workspaceId={workspaceId}
              channelId={channelId}
              attachment={attachment}
              corners={blocks?.[cardAt + index].corners ?? null}
            />
          );
          return (
            <li key={attachment.id} className="min-w-0">
              {themeCard !== undefined && cardIds?.has(attachment.id) ? (
                <ThemeFileCard
                  workspaceId={workspaceId}
                  channelId={channelId}
                  attachment={attachment}
                  authorName={themeCard.authorName}
                  sentAtMs={sentAtMs}
                  mine={themeCard.mine}
                  exportBlocked={themeCard.exportBlocked}
                  fallback={fileRow}
                />
              ) : (
                fileRow
              )}
            </li>
          );
        })}
      </ul>
      <ImageLightbox
        open={lightbox !== null}
        workspaceId={workspaceId}
        channelId={channelId}
        images={images}
        selectedId={lightbox?.attachmentId ?? null}
        opener={lightboxOpener.current}
        openedByKeyboard={lightboxByKeyboard.current}
        source={id => sources.current.get(id) ?? null}
        offline={offline}
        senderName={senderName ?? null}
        sentAtMs={sentAtMs ?? null}
        onSelect={(attachmentId) =>
          setLightbox((current) =>
            current === null ? null : { ...current, attachmentId }
          )
        }
        onOpenChange={(open) => {
          if (!open) setLightbox(null);
        }}
      />
    </>
  );
}
