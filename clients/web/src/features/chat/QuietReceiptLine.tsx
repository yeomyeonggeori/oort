import { useEffect, useState } from "react";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { clearQuietReceipt, useQuietReceipt } from "./quietReceiptStore";

/** 폰 홈의 같은 줄(`HomeToast`)과 같은 길이다. */
const STAY_MS = 5_000;

/** 「내일 오전 9:00까지 조용해요 · 되돌리기」. 한 번에 한 줄이고, 가리키거나 초점이 있는 동안은 사라지지 않는다. */
export function QuietReceiptLine() {
  const receipt = useQuietReceipt();
  const formatMessage = useFormatMessage();
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (receipt === null || held) return;
    const timer = window.setTimeout(clearQuietReceipt, STAY_MS);
    return () => window.clearTimeout(timer);
  }, [receipt, held]);
  // 공간을 옮기거나 로그아웃하면 셸이 내려간다. 남의 대화 이야기를 들고 가지 않는다.
  useEffect(() => clearQuietReceipt, []);
  const undo = receipt?.undo;
  return (
    <div className="quiet-receipt-slot" role="status">
      {receipt !== null && (
        <div
          key={receipt.id}
          className="quiet-receipt"
          data-testid="quiet-receipt"
          onPointerEnter={() => setHeld(true)}
          onPointerLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
        >
          <span className="min-w-0 truncate font-medium">{receipt.text}</span>
          {undo !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-ink-muted"
              data-testid="quiet-receipt-undo"
              onClick={() => {
                setHeld(false);
                clearQuietReceipt();
                undo();
              }}
            >
              {formatMessage("channels.quiet.undo")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
