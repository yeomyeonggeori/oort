import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { devAccessError } from "@momo/core/features/auth/devAccess";
import {
  DEV_NOTICES,
  devAccessErrorMessage,
  devAccessGate,
} from "@momo/core/features/auth/devAccessModel";
import type { DevMessage } from "@momo/core/features/auth/devAccessModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { ClaudeCodeInstallCard } from "./ClaudeCodeInstallCard";
import { DevAccessCreateForm } from "./DevAccessCreateForm";
import { DevAccessGuideCard } from "./DevAccessGuideCard";
import { DevAccessList } from "./DevAccessList";
import { devAccessPolicyQuery } from "./devAccessQuery";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";

// Reading this as: settings for internal team users on web+Tauri,
// density 6/10, motion 2/10.

// =============================================================================
// 설정 › 명령줄·AI 도구 (#4663, ADR-0216). 터미널과 Claude Code·Codex 같은 도구가 내 계정으로
// oort를 읽고 쓰게 하는 연결 값(개발자 토큰)을 만들고 지우는 화면이다. 카드 셋: 안내, 새 연결
// 만들기, 연결 목록. 문구의 사실(비밀번호를 바꾸면 모든 연결이 끊긴다, 로그아웃은 연결을 끊지
// 않는다, 도구는 고른 값일 뿐이다)과 오류 문장은 코어(`devAccessModel`)의 것이다. 폰이 같은
// 문장을 읽는다.
//
// 만들기의 문은 서버가 정한다: `GET …/dev-access`의 `canCreate`가 폼을 세우고, `canManageAll`이
// 목록의 「전체」 보기를 연다. 스위치가 이 역할을 받지 않으면 폼 없이 이유 한 문장이 선다.
// 목록은 문과 무관하게 선다: 스위치가 닫혀도 이미 있는 연결은 지울 수 있어야 한다.
// =============================================================================

/** 안내 카드에 서는 코어의 사실들. `revokeWarning`은 지우기 확인 문장이라 목록 쪽에 선다. */
const NOTICE_MESSAGES: readonly DevMessage[] = [
  DEV_NOTICES.passwordChangeEndsAll,
  DEV_NOTICES.logoutKeepsConnections,
  DEV_NOTICES.toolIsOnlyALabel,
  DEV_NOTICES.fixedAfterIssue,
  DEV_NOTICES.cardLimit,
];

const NAME_FIELD_ID = "dev-access-name";

