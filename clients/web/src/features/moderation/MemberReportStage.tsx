import { useState } from "react";
import { reportScene, type ReportOutcome } from "@momo/core/features/moderation/report";
import type { RosterMember } from "@momo/core/lib/api";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ReportFields } from "./ReportForm";
import { useReport, useSendingFlag } from "./useReport";

/** 사람 신고: 프로필 창 안의 단계 (ADR-0241 D11). 글 신고와 속이 같고, 단추만 창의 발에 선다. 이름과 사진을 신고하는 것이라 화면에서 가려지는 글은 없다. */
export function MemberReportStage({ member, sending, onCancel, onDone }: {
  member: RosterMember;
  sending: { current: boolean };
  onCancel: () => void;
  onDone: (outcome: ReportOutcome) => void;
}) {
  const t = useFormatMessage();
  const [target] = useState({ kind: "member" as const, id: member.id });
  const report = useReport(target, onDone);
  useSendingFlag(sending, report.sending);
  return (
    <ConfirmStage
      testId="member-report-stage"
      title={t("moderation.report.action")}
      confirmLabel={t("moderation.report.action")}
      busyLabel={t("moderation.report.sending")}
      cancelLabel={t("common.action.cancel")}
      busy={report.sending}
      lockedReason={report.ready ? undefined : t(report.asking ? "moderation.report.checking" : "moderation.report.reasons")}
      lockedReasonSrOnly
      onCancel={onCancel}
      onConfirm={report.send}
    >
      <div className="flex flex-col gap-3">
        <ReportFields report={report} scene={reportScene("member", member)} />
      </div>
    </ConfirmStage>
  );
}
