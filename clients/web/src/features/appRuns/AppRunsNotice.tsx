import { useEffect, useId, useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/design/ui/button";
import { useRestartAsked } from "@/features/updates/store";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { markAppRunsTold, setAppRunsOn } from "./appRuns";
import { useAppRunsStep, useAppRunsSwitch } from "./useAppRuns";

/** 「보내지 않을게요」가 서 있는 시간(시안 A). 폰과 같다. */
const RECEIPT_MS = 1_600;

/**
 * 대화 머리 바로 아래의 「앱이 꺼진 횟수를 보내요」 (#8174, 확정 시안 crash-notice A · ADR-0238 증보 2). 답하기 전에는 사라지지 않고, 답하기
 * 전에는 아무것도 보내지 않는다. 「다시 시작할까요?」가 떠 있으면 그것이 닫힌 뒤에 선다.
 *
 * 서 있지 않을 때는 DOM에 아무것도 남기지 않는다: 머리와 대화가 바로 이웃이어야 대화가 머리 뒤로 지나간다(`talk-bleed`).
 */
export function AppRunsNotice(props: Props) {
  return useAppRunsSwitch().counts ? <Notice {...props} /> : null;
}

interface Props {
  workspaceId: string;
  /** 대화가 그려졌고, 첫 대화의 환영이 화면을 쥐고 있지 않다. 한번 선 뒤에는 보지 않는다. */
  ready: boolean;
  /** 누른 단추가 사라진다. 초점이 갈 곳은 부르는 쪽이 안다. */
  onAnswered: () => void;
}

function Notice({ workspaceId, ready, onAnswered }: Props) {
  const formatMessage = useFormatMessage();
  const titleId = useId();
  const due = useAppRunsStep(workspaceId).step === "tell";
  const turn = !useRestartAsked() && ready;
  const [shown, setShown] = useState<"ask" | "off" | null>(null);
  const [closing, setClosing] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (shown === null && due && turn) setShown("ask");
    if (shown === "ask" && !due) setClosing(true);
  }, [shown, due, turn]);
  useEffect(() => {
    if (shown !== "off") return;
    const timer = window.setTimeout(() => setClosing(true), RECEIPT_MS);
    return () => window.clearTimeout(timer);
  }, [shown]);

  if (shown === null) return null;

  // 답은 끈 뒤에 적는다. 셸이 끄기를 적지 못했는데 답만 남으면, 켜진 채로 나가기 시작한다. 그때는 카드로 돌아와 못 껐다고 말한다(#8126).
  const turnOff = () => {
    setFailed(false);
    setShown("off");
    onAnswered();
    setAppRunsOn(false).then(markAppRunsTold, () => {
      setShown("ask");
      setFailed(true);
    });
  };
  const accept = () => {
    markAppRunsTold();
    onAnswered();
  };

  return (
    <section
      aria-labelledby={titleId}
      aria-live="polite"
      className="head-notice"
      data-closing={closing ? "" : undefined}
      data-testid="app-runs-notice"
      onAnimationEnd={(event) => {
        if (!closing || event.target !== event.currentTarget) return;
        setShown(null);
        setClosing(false);
      }}
    >
      <div className="head-notice-clip">
        {shown === "off" && (
          <p
            className="flex items-center gap-2 py-3 pl-6 pr-4 text-body font-semibold text-ink"
            data-testid="app-runs-off-done"
          >
            <span className="flex h-control items-center">
              <Check className="size-4 text-ok" aria-hidden="true" />
            </span>
            {formatMessage("appRuns.notice.offDone")}
          </p>
        )}
        {/* 빼지 않고 숨긴다. 비는 순간이 있으면 대화가 밀린다(`tokens.css` 의 `head-notice`). */}
        <div className="head-notice-row py-3 pl-6 pr-4" hidden={shown === "off"}>
          <div className="flex min-w-0 flex-col gap-px">
            <p id={titleId} className="break-keep text-body font-semibold text-ink">
              {formatMessage("appRuns.notice.title")}
            </p>
            <p className="break-keep text-meta text-ink-muted">
              {formatMessage("appRuns.notice.who")} {formatMessage("appRuns.notice.not")}
            </p>
            {failed && <p role="alert" className="break-keep text-meta text-danger" data-testid="app-runs-off-failed">{formatMessage("appRuns.setting.offFailed")}</p>}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={turnOff} data-testid="app-runs-off">
              {formatMessage("appRuns.notice.off")}
            </Button>
            <Button size="sm" onClick={accept} data-testid="app-runs-ok">
              {formatMessage("appRuns.notice.ok")}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
