import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/app/session";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { isWorkspaceOperator } from "@momo/core/features/settings/model";
import { fetchWorkspaceSettingsBag } from "@momo/core/features/settings/teamAiSwitch";
import { settingsRequest } from "@momo/core/features/settings/api";
import { Switch } from "@/design/ui/switch";
import { BlockedReason } from "@/features/common/BlockedReason";
import {
  getMyPersonalExternalRegistration,
  personalExternalRegistrationQueryKey,
} from "@momo/core/features/hostedAgents/api";
import {
  MEMBER_REGISTRATION_SETTINGS_KEY,
  readMemberRegistration,
} from "@/features/hostedAgents/personalRegistration";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";

// =============================================================================
// 설정 › 워크스페이스 › 「멤버의 개인 바깥 연결 등록」 (ADR-0229 R87 · ADR-0162 증보 14 EN5, 시안 E-6의 「켜는 자리」).
//
// 관리자 전용 설정 가방의 불리언 키 하나다. **키가 없으면 꺼짐**이라 처음 보는 소유자 · 관리자는 꺼진 스위치를 본다.
//
// **이 카드는 확인된 뒤에만 선다.** 명부의 내 역할이 소유자 · 관리자가 아니면 그리지 않는다(가방은 설치 운영자의
// 읽기 세션에도 열리지만 이 키는 소유자 · 관리자만 바꾼다, R87). 가방을 읽지 못해도(멤버 · 게스트는 403) 그리지 않는다. 키를 모르는 서버와 아는
// 서버는 가방만으로 구별되지 않으므로(둘 다 키가 없다), 같은 묶음에서 들어온 멤버 읽기 길이 참 · 거짓으로 답했을
// 때만 그린다. 그 길은 바꾼 뒤 다시 읽어 입구의 잠김이 곧바로 풀리거나 서게 한다.
// =============================================================================

function settingsPath(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/settings`;
}

export function MemberRegistrationSetting({ workspaceId, offline }: { workspaceId: string; offline: boolean }) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const { session } = useSession();
  const { directory } = useDirectory(workspaceId);
  const canEdit = isWorkspaceOperator(memberFor(directory, session.member.id)?.role);
  const bagKey = ["settings", "member-registration", workspaceId.toLowerCase()] as const;
  // 입구 훅과 같은 코어 캐시 키라, 바꾼 뒤 다시 읽으면 입구의 잠김도 함께 풀리거나 선다.
  const registrationKey = personalExternalRegistrationQueryKey(workspaceId, session.member.id);
  const bag = useQuery({
    queryKey: bagKey,
    queryFn: () => fetchWorkspaceSettingsBag(workspaceId),
    retry: false,
    staleTime: 30_000,
  });
  const registration = useQuery({
    queryKey: registrationKey,
    queryFn: () => getMyPersonalExternalRegistration(workspaceId),
    enabled: canEdit && bag.isSuccess,
    retry: false,
    staleTime: 30_000,
  });
  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      settingsRequest<unknown>(settingsPath(workspaceId), {
        method: "PATCH",
        body: JSON.stringify({ [MEMBER_REGISTRATION_SETTINGS_KEY]: enabled }),
      }),
    onSuccess: (saved) => {
      client.setQueryData(bagKey, saved);
      void client.invalidateQueries({ queryKey: registrationKey });
    },
  });

  if (!canEdit || bag.data === undefined || typeof registration.data !== "boolean") return null;

  const nameId = "workspace-member-registration-name";
  const descId = "workspace-member-registration-desc";
  const offlineId = "workspace-member-registration-offline";
  // 저장 중에는 누른 값을 보여 준다(되돌아 튀는 토글은 고장 난 것처럼 보인다).
  const shownEnabled =
    save.isPending && typeof save.variables === "boolean" ? save.variables : readMemberRegistration(bag.data);

  return (
    <SettingsSection testId="workspace-member-registration-card">
      <SettingsRow
        label={formatMessage("hostedAgents.entry.registration")}
        description={formatMessage("hostedAgents.entry.teamHint")}
        labelId={nameId}
        descriptionId={descId}
        keep
      >
        <Switch
          id="workspace-member-registration"
          testId="workspace-member-registration"
          checked={shownEnabled}
          disabled={offline}
          labelledBy={nameId}
          describedBy={offline ? `${descId} ${offlineId}` : descId}
          onCheckedChange={(next) => {
            if (offline || save.isPending) return;
            save.mutate(next);
          }}
        />
      </SettingsRow>
      {offline && (
        <CardBody>
          <p id={offlineId} className="text-meta text-ink-muted">
            <BlockedReason frame="changeSetting" />
          </p>
        </CardBody>
      )}
      {save.isError && (
        <CardBody>
          <p className="text-meta text-danger" role="alert" data-testid="workspace-member-registration-save-error">
            {formatMessage("settings.workspace.unfurlSaveError")}
          </p>
        </CardBody>
      )}
    </SettingsSection>
  );
}
