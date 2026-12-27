import { Fragment, useId, useRef, type ReactNode } from "react";
import { Check, ExternalLink, Mail } from "lucide-react";
import {
  REPORT_NOTE_MAX,
  REPORT_REASONS,
  REPORT_REASON_KEYS,
  REPORT_REFUSAL_KEYS,
  reportNotice,
  type ReportOutcome,
  type ReportRefusal,
  type ReportScene,
  type ReportTargetKind,
} from "@momo/core/features/moderation/report";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { RadioTile } from "@/design/ui/radio-tile";
import { GithubExternalLink } from "@/features/github/GithubExternalLink";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { isDesktop } from "@/lib/tauri";
import type { Report } from "./useReport";
import "./report.css";

// 신고 한 장의 속(ADR-0241 D11, 시안 「신고와 차단」 물음 1의 B). 사유 여섯 → 「기타」의 한 줄 → 누가 무엇을 보는지 한 줄. 「신고하기」 단추는 부르는
// 쪽의 것이다: 글은 한 장의 맨 아래, 사람은 프로필 창의 발.

const NOTICE = "report-notice text-ink-muted";

/**
 * 한 줄에 다 안 들어가면 뒤의 문장이 통째로 내려간다(시안). 첫 문장은 묶지 않는다: 한 줄을 조금 넘는 언어(영어)에서 줄이 하나 는다. 나눌
 * 뿐이고 글자는 하나도 버리지 않는다: 이름에 점이 있을 수 있다.
 */
export function Sentences({ children }: { children: string }) {
  return children.match(/.+?(?:。|\.\s+|$)/gs)?.map((part, index) => {
    const text = part.trimEnd();
    return (
      <Fragment key={index}>
        <span className={cn(index > 0 && "inline-block")}>{text}</span>
        {part.slice(text.length)}
      </Fragment>
    );
  });
}

export function ReportFields({ report, scene }: { report: Report; scene: ReportScene }) {
  const t = useFormatMessage();
  const name = useId();
  // 손으로 「기타」를 골랐을 때만 칸으로 초점을 옮긴다. 화살표로 사유를 옮겨 다니는 중이면 초점을 빼앗지 않는다.
  const byHand = useRef(false);
  return (
    <>
      <div
        role="radiogroup"
        aria-label={t("moderation.report.reasons")}
        className="report-reasons"
        onPointerDown={() => (byHand.current = true)}
        onKeyDown={() => (byHand.current = false)}
      >
        {REPORT_REASONS.map((reason) => (
          <RadioTile
            key={reason}
            name={name}
            value={reason}
            checked={report.reason === reason}
            disabled={report.sending}
            onSelect={() => report.pick(reason)}
            inputTestId={`report-reason-${reason}`}
            className="report-reason has-[:focus-visible]:focus-ring"
          >
            {t(REPORT_REASON_KEYS[reason])}
          </RadioTile>
        ))}
      </div>
      {report.noteOpen && (
        <Input
          autoFocus={byHand.current}
          value={report.note}
          onChange={(event) => report.setNote(event.target.value)}
          maxLength={REPORT_NOTE_MAX}
          disabled={report.sending}
          placeholder={t("moderation.report.note")}
          aria-label={t("moderation.report.note")}
          autoComplete="off"
          data-testid="report-note"
        />
      )}
      <ReportNotice report={report} scene={scene} />
    </>
  );
}

/** 보내기 전의 한 줄. 답이 오기 전에는 「확인하고 있어요」, 못 물었으면 「다시 시도」뿐이다. */
function ReportNotice({ report, scene }: { report: Report; scene: ReportScene }) {
  const t = useFormatMessage();
  const { nameHidden, refusal } = report;
  if (nameHidden === undefined && refusal === "retry") {
    return (
      <Button type="button" variant="secondary" size="sm" className="self-start" onClick={() => report.ask()} data-testid="report-ask-again">
        {t("common.action.retry")}
      </Button>
    );
  }
  const notice = nameHidden === undefined ? null : reportNotice(scene, nameHidden);
  return (
    <>
      {(notice !== null || refusal === null) && (
        <p className={NOTICE} aria-live="polite" data-testid="report-notice">
          <Sentences>{notice === null ? t("moderation.report.checking") : t(notice.key, notice.values as never)}</Sentences>
        </p>
      )}
      {refusal !== null && (
        <p role="alert" className="report-notice text-danger" data-testid="report-refusal">
          <Sentences>{refusalLine(t, refusal, scene.target)}</Sentences>
        </p>
      )}
    </>
  );
}

const refusalLine = (t: ReturnType<typeof useFormatMessage>, refusal: ReportRefusal, target: ReportTargetKind): string =>
  refusal === "gone" || refusal === "yours" ? t(REPORT_REFUSAL_KEYS[refusal], { target }) : t(REPORT_REFUSAL_KEYS[refusal]);

/** 보낸 뒤 (D11). 볼 사람이 없었으면 그렇게 말하고 문의처를 준다. */
export function ReportResult({ outcome, target, className }: { outcome: ReportOutcome; target: ReportTargetKind; className?: string }) {
  const t = useFormatMessage();
  const { sent } = outcome;
  const lines = sent
    ? [outcome.nameHidden && t("moderation.report.nameHidden"), outcome.noteDropped && t("moderation.report.noteDropped")]
    : [t("moderation.report.nobody", { target })];
  return (
    <div className={cn("flex min-w-0 flex-col gap-3", className)} data-testid="report-result" data-sent={sent ? "" : undefined}>
      <div className="flex min-w-0 items-center gap-3">
        <span aria-hidden="true" className={cn("report-mark", sent ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn")}>
          {sent ? <Check /> : <Mail />}
        </span>
        <div role="status" className="min-w-0">
          <p className="text-label font-bold text-ink">{t(sent ? "moderation.report.sent" : "moderation.report.notSent")}</p>
          {lines.map((line) => line && <p key={line} className={NOTICE}><Sentences>{line}</Sentences></p>)}
        </div>
      </div>
      {!sent && <OperatorContact url={outcome.operatorContactUrl} />}
    </div>
  );
}

/** 서버를 둔 사람이 적은 문의처. 맥 앱은 `https`만 밖에서 열 수 있어서(`opener.rs`), 메일이면 눌리지 않는 단추 대신 주소를 보인다. */
export function OperatorContact({ url, variant, className = "report-wide" }: { url: string | undefined; variant?: "secondary"; className?: string }): ReactNode {
  const t = useFormatMessage();
  const web = url !== undefined && /^https:/i.test(url);
  if (url === undefined || (!web && isDesktop())) {
    return (
      <p className={cn(NOTICE, "select-text break-all")} data-testid="report-contact">
        {url === undefined ? t("moderation.report.noContact") : url.replace(/^mailto:/i, "")}
      </p>
    );
  }
  return (
    <Button asChild size="sm" variant={variant} className={className}>
      <GithubExternalLink href={url} data-testid="report-contact">
        {t("moderation.report.contact")}
        <ExternalLink aria-hidden="true" />
      </GithubExternalLink>
    </Button>
  );
}
