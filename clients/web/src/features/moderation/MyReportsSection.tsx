import { Flag, SmilePlus, UserRound } from "lucide-react";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { agoWords } from "@momo/core/features/moderation/desk";
import { fetchMyReports, myReportsKey } from "@momo/core/features/moderation/mine";
import { myReportStateKey, myReports, type MyReport } from "@momo/core/features/moderation/myReports";
import { useSession } from "@/app/session";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { Skeleton } from "@/features/common/States";
import { SettingsRow } from "@/features/settings/shell/SettingsRow";
import { SettingsSection } from "@/features/settings/shell/SettingsSection";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { OperatorContact } from "./ReportForm";

// 설정 › 내가 한 신고 (ADR-0241 D5 · D11). 무엇을 · 언제 신고했고 지금 어떤지만 말한다. 무엇을 했는지는 서버가 알려 주지 않고, 신고한 글의 말도 여기서
// 다시 보이지 않는다. 볼 사람이 없었거나 하루가 지나도 안 끝난 것에는 서버를 둔 사람의 문의처가 함께 선다.

const TONES: Record<string, StatusChipTone | undefined> = { handled: "ok", no_viewer: "warn" };
const ICONS = { member: UserRound, expression: SmilePlus };

export function MyReportsSection() {
  const { workspaceId, session } = useSession();
  const { formatMessage: t } = useLocaleService();
  const query = useGuardedCachedQuery({
    queryKey: myReportsKey(workspaceId, session.member.id),
    queryFn: () => fetchMyReports(workspaceId),
    select: (answer) => (answer === null ? [] : myReports(answer)),
    keepPrevious: true,
  });
  return (
    <SettingsSection testId="my-reports">
      {query.data === undefined ? (
        query.isError ? (
          <LoadFailureNote titleKey={CONNECTION_KEYS.loadReportsTitle} cause={loadCauseOf(query.error)} onRetry={() => void query.refetch()} separator={false} testId="my-reports-failed" />
        ) : (
          <Skeleton ready={false} rows={3} className="p-4" />
        )
      ) : query.data.length === 0 ? (
        <SettingsRow plain label={t("moderation.mine.empty")} testId="my-reports-empty" />
      ) : (
        query.data.map((report) => <ReportRow key={`${report.kind}:${report.targetId}:${report.reportedAtMs}`} report={report} />)
      )}
    </SettingsSection>
  );
}

function ReportRow({ report }: { report: MyReport }) {
  const locale = useLocaleService();
  const t = locale.formatMessage;
  const { workspaceId } = useSession();
  const { directory } = useDirectory(workspaceId);
  const { kind, targetId, state } = report;
  const Icon = ICONS[kind as keyof typeof ICONS] ?? Flag;
  const what =
    kind === "member"
      ? (memberFor(directory, targetId)?.displayName ?? t("workItems.person.unknown"))
      : t(kind === "expression" ? "moderation.desk.expression" : "moderation.mine.message");
  return (
    <SettingsRow
      leading={<Icon aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />}
      label={what}
      description={t("moderation.mine.when", { when: agoWords(locale, report.reportedAtMs, Date.now()) })}
      testId="my-report"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StatusChip tone={TONES[state]} testId="my-report-state">
          {t(myReportStateKey(state))}
        </StatusChip>
        {report.operatorContactUrl !== undefined && <OperatorContact url={report.operatorContactUrl} variant="secondary" className="tap-target shrink-0" />}
      </div>
    </SettingsRow>
  );
}