export function DevAccessSection({
  workspaceId,
  memberId,
  offline,
  cliVerified,
  fromProject,
}: {
  workspaceId: string;
  memberId: string;
  offline: boolean;
  /** 배포 후 안내 순서를 검증하기 위한 선택적 주입. 생략하면 코어의 `OORT_CLI_VERIFIED`. */
  cliVerified?: boolean;
  /** 프로젝트의 「사람과 에이전트」에서 온 사람의 프로젝트. 만들기가 그 프로젝트를 고른 채로 선다. */
  fromProject?: string | null;
}) {
  const formatMessage = useFormatMessage();
  const policy = useQuery(devAccessPolicyQuery(workspaceId));
  // 만든 직후 스크린리더에 알린다. 이름만 담고 값은 절대 담지 않는다.
  const [announce, setAnnounce] = useState("");
  // 값 화면이 떠 있는 동안 true. 방금 만든 값은 폼 안의 뮤테이션 결과에만 있고 다시 만들 수 없으므로,
  // 이 동안은 문이 어떻게 읽혀도 폼을 거두지 않는다.
  const [revealUp, setRevealUp] = useState(false);
  const onSaved = useCallback(
    (name: string) => {
      setAnnounce(formatMessage("settings.devAccess.createdAnnounce", { name }));
    },
    [formatMessage]
  );

  // 문은 **마지막으로 읽은 답**(`data`)이 정한다. `isSuccess`가 아니다: 이미 읽은 정책을 다시 읽다 실패하면
  // (절전 복귀·Wi-Fi 재연결이 부르는 재조회) 쿼리는 지난 답을 쥔 채 오류 상태가 되는데, 그때 폼을 거두면
  // 값이 말없이 사라진다. 스위치가 닫혔다고 읽혀도 값 화면이 떠 있는 동안은 폼이 남는다(`revealUp`).
  const gate = policy.data !== undefined ? devAccessGate(policy.data) : null;
  const gateText =
    gate === null ? "" : formatMessage(gate.message.key, gate.message.values as never);
  const policyError =
    policy.isError && policy.data === undefined
      ? devAccessErrorMessage(devAccessError(policy.error), "policy")
      : null;
  const canStart = gate?.state === "open";
  const showForm = canStart || revealUp;

  return (
    <div className="flex min-w-0 flex-col gap-8" data-testid="dev-access-page">
      <ClaudeCodeInstallCard
        workspaceId={workspaceId}
        memberId={memberId}
        canCreate={canStart}
        offline={offline}
        onAnnounce={setAnnounce}
      />

      <SettingsSection
        title={formatMessage("settings.devAccess.notesTitle")}
        description={formatMessage("settings.devAccess.intro")}
        testId="dev-access-notes"
      >
        <CardBody>
          <ul className="flex list-outside list-disc flex-col gap-1 ps-4">
            {NOTICE_MESSAGES.map((notice) => (
              <li key={notice.key} className="break-keep text-body text-ink-muted">
                {formatMessage(notice.key, notice.values as never)}
              </li>
            ))}
          </ul>
        </CardBody>
      </SettingsSection>

      <DevAccessGuideCard cliVerified={cliVerified} />

      {policy.isPending && (
        <SettingsSection title={formatMessage("settings.devAccess.createTitle")} testId="dev-access-create-card">
          <CardBody>
            <div role="status" data-testid="dev-access-policy-loading">
              <span className="sr-only">{formatMessage("settings.devAccess.policyLoading")}</span>
              <Skeleton ready={false} rows={2} className="p-0" />
            </div>
          </CardBody>
        </SettingsSection>
      )}

      {policy.isError && policy.data === undefined && (
        <SettingsSection title={formatMessage("settings.devAccess.createTitle")} testId="dev-access-create-card">
          <CardBody>
            <InlineBanner
              message={
                policyError === null
                  ? ""
                  : formatMessage(policyError.key, policyError.values as never)
              }
              actionLabel={formatMessage("settings.devAccess.retry")}
              onAction={() => void policy.refetch()}
              className="px-0"
              separator={false}
              testId="dev-access-policy-error"
            />
          </CardBody>
        </SettingsSection>
      )}

      {!revealUp && gate !== null && gate.state !== "open" && (
        <SettingsSection title={formatMessage("settings.devAccess.createTitle")} testId="dev-access-create-card">
          <CardBody>
            <p
              className="break-keep text-body text-ink"
              role="status"
              data-testid="dev-access-gate"
              data-gate-state={gate.state}
            >
              {gateText}
            </p>
          </CardBody>
        </SettingsSection>
      )}

      {showForm && (
        <DevAccessCreateForm
          workspaceId={workspaceId}
          memberId={memberId}
          offline={offline}
          gateText={gate?.state === "open" ? gateText : ""}
          policy={policy.data}
          nameFieldId={NAME_FIELD_ID}
          onSaved={onSaved}
          onRevealChange={setRevealUp}
          cliVerified={cliVerified}
          fromProject={fromProject}
        />
      )}

      <DevAccessList
        workspaceId={workspaceId}
        memberId={memberId}
        offline={offline}
        canManageAll={policy.data?.canManageAll === true}
        onStartCreate={
          canStart
            ? () => document.getElementById(NAME_FIELD_ID)?.focus({ preventScroll: false })
            : undefined
        }
      />

      <p className="sr-only" role="status" data-testid="dev-access-announce">
        {announce}
      </p>
    </div>
  );
}
