import { Check, Download, Loader2 } from "lucide-react";
import { cn } from "@/design/lib/cn";
import {
  useAttachmentDownload,
  type DownloadableAttachment,
} from "@/features/attachments/attachmentDownloadStore";
import {
  cardDownloadProgressText,
  DOWNLOAD_COPY,
} from "@/features/downloads/downloadsCopy";
import {
  ATTACH_COPY,
  attachmentDisplayName,
} from "@momo/core/features/attachments/model";
import { Tooltip } from "@/design/ui/tooltip";
import { useRowTipSide } from "@/features/timeline/rowTipSide";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 타임라인 카드 · 사진 미리보기 · 라이트박스가 같은 내려받기 상태(`useAttachmentDownload`)를 쓴다.
// 바쁜 동안에도 버튼을 비활성화하지 않는 이유는 AttachmentList의 기존 계약 그대로다:
// 비활성은 「할 수 없음」이고, 이 상태는 「하고 있음」이다(비활성화는 포커스를 <body>로 던진다).
export function AttachmentDownloadButton({
  workspaceId,
  channelId,
  attachment,
  joinsMessageRow = false,
  busy: controlledBusy,
  tapTarget = false,
  showDoneIcon = false,
  tooltipSide = "bottom",
  className,
  onBusyChange,
  onStarted,
  onFailed,
}: {
  workspaceId: string;
  channelId: string;
  attachment: DownloadableAttachment & { mime: string };
  /** 메시지 행의 단일 로빙 포커스 그룹에 들어가는 카드 버튼인가. */
  joinsMessageRow?: boolean;
  /** 외부에서 바쁨 상태를 강제 덮어쓸 때만 사용한다. 기본은 공용 내려받기 스토어 상태다. */
  busy?: boolean;
  /** 좁은 화면에서도 독립 조작점인 경우 44px 터치 타깃을 보장한다. */
  tapTarget?: boolean;
  /** 완료 상태에서 체크 아이콘을 보인다(라이트박스 위쪽 원형 단추). */
  showDoneIcon?: boolean;
  /**
   * 툴팁 방향. 아래에 알약 높이만큼의 자리가 없는 자리는 위로 돌린다(#5965). `row`는 대화 줄의 파일 카드: 열릴 때 단추 자리로
   * 가른다 — 스크롤 칸 맨 위 띠에 걸리면 아래, 그 밖은 위(#5980, `rowTipSide.ts`).
   */
  tooltipSide?: "top" | "bottom" | "row";
  /** 이 버튼이 선 표면이 모양을 바꿀 때(라이트박스의 둥근 유리 버튼). 기본 모양 뒤에 합쳐지므로 같은 축은 이쪽이 이긴다. */
  className?: string;
  onBusyChange?: (busy: boolean) => void;
  onStarted?: () => void;
  onFailed?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const download = useAttachmentDownload(workspaceId, channelId, attachment);
  const busy = controlledBusy ?? download.status.phase === "downloading";
  const done = download.status.phase === "done";
  const tip = useRowTipSide();
  const byRow = tooltipSide === "row";

  const tooltipLabel =
    download.status.phase === "downloading"
      ? cardDownloadProgressText(formatMessage, download.status)
      : busy
        ? formatMessage(ATTACH_COPY.downloading)
        : done
          ? formatMessage(DOWNLOAD_COPY.redownload)
          : formatMessage(ATTACH_COPY.download);

  const displayName = attachmentDisplayName(formatMessage, attachment);
  const ariaLabel = done
    ? formatMessage("downloads.row.actionLabel", {
        title: displayName,
        action: formatMessage(DOWNLOAD_COPY.redownload),
      })
    : formatMessage("attachments.action.downloadNamed", {
        name: displayName,
      });

  return (
    <Tooltip label={tooltipLabel} side={byRow ? tip.side : tooltipSide}>
      <button
        type="button"
        aria-busy={busy || undefined}
        onPointerEnter={byRow ? tip.probe : undefined}
        onFocus={byRow ? tip.probe : undefined}
        onClick={() => {
          // 두 번 누르면 두 번 받는다. 막는 대신 같은 요청을 다시 보내지 않게만
          // 한다. 비활성화는 포커스를 <body>로 던지고 돌려주지 않는다.
          if (busy) return;
          onStarted?.();
          onBusyChange?.(true);
          void download
            .start()
            .catch(() => onFailed?.())
            .finally(() => onBusyChange?.(false));
        }}
        aria-label={ariaLabel}
        data-testid="attachment-download"
        data-busy={busy ? "" : undefined}
        data-download-phase={download.status.phase}
        data-row-action={joinsMessageRow ? "" : undefined}
        className={cn(
          tapTarget ? "tap-target" : "touch-target",
          "flex size-control shrink-0 items-center justify-center rounded-sm text-ink-muted",
          "press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring",
          className
        )}
      >
        {busy ? (
          <Loader2 aria-hidden="true" className="size-4 spinner-busy" />
        ) : done && showDoneIcon ? (
          <Check aria-hidden="true" className="size-4" />
        ) : (
          <Download aria-hidden="true" className="size-4" />
        )}
      </button>
    </Tooltip>
  );
}
