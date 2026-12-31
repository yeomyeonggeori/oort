import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useId } from "react";
import { Pencil, RotateCw, X } from "lucide-react";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 보내지 못한 메시지 곁의 아이콘 둘 (#5210, owner 2026-11-03 · 자리는 #6852 보내기 시안 3판): 다시 보내기(거절된 글은 연필 「입력창으로」) ·
// 빨간 X(지우기). 글자 단추가 아니라 아이콘이고, 이름과 이유는 풍선(눈) · 낭독이 읽는다 — 줄에는 이유 글이 없다.
//
// 시험 id(`pending-resend` · `pending-pencil` · `pending-discard`)는 고정이다.
//
// 지우기가 확인 없이 한 번에 지워지는 것은 스킬 §6 「파괴는 확인」의 예외가 아니라 적용 밖이다: 지우는 것은 서버에 행이 없는 이 기기의
// 대기분 하나뿐이고 서버에서는 아무것도 사라지지 않는다(판정은 코어 줄, 날아가는 중인 글은 지우지 않는다). 한 번 누르기는 owner 결정
// (2026-11-03)이다. 여러 글의 「모두 지우기」만 확인을 한 번 받는다(#6852 W-9 ②).
//
// 위계(디자인 시스템 §3.1): 파괴인 X 만 `text-danger`, 다시 보내기 · 연필은 `text-ink-muted`다.
//
// 크기: 눈에 보이는 글리프는 16, 누르는 면은 넓은 창 24(`size-6`), 600px 미만에서는 `tap-target`이 44로 키운다. 아이콘은 면의 한가운데다.
// 면 사이 · 글과의 간격은 `tokens.css`의 `[data-send-actions]`가 정한다(글 끝 ↔ 아이콘 16, 아이콘 사이 28).
// 클래스는 `className` 속성 값으로만 적는다: 직접 문구 장부(`direct-copy.mjs`)가 `cn()` 인자·상수 문자열의 클래스 목록을 영어 문구로 센다.
// =============================================================================

export function SendFailureActions({
  reason,
  onResend,
  onPencil,
  pencilBlocked = false,
  onDiscard,
  discardBlocked,
  resending = false,
}: {
  /** 왜 보내지 못했나 — 완결된 한 문장(사전 문구). 아이콘에 올리거나 초점이 가면 이름과 함께 풍선에 서고, 낭독은 설명으로 읽는다. */
  reason: string;
  /** 없으면 다시 보내기 아이콘을 그리지 않는다. */
  onResend?: () => void;
  /** 거절된 글: 다시 보내기 자리에 연필(입력창으로)이 선다. 주면 `onResend`보다 먼저다. */
  onPencil?: () => void;
  /** 입력창에 쓰던 글이 있어 연필이 흐리게 막힌다(덮지 않는다). 풍선이 그 까닭을 말한다. */
  pencilBlocked?: boolean;
  /** 없으면 X 를 그리지 않는다. */
  onDiscard?: () => void;
  /**
   * 지금은 지울 수 없는 까닭(#6920 — 다른 창이 이 글을 보내는 중). 주면 X 가 꺼진 모양이고(눌러도 부르지 않는다) 풍선 · 낭독이 이 까닭을
   * 읽는다. 연필의 막힘과 같은 꼴이다.
   */
  discardBlocked?: string;
  /** 다시 보내는 요청이 도는 동안 두 번 누르지 못하게 한다. */
  resending?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const reasonId = useId();
  const blockedId = useId();
  if (!onResend && !onPencil && !onDiscard) return null;
  const resendLabel = formatMessage(CONNECTION_KEYS.resend);
  const pencilLabel = formatMessage("timeline.send.toComposer");
  const discardLabel = formatMessage("timeline.send.discard");
  const tip = (action: string) => formatMessage("timeline.send.reasonAndAction", { reason, action });
  return (
    <span data-send-actions="" data-testid="pending-actions">
      <span id={reasonId} hidden>
        {reason}
      </span>
      {discardBlocked !== undefined && (
        <span id={blockedId} hidden>
          {discardBlocked}
        </span>
      )}
      {(onPencil || onResend) && (
        // 다시 보내기와 연필은 같은 자리 · 같은 면의 한 단추다(거절된 글은 연필). 이름 · 풍선 · 막힘만 갈린다.
        <Tooltip
          label={
            onPencil ? (pencilBlocked ? formatMessage("timeline.send.toComposerBlocked") : tip(pencilLabel)) : tip(resendLabel)
          }
        >
          <button
            type="button"
            disabled={onPencil ? undefined : resending}
            aria-label={onPencil ? pencilLabel : resendLabel}
            aria-describedby={reasonId}
            aria-disabled={onPencil && pencilBlocked ? true : undefined}
            data-testid={onPencil ? "pending-pencil" : "pending-resend"}
            onClick={() => {
              if (onPencil) {
                if (!pencilBlocked) onPencil();
                return;
              }
              onResend?.();
            }}
            className="tap-target inline-flex size-6 shrink-0 items-center justify-center rounded-full text-ink-muted press-instant-fill hover:bg-surface-pressed hover:text-ink focus-visible:focus-ring disabled:opacity-50 aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
          >
            {onPencil ? (
              <Pencil aria-hidden="true" className="size-4" />
            ) : (
              <RotateCw aria-hidden="true" className="size-4" />
            )}
          </button>
        </Tooltip>
      )}
      {onDiscard && (
        <Tooltip label={discardBlocked ?? tip(discardLabel)}>
          <button
            type="button"
            aria-label={discardLabel}
            aria-describedby={discardBlocked === undefined ? reasonId : `${reasonId} ${blockedId}`}
            aria-disabled={discardBlocked === undefined ? undefined : true}
            data-testid="pending-discard"
            onClick={() => {
              if (discardBlocked === undefined) onDiscard?.();
            }}
            className="tap-target inline-flex size-6 shrink-0 items-center justify-center rounded-full text-danger press-instant-fill hover:bg-surface-pressed focus-visible:focus-ring aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </Tooltip>
      )}
    </span>
  );
}
