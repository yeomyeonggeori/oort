import { WordFilterCard } from "./WordFilterCard";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Loader2 } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { cn } from "@/design/lib/cn";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { sanitizeImageFile } from "@/features/attachments/lazyImageSanitize";
import { putAttachmentBytes } from "@/features/attachments/uploadTransport";
import { useWorkspaceAvatar } from "@/features/sidebar/useWorkspaceAvatar";
import { useSession } from "@/app/session";
import {
  completeWorkspaceAvatarUpload,
  createWorkspaceAvatarUpload,
  fetchWorkspaceUnfurlSettings,
  updateWorkspaceUnfurlSettings,
  uuidEq,
} from "@momo/core/lib/api";
import { ApiError } from "@momo/core/lib/api";
import type { PlainMessageKey } from "@momo/core/i18n";
import {
  ROLE_KEYS,
  roleKeyLabel,
  type RoleKey,
  type RoleLabels,
} from "@momo/core/features/directory/model";
import {
  createWorkspace,
  fetchWorkspace,
  patchWorkspaceSettings,
  renameWorkspace,
  type CreatedWorkspace,
} from "@momo/core/features/settings/api";
import {
  buildRoleLabelsPayload,
  draftFromRoleLabels,
  errorMessageKey,
  isOperatorDenied,
  isSlugConflict,
  isWorkspaceOperator,
  normalizeSlug,
  roleLabelFieldError,
  roleLabelsEqual,
  roleLabelsSaveMessage,
  slugError,
  workspaceNameError,
  workspaceNameSaveMessage,
} from "@momo/core/features/settings/model";
import { recordOwnerOnboardingSettingsSave } from "@/features/profile/shared/onboardingSettingsSave";
import { StaleWorkspaceNameConflict } from "@/features/workspace/shared/StaleWorkspaceNameConflict";
import {
  memberFor,
  useDirectory,
  workspaceIdentityKey,
} from "@/features/workspace/useWorkspace";
import {
  WELCOME_PROMPT_LIMIT_REF,
  welcomePromptTooLong,
} from "@/features/welcome/welcomeKickoff";
import { CopyButton, Field, OperatorNotice, SaveButton } from "./SettingsFields";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { absoluteApiBase } from "@/lib/serverBase";
import {
  formatNewWorkspaceEntryGuide,
  NEW_WORKSPACE_ID_ONCE_NOTICE_KEY,
} from "@/features/auth/loginWorkspaceEntry";
import { useEscapeGuard } from "@/design/ui/escapeLayer";
import { Switch } from "@/design/ui/switch";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";
import { TeamAiSetting } from "./TeamAiSetting";
import { AgentInitiativeSetting } from "./AgentInitiativeSetting";
import { WorkspaceDefaultAppearanceCard } from "./WorkspaceDefaultAppearanceCard";
import { MemberRegistrationSetting } from "./MemberRegistrationSetting";
import { BlockedReason } from "@/features/common/BlockedReason";

// =============================================================================
// 워크스페이스 (R-1 §5 / ADR-0117 · ADR-0161): read the current tenant, set its
// avatar, and provision a new one.
//
// Creating a workspace mints a tenant on the shared instance, so the server
// gates it on the instance operator, not on an ordinary owner. Setting the
// avatar is workspace-scoped: the avatar is an owner/admin write
// (ADR-0161 D5). Self-leave (D4) moved to the profile page (LeaveWorkspaceRow, #3603).
//
// 설정 > 워크스페이스 (#3578 S5b): 카드 다섯 장. 일반(이름·아바타·슬러그·ID), 링크 확인(서버),
// 역할 표시명, 웰컴 킥오프, 새 워크스페이스 만들기. 소유자·관리자만 쓰는 곳은 서버가 403으로
// 답하므로 그 답이 오면 카드 안에서 `OperatorNotice`(bare)로 누가 바꿀 수 있는지 말한다.
// =============================================================================

const OWNER_CONTACT_KEY = "settings.workspace.ownerContact" satisfies PlainMessageKey;

/** 5 MiB — server `workspace_avatar_size_ck`. Checked here so an oversize file
 *  is a clear message rather than a 413 after the bytes are read. */
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

function WorkspaceUnfurlSetting({
  workspaceId,
  offline,
}: {
  workspaceId: string;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const queryKey = ["settings", "workspace-unfurls", workspaceId];
  const query = useQuery({
    queryKey,
    queryFn: () => fetchWorkspaceUnfurlSettings(workspaceId),
    retry: false,
  });
  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      updateWorkspaceUnfurlSettings(workspaceId, enabled),
    onSuccess: (saved) => client.setQueryData(queryKey, saved),
  });

  const denied =
    (query.isError && isOperatorDenied(query.error)) ||
    (save.isError && isOperatorDenied(save.error));
  const nameId = "workspace-unfurls-name";
  const descId = "workspace-unfurls-desc";
  const offlineId = "workspace-unfurls-offline";
  // A controlled checkbox must show the requested value while PUT is in
  // flight. Waiting for query.data makes the native toggle snap back and turns
  // a slow save into a dead-looking control.
  const shownEnabled =
    save.isPending && typeof save.variables === "boolean"
      ? save.variables
      : (query.data?.enabled ?? false);

  return (
    <SettingsSection
      title={formatMessage("settings.workspace.unfurlTitle")}
      description={formatMessage("settings.workspace.unfurlDescription")}
      testId="workspace-unfurl-card"
    >
      {query.isPending && (
        <CardBody>
          <Skeleton ready={false} rows={1} />
        </CardBody>
      )}
      {denied && (
        <CardBody>
          <OperatorNotice
            bare
            who={formatMessage("settings.workspace.unfurlOperatorOnly")}
            contact={formatMessage(OWNER_CONTACT_KEY)}
          />
        </CardBody>
      )}
      {query.isError && !denied && (
        <CardBody>
          <LoadFailureNote
            titleKey={CONNECTION_KEYS.loadLinkPreviewSettingTitle}
            cause={loadCauseOf(query.error)}
            onRetry={() => void query.refetch()}
            separator={false}
            className="px-0"
            testId="workspace-unfurls-error"
          />
        </CardBody>
      )}
      {query.data && !denied && (
        <SettingsRow
          label={
            <span aria-live="polite">
              {save.isPending
                ? shownEnabled
                  ? formatMessage("settings.workspace.unfurlTurningOn")
                  : formatMessage("settings.workspace.unfurlTurningOff")
                : formatMessage("settings.workspace.unfurlLabel")}
            </span>
          }
          description={formatMessage("settings.workspace.unfurlHint")}
          labelId={nameId}
          descriptionId={descId}
          keep
        >
          <Switch
            id="workspace-unfurls"
            testId="workspace-unfurls"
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
      )}
      {offline && query.data && !denied && (
        <CardBody>
          <p id={offlineId} className="text-meta text-ink-muted">
            <BlockedReason frame="changeSetting" />
          </p>
        </CardBody>
      )}
      {save.isError && !denied && (
        <CardBody>
          <p
            className="text-meta text-danger"
            role="alert"
            data-testid="workspace-unfurls-save-error"
          >
            {formatMessage("settings.workspace.unfurlSaveError")}
          </p>
        </CardBody>
      )}
    </SettingsSection>
  );
}

/**
 * The workspace avatar: a preview, and an owner/admin control to replace it.
 *
 * The client cannot know its own role without the roster, so it shows the
 * control and lets the server answer — a 403 becomes an inline notice (the same
 * "show then handle 403" the create form uses), never a dead `+` that always
 * fails. On success it invalidates the shared workspace query, so this card AND
 * the rail tile update from one write.
 */
function WorkspaceAvatarField({
  workspaceId,
  avatarUrl,
  offline,
}: {
  workspaceId: string;
  avatarUrl?: string;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const { session } = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const self = memberFor(directoryQuery.directory, session.member.id);
  // 이름 행과 같은 판정: 명부를 읽어 비운영자로 확정되면 서버가 거절할 단추를 세우지 않는다.
  const confirmedNonOperator = !isWorkspaceOperator(self?.role) && directoryQuery.isSuccess;
  const preview = useWorkspaceAvatar(avatarUrl);
  const inputRef = useRef<HTMLInputElement>(null);
  const [denied, setDenied] = useState(false);
  // 로컬 검증 실패(이미지 아님·5MB 초과)는 서버를 부르지 않으므로 mutation 오류
  // 자리에 실을 수 없다. 별도로 든다.
  const [localError, setLocalError] = useState<string | null>(null);

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const sanitized = await sanitizeImageFile(file);
      if (!sanitized.ok) {
        throw new ApiError(
          0,
          formatMessage("settings.workspace.avatarUploadFailed"),
        );
      }
      const uploadFile = sanitized.file;
      const uploadMime = uploadFile.type === "" ? file.type : uploadFile.type;
      if (uploadFile.size > MAX_AVATAR_BYTES) {
        throw new ApiError(
          0,
          formatMessage("settings.workspace.avatarTooLarge"),
        );
      }
      const created = await createWorkspaceAvatarUpload(workspaceId, {
        name: uploadFile.name,
        mime: uploadMime,
        size: uploadFile.size,
      });
      const put = putAttachmentBytes(
        created.uploadUrl,
        uploadFile,
        uploadMime,
        () => {},
      );
      const result = await put.done;
      if (!result.ok) {
        throw new ApiError(
          result.status ?? 0,
          formatMessage("settings.workspace.avatarUploadFailed"),
        );
      }
      await completeWorkspaceAvatarUpload(workspaceId, created.id);
    },
    onSuccess: () => {
      setDenied(false);
      void client.invalidateQueries({
        queryKey: workspaceIdentityKey(workspaceId),
      });
    },
    onError: (error) => {
      if (isOperatorDenied(error)) setDenied(true);
    },
  });

  function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = ""; // 같은 파일을 다시 골라도 change 가 다시 뜨게.
    setLocalError(null);
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setLocalError(formatMessage("settings.workspace.avatarImageOnly"));
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setLocalError(formatMessage("settings.workspace.avatarTooLarge"));
      return;
    }
    upload.mutate(file);
  }

  const serverError =
    upload.isError && !isOperatorDenied(upload.error)
      ? formatMessage(errorMessageKey(upload.error))
      : null;
  const uploading = upload.isPending;

  return (
    <>
      {/* 미리보기: 있으면 이미지, 없으면 designed empty("아바타 없음"). 레일 타일과
          같은 44px·rounded-md 로, 설정에서 본 것이 레일에서 나오는 것과 같게. */}
      <SettingsRow
        label={formatMessage("settings.workspace.avatarLabel")}
        description={
          confirmedNonOperator
            ? formatMessage("settings.workspace.avatarReadonlyHint")
            : formatMessage("settings.workspace.avatarHint")
        }
        keep
        testId="workspace-avatar-row"
      >
        {preview ? (
          <img
            src={preview}
            alt=""
            className="size-rail-tile rounded-md object-cover"
            data-testid="workspace-avatar-preview"
          />
        ) : (
          <div
            className="flex size-rail-tile items-center justify-center rounded-md border border-line bg-surface text-meta text-ink-muted"
            data-testid="workspace-avatar-empty"
          >
            {formatMessage("settings.workspace.avatarNone")}
          </div>
        )}
        {confirmedNonOperator ? null : (
          <>
          {/* 진행은 잠금이 아니다 (#1486 문법 · #1541). 이 버튼은 `aria-busy` 와
              바뀐 낱말로 진행을 이미 말하면서, 같은 사실을 native `disabled` 로도
              말하고 있었다 — 그 겹침이 하나뿐인 진행 낱말을 opacity-50 아래에서
              죽이고(「올리는 중, 사용 안 함」), 파일 창을 연 손에서 초점을 <body>
              로 떨궜다. 잠그는 사실로 남는 것은 오프라인 하나다.
              (`LeaveWorkspaceRow`의 「워크스페이스 나가기」가 #1502 에서 받은 수리와
              같은 갈라내기다.) */}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-disabled={offline || undefined}
            aria-busy={uploading || undefined}
            className={cn(offline && "opacity-50")}
            onClick={() => {
              if (offline || uploading) return;
              inputRef.current?.click();
            }}
            data-testid="workspace-avatar-change"
          >
            {uploading && <Loader2 aria-hidden="true" className="spinner-busy" />}
            {uploading ? formatMessage("settings.workspace.avatarUploading") : formatMessage("settings.workspace.avatarChange")}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept="image/*"
            className="sr-only"
            onChange={onPick}
            data-testid="workspace-avatar-input"
            tabIndex={-1}
            aria-hidden="true"
          />
          </>
        )}
      </SettingsRow>
      {denied && (
        <CardBody>
          <OperatorNotice
            bare
            who={formatMessage("settings.workspace.avatarOperatorOnly")}
            contact={formatMessage(OWNER_CONTACT_KEY)}
          />
        </CardBody>
      )}
      {localError && (
        <CardBody>
          <p
            className="text-meta text-danger"
            role="alert"
            data-testid="workspace-avatar-local-error"
          >
            {localError}
          </p>
        </CardBody>
      )}
      {serverError && (
        <CardBody>
          <p
            className="text-meta text-danger"
            role="alert"
            data-testid="workspace-avatar-error"
          >
            {serverError}
          </p>
        </CardBody>
      )}
    </>
  );
}

/**
 * Leave the current workspace (ADR-0161 D4).
 *
 * The confirmation is the house `ConfirmButton`, not a hand-rolled two-state
 * pair. The first cut here WAS hand-rolled, and design review measured the three
 * things this component exists to prevent (3R H-2): focus was born ON the
 * destructive button (the node was reused, so Enter-Enter left the workspace and
 * signed the reader out in one breath), Esc while the question stood closed the
 * whole settings surface instead of the question, and there was no question
 * sentence at all — the reused node just faded `danger-fill` in under
 * `transition-colors`, showing bare text on the first frame. `ConfirmButton`
 * answers all three (focus moves to the question group, `useEscapeLayer` claims
 * Esc, the question is its own named node), which is why four other settings
 * sections already use it.
 *
 * The pending signal USED TO ride a sibling status line, because the shared
 * component had no axis for it and adding one would have touched four other call
 * sites. #1490 added the axis (`busy` + `busyLabel`), so the word now rides the
 * trigger itself — which is both where the focus is when the write goes out and
 * the only node whose grey the reader was reading as a refusal (#1502).
 *
 * The last owner is refused by the server (409) and told to transfer ownership
 * first; on success the local session is cleared, since with a single session
 * leaving *is* signing out (multi-workspace switching is ADR-0161 4b-3). That
 * cost is stated in the question itself (3R M-2), not only in the body copy.
 */
/**
 * Four workspace role display names. Names only: the wire role and the
 * permission ladder stay the same. Empty field + save drops that override.
 */
function RoleLabelsEditor({
  workspaceId,
  labels,
  offline,
}: {
  workspaceId: string;
  labels: RoleLabels;
  offline: boolean;
}) {
  const { session } = useSession();
  const formatMessage = useFormatMessage();
  const directoryQuery = useDirectory(workspaceId);
  const client = useQueryClient();
  const self = memberFor(directoryQuery.directory, session.member.id);
  const canEdit = isWorkspaceOperator(self?.role);
  const [draft, setDraft] = useState(() => draftFromRoleLabels(labels));
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<RoleKey, string>>
  >({});
  // SaveButton is type=submit. A click fires onClick then the form submit, so
  // the same handler must no-op the second call in the same tick.
  const saveStarted = useRef(false);

  useEffect(() => {
    setDraft(draftFromRoleLabels(labels));
    setFieldErrors({});
  }, [labels]);

  const payload = buildRoleLabelsPayload(draft);
  const dirty = !roleLabelsEqual(
    payload,
    Object.keys(labels).length === 0 ? null : labels,
  );
  const hasFieldError = ROLE_KEYS.some((key) =>
    roleLabelFieldError(draft[key]),
  );
  const canSave = canEdit && dirty && !hasFieldError && !offline;

  const save = useMutation({
    mutationFn: (next: RoleLabels | null) =>
      patchWorkspaceSettings(workspaceId, { role_labels: next }),
    onSuccess: (_result, next) => {
      saveStarted.current = false;
      const roleLabels = next ?? {};
      client.setQueryData(
        workspaceIdentityKey(workspaceId),
        (current: { roleLabels?: RoleLabels } | undefined) =>
          current ? { ...current, roleLabels } : current,
      );
    },
    onError: () => {
      saveStarted.current = false;
    },
  });
  const denied = save.isError && isOperatorDenied(save.error);

  const handleChange = (key: RoleKey, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setFieldErrors((current) => ({
      ...current,
      [key]: roleLabelFieldError(value) ?? undefined,
    }));
  };

  const handleSave = () => {
    if (!canSave || save.isPending || saveStarted.current) return;
    const errors: Partial<Record<RoleKey, string>> = {};
    for (const key of ROLE_KEYS) {
      const error = roleLabelFieldError(draft[key]);
      if (error) errors[key] = error;
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    saveStarted.current = true;
    save.mutate(payload);
  };

  const readOnly = !canEdit;
  const confirmedNonOperator = readOnly && directoryQuery.isSuccess;
  const locked = readOnly || offline;
  const effectiveRows = ROLE_KEYS.map((key) => ({
    roleKey: key,
    key: roleKeyLabel(key, undefined, formatMessage),
    value: roleKeyLabel(key, labels, formatMessage),
    prose: true,
  }));

  return (
    <SettingsSection
      title={formatMessage("settings.workspace.roleLabelsTitle")}
      description={formatMessage("settings.workspace.roleLabelsDescription")}
      testId="workspace-role-labels-card"
    >
      {(confirmedNonOperator || denied) && (
        <CardBody>
          <OperatorNotice
            bare
            who={
              denied
                ? roleLabelsSaveMessage(save.error)
                : formatMessage("settings.workspace.roleLabelsOperatorOnly")
            }
            contact={formatMessage(OWNER_CONTACT_KEY)}
          />
        </CardBody>
      )}
      {confirmedNonOperator ? (
        <div
          className="flex min-w-0 flex-col divide-y divide-line"
          data-testid="workspace-role-labels"
        >
          {effectiveRows.map((row) => (
            <SettingsRow key={row.roleKey} label={row.key}>
              <span className="break-keep text-body text-ink">{row.value}</span>
            </SettingsRow>
          ))}
        </div>
      ) : (
        <form
          className="flex min-w-0 flex-col divide-y divide-line"
          onSubmit={(event) => {
            event.preventDefault();
            handleSave();
          }}
          data-testid="workspace-role-labels"
        >
          {ROLE_KEYS.map((key) => {
            const fieldId = `role-label-${key}`;
            const error = fieldErrors[key];
            return (
              <div key={key} className="px-4 py-3">
                <Field
                  label={roleKeyLabel(key, undefined, formatMessage)}
                  htmlFor={fieldId}
                  error={error}
                >
                  <Input
                    id={fieldId}
                    name={fieldId}
                    value={draft[key]}
                    placeholder={roleKeyLabel(key, undefined, formatMessage)}
                    readOnly={locked}
                    aria-readonly={locked || undefined}
                    className={cn(locked && "opacity-50")}
                    onChange={(event) => {
                      if (locked) return;
                      handleChange(key, event.target.value);
                    }}
                    data-testid={fieldId}
                  />
                </Field>
              </div>
            );
          })}
          {offline && canEdit && (
            <div className="px-4 py-3">
              <p
                className="text-meta text-ink-muted"
                id="workspace-role-labels-offline"
              >
                <BlockedReason frame="saveDisplayName" />
              </p>
            </div>
          )}
          {save.isError && !denied && (
            <div className="px-4 py-3">
              <p
                className="text-meta text-danger"
                role="alert"
                data-testid="workspace-role-labels-save-error"
              >
                {roleLabelsSaveMessage(save.error)}
              </p>
            </div>
          )}
          {canEdit && (
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
              <SaveButton
                label={formatMessage("settings.workspace.roleLabelsSave")}
                busyLabel={formatMessage("common.state.saving")}
                canSave={canSave}
                busy={save.isPending}
                onSave={handleSave}
                testId="workspace-role-labels-save"
              />
            </div>
          )}
        </form>
      )}
    </SettingsSection>
  );
}

const WELCOME_AGENT_DEFAULT_KEY = "settings.workspace.welcomeAgentDefault" satisfies PlainMessageKey;

/**
 * Operator-only welcome kickoff fields (#1800 pattern: non-optimistic save,
 * in-place confirm, SaveButton/Field). Non-operators see KeyValueRows.
 */
function WelcomeKickoffEditor({
  workspaceId,
  agentMemberId,
  prompt,
  offline,
}: {
  workspaceId: string;
  agentMemberId: string | null;
  prompt: string;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { session } = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const client = useQueryClient();
  const self = memberFor(directoryQuery.directory, session.member.id);
  const canEdit = isWorkspaceOperator(self?.role);
  const agents = directoryQuery.directory.members.filter(
    (member) => member.kind === "agent" && member.status === "active",
  );
  const [draftAgent, setDraftAgent] = useState(agentMemberId ?? "");
  const [draftPrompt, setDraftPrompt] = useState(prompt);
  const [promptError, setPromptError] = useState<ReturnType<typeof welcomePromptTooLong>>(null);
  const saveStarted = useRef(false);

  useEffect(() => {
    setDraftAgent(agentMemberId ?? "");
    setDraftPrompt(prompt);
    setPromptError(null);
  }, [agentMemberId, prompt]);

  const savedAgent = agentMemberId ?? "";
  const dirty = draftAgent !== savedAgent || draftPrompt !== prompt;
  const canSave = canEdit && dirty && !promptError && !offline;

  const save = useMutation({
    mutationFn: () =>
      patchWorkspaceSettings(workspaceId, {
        welcome_agent_member_id: draftAgent === "" ? null : draftAgent,
        welcome_prompt: draftPrompt,
      }),
    onSuccess: () => {
      saveStarted.current = false;
      client.setQueryData(
        workspaceIdentityKey(workspaceId),
        (
          current:
            | { welcomeAgentMemberId?: string | null; welcomePrompt?: string }
            | undefined,
        ) =>
          current
            ? {
                ...current,
                welcomeAgentMemberId: draftAgent === "" ? null : draftAgent,
                welcomePrompt: draftPrompt,
              }
            : current,
      );
    },
    onError: () => {
      saveStarted.current = false;
    },
  });
  const denied = save.isError && isOperatorDenied(save.error);

  const handlePromptChange = (value: string) => {
    setDraftPrompt(value);
    setPromptError(welcomePromptTooLong(value));
  };

  const handleSave = () => {
    if (!canSave || save.isPending || saveStarted.current) return;
    const tooLong = welcomePromptTooLong(draftPrompt);
    setPromptError(tooLong);
    if (tooLong) return;
    saveStarted.current = true;
    save.mutate();
  };

  const readOnly = !canEdit;
  const confirmedNonOperator = readOnly && directoryQuery.isSuccess;
  const locked = readOnly || offline;
  const agentLabel =
    agents.find((member) => uuidEq(member.id, agentMemberId ?? ""))
      ?.displayName ?? formatMessage(WELCOME_AGENT_DEFAULT_KEY);

  return (
    <SettingsSection
      title={formatMessage("settings.workspace.welcomeTitle")}
      description={formatMessage("settings.workspace.welcomeDescription")}
      testId="workspace-welcome-card"
    >
      {(confirmedNonOperator || denied) && (
        <CardBody>
          <OperatorNotice
            bare
            who={
              denied
                ? formatMessage(errorMessageKey(save.error))
                : formatMessage("settings.workspace.welcomeOperatorOnly")
            }
            contact={formatMessage(OWNER_CONTACT_KEY)}
          />
        </CardBody>
      )}
      {confirmedNonOperator ? (
        <div
          className="flex min-w-0 flex-col divide-y divide-line"
          data-testid="workspace-welcome-kickoff"
        >
          <SettingsRow label={formatMessage("settings.workspace.welcomeAgent")}>
            <span className="break-keep text-body text-ink">{agentLabel}</span>
          </SettingsRow>
          <SettingsRow label={formatMessage("settings.workspace.welcomePrompt")} stack>
            <p className="min-w-0 whitespace-pre-wrap break-keep text-body text-ink">
              {prompt || formatMessage(WELCOME_AGENT_DEFAULT_KEY)}
            </p>
          </SettingsRow>
        </div>
      ) : (
        <form
          className="flex min-w-0 flex-col divide-y divide-line"
          onSubmit={(event) => {
            event.preventDefault();
            handleSave();
          }}
          data-testid="workspace-welcome-kickoff"
        >
          <div className="px-4 py-3">
            <Field
              label={formatMessage("settings.workspace.welcomeAgent")}
              htmlFor="welcome-agent"
              hint={
                locked ? undefined : formatMessage("settings.workspace.welcomeAgentHint")
              }
            >
              <ListboxSelect
                id="welcome-agent"
                name="welcome-agent"
                aria-labelledby="welcome-agent-label"
                value={draftAgent}
                disabled={locked}
                placeholder={formatMessage(WELCOME_AGENT_DEFAULT_KEY)}
                options={[
                  { value: "", label: formatMessage(WELCOME_AGENT_DEFAULT_KEY) },
                  ...agents.map((member) => ({ value: member.id, label: member.displayName })),
                ]}
                onValueChange={(next) => {
                  if (locked) return;
                  setDraftAgent(next);
                }}
                data-testid="welcome-agent"
              />
            </Field>
          </div>
          <div className="px-4 py-3">
            <Field
              label={formatMessage("settings.workspace.welcomePrompt")}
              htmlFor="welcome-prompt"
              hint={
                locked || promptError
                  ? undefined
                  : formatMessage(WELCOME_PROMPT_LIMIT_REF.key, WELCOME_PROMPT_LIMIT_REF.values)
              }
              error={promptError ? formatMessage(promptError.key, promptError.values) : undefined}
            >
              <textarea
                id="welcome-prompt"
                name="welcome-prompt"
                value={draftPrompt}
                rows={4}
                readOnly={locked}
                aria-readonly={locked || undefined}
                className={cn(
                  "w-full resize-y rounded-sm border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50",
                  locked && "opacity-50",
                )}
                onChange={(event) => {
                  if (locked) return;
                  handlePromptChange(event.target.value);
                }}
                data-testid="welcome-prompt"
              />
            </Field>
          </div>
          {offline && canEdit && (
            <div className="px-4 py-3">
              <p
                className="text-meta text-ink-muted"
                id="workspace-welcome-offline"
              >
                <BlockedReason frame="saveWelcome" />
              </p>
            </div>
          )}
          {save.isError && !denied && (
            <div className="px-4 py-3">
              <p
                className="text-meta text-danger"
                role="alert"
                data-testid="workspace-welcome-save-error"
              >
                {formatMessage(errorMessageKey(save.error))}
              </p>
            </div>
          )}
          {canEdit && (
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
              <SaveButton
                label={formatMessage("settings.workspace.welcomeSave")}
                busyLabel={formatMessage("common.state.saving")}
                canSave={canSave}
                busy={save.isPending}
                onSave={handleSave}
                testId="workspace-welcome-save"
              />
            </div>
          )}
        </form>
      )}
    </SettingsSection>
  );
}

function WorkspaceRenameField({
  workspaceId,
  name,
  updatedAtMs,
  offline,
}: {
  workspaceId: string;
  name: string;
  updatedAtMs: number;
  offline: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { session } = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const client = useQueryClient();
  const self = memberFor(directoryQuery.directory, session.member.id);
  const canEdit = isWorkspaceOperator(self?.role);
  const [draft, setDraft] = useState(name);
  const [token, setToken] = useState(updatedAtMs);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [staleName, setStaleName] = useState<string | null>(null);
  const saveStarted = useRef(false);
  const draftLocked = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const bannerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (draftLocked.current) return;
    setDraft(name);
    setToken(updatedAtMs);
  }, [name, updatedAtMs]);

  useEffect(() => {
    if (!staleName) return;
    bannerRef.current?.focus({ preventScroll: true });
  }, [staleName]);

  const gate = workspaceNameError(draft);
  const dirty = draft.trim() !== name;
  const canSave = canEdit && dirty && !gate && !offline && !staleName;

  const save = useMutation({
    mutationFn: () => renameWorkspace(workspaceId, draft.trim(), token),
    onSuccess: (renamed) => {
      saveStarted.current = false;
      draftLocked.current = false;
      setSaveError(null);
      setStaleName(null);
      setToken(renamed.updatedAtMs);
      setDraft(renamed.name);
      client.setQueryData(
        workspaceIdentityKey(workspaceId),
        (current: { name?: string; updatedAtMs?: number } | undefined) =>
          current
            ? {
                ...current,
                name: renamed.name,
                updatedAtMs: renamed.updatedAtMs,
              }
            : current,
      );
      recordOwnerOnboardingSettingsSave("workspace");
    },
    onError: async (error) => {
      saveStarted.current = false;
      if (error instanceof ApiError && error.status === 409) {
        try {
          const latest = await fetchWorkspace(workspaceId);
          draftLocked.current = true;
          setToken(latest.updatedAtMs);
          client.setQueryData(workspaceIdentityKey(workspaceId), latest);
          setStaleName(latest.name);
          setSaveError(null);
          return;
        } catch {
          setSaveError(workspaceNameSaveMessage(error));
          return;
        }
      }
      if (error instanceof ApiError && error.status === 400) {
        setSaveError(workspaceNameSaveMessage(error));
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      setSaveError(workspaceNameSaveMessage(error));
      inputRef.current?.focus({ preventScroll: true });
    },
  });

  const runSave = () => {
    if (save.isPending || saveStarted.current) return;
    const nextError = workspaceNameError(draft);
    setFieldError(nextError);
    if (nextError) {
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    saveStarted.current = true;
    setSaveError(null);
    save.mutate();
  };

  const handleSave = () => {
    if (!canSave) return;
    runSave();
  };

  const handleKeepTheirs = () => {
    if (!staleName) return;
    draftLocked.current = true;
    setDraft(staleName);
    setStaleName(null);
    setFieldError(null);
    setSaveError(null);
    inputRef.current?.focus({ preventScroll: true });
  };

  const handleKeepMine = () => {
    setStaleName(null);
    inputRef.current?.focus({ preventScroll: true });
    runSave();
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (!staleName) return;
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (!(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    handleKeepMine();
  };

  const confirmedNonOperator = !canEdit && directoryQuery.isSuccess;
  if (confirmedNonOperator) {
    return (
      <SettingsRow label={formatMessage("settings.workspace.nameLabel")} testId="workspace-name-readonly">
        <span className="min-w-0 break-keep text-body text-ink">{name}</span>
      </SettingsRow>
    );
  }

  const staleMessageId = "workspace-rename-stale-message";

  return (
    <form
      className="flex min-w-0 flex-col gap-3 px-4 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (staleName) {
          handleKeepMine();
          return;
        }
        handleSave();
      }}
      onKeyDown={handleFormKeyDown}
      data-testid="workspace-rename"
    >
      <Field
        label={formatMessage("settings.workspace.workspaceNameLabel")}
        htmlFor="workspace-rename-name"
        error={fieldError}
      >
        <Input
          ref={inputRef}
          id="workspace-rename-name"
          name="workspaceName"
          value={draft}
          disabled={offline}
          aria-invalid={fieldError || saveError || staleName ? true : undefined}
          aria-describedby={
            [
              fieldError ? "workspace-rename-name-error" : null,
              staleName ? staleMessageId : null,
              saveError ? "workspace-rename-error" : null,
            ]
              .filter(Boolean)
              .join(" ") || undefined
          }
          data-testid="workspace-rename-name"
          onChange={(event) => {
            draftLocked.current = true;
            setDraft(event.target.value);
            setFieldError(null);
            setSaveError(null);
            setStaleName(null);
          }}
        />
      </Field>
      {staleName ? (
        <StaleWorkspaceNameConflict
          otherName={staleName}
          onKeepTheirs={handleKeepTheirs}
          onKeepMine={handleKeepMine}
          messageId={staleMessageId}
          testIdPrefix="workspace-rename"
          bannerRef={bannerRef}
        />
      ) : null}
      {saveError && (
        <p
          id="workspace-rename-error"
          className="text-meta text-danger"
          role="alert"
          data-testid="workspace-rename-error"
        >
          {saveError}
        </p>
      )}
      {offline && canEdit && (
        <p className="text-meta text-ink-muted">
          <BlockedReason frame="saveName" />
        </p>
      )}
      {canEdit && !staleName && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SaveButton
            label={formatMessage("settings.workspace.nameSave")}
            busyLabel={formatMessage("common.state.saving")}
            canSave={canSave}
            busy={save.isPending}
            onSave={handleSave}
            testId="workspace-rename-save"
          />
        </div>
      )}
    </form>
  );
}

/**
 * 「워크스페이스 ID」 한 줄: 값과 「복사」. 로그인 화면의 「다른 워크스페이스로 로그인」이 받는 값이 이
 * ID라서(슬러그가 아니다) 읽기만 하는 줄이 아니다. 일반 카드(지금 열려 있는 워크스페이스)와 새로
 * 만든 워크스페이스의 완료 카드가 같은 줄을 쓴다. 한쪽만 복사할 수 있으면 같은 낱말이 두 가지로
 * 동작한다. 단추가 값 옆에 서느냐 아래로 내려가느냐는 내용 폭이 아니라 칸 폭이 정한다
 * (`@container` + `@sm`): 「복사」가 「복사됨」으로 길어져도 자리가 바뀌지 않는다.
 */
function WorkspaceIdRow({
  id,
  valueTestId,
  copyTestId,
  strong = false,
}: {
  id: string;
  valueTestId: string;
  copyTestId: string;
  /** 새로 만든 값처럼 지금 복사해야 하는 줄이면 본문색, 참고용이면 한 단계 물린다. */
  strong?: boolean;
}) {
  const formatMessage = useFormatMessage();
  return (
    <SettingsRow label={formatMessage("settings.workspace.idLabel")} stack>
      <div className="@container min-w-0 flex-1">
        <div className="flex min-w-0 flex-col items-start gap-2 @sm:flex-row @sm:items-center">
          <p
            className={cn(
              "min-w-0 select-all break-all font-mono text-meta",
              strong ? "text-ink" : "text-ink-muted"
            )}
            data-numeric=""
            data-testid={valueTestId}
          >
            {id}
          </p>
          <CopyButton
            value={id}
            words={{
              label: formatMessage("settings.copy.label"),
              copiedLabel: formatMessage("settings.copy.copied"),
              name: formatMessage("settings.workspace.idCopyName"),
              copiedName: formatMessage("settings.workspace.idCopiedName"),
              failed: formatMessage("settings.copy.failed"),
            }}
            testId={copyTestId}
            className="tap-target"
          />
        </div>
      </div>
    </SettingsRow>
  );
}

/**
 * 「서버 주소」 한 줄(#6082 — 프로필 메뉴의 「서버 주소 복사」가 옮겨 온 자리). 값은 이 기기가 붙은 서버 주소
 * (`absoluteApiBase`)이고 로그인 화면의 첫 칸이 그 글을 그대로 받는다. 워크스페이스 ID는 싣지 않는다: 로그인 화면의 그
 * 칸은 ID를 읽지 않고, 클라이언트는 지금 워크스페이스가 서버의 기본인지 모른다. 그래서 설명 줄이 늘 「기본이 아닌
 * 워크스페이스는 ID도 필요해요」라고 말하고, ID는 바로 위 줄에서 복사한다. 값이 화면에 있어(`select-all`) 복사가 막혀도
 * 사람이 직접 고를 수 있고, 막혔다는 것은 한 줄로 말한다. 주소는 이 기기의 값이라 워크스페이스 조회를 기다리지 않는다: 조회가
 * 늦거나 실패해도 이 줄은 선다(#6082 r1 H5).
 */
function ServerAddressRow() {
  const formatMessage = useFormatMessage();
  const address = absoluteApiBase();
  return (
    <SettingsRow
      label={formatMessage("workspace.serverAddress.label")}
      description={formatMessage("workspace.serverAddress.note")}
      stack
      testId="workspace-server-address-row"
    >
      <div className="@container min-w-0 flex-1">
        <div className="flex min-w-0 flex-col items-start gap-2 @sm:flex-row @sm:items-center">
          <p
            className="min-w-0 select-all break-all font-mono text-meta text-ink-muted"
            data-testid="workspace-server-address"
          >
            {address}
          </p>
          {/* 옆 「워크스페이스 ID」 줄과 같은 단추이고, 낱말만 사전에서 읽는다(#6082 r1 H4): 보이는 글 · 접근 이름 · 막혔을 때의
              안내가 지금 언어다. 접근 이름은 결과를 따라 바뀐다(「서버 주소 복사」 → 「서버 주소 복사됨」). */}
          <CopyButton
            value={address}
            words={{
              label: formatMessage("workspace.serverAddress.copy"),
              copiedLabel: formatMessage("workspace.serverAddress.copied"),
              name: formatMessage("workspace.serverAddress.copyName"),
              copiedName: formatMessage("workspace.serverAddress.copiedName"),
              failed: formatMessage("workspace.serverAddress.copyFailed"),
            }}
            testId="workspace-server-address-copy"
            failedTestId="workspace-server-address-copy-failed"
            className="tap-target"
          />
        </div>
      </div>
    </SettingsRow>
  );
}

export function WorkspaceSection({
  workspaceId,
  offline,
  focusTarget = null,
  onFocusHandled,
}: {
  workspaceId: string;
  offline: boolean;
  /** `?section=workspace&focus=`로 들어왔을 때 맞출 카드(#8092). */
  focusTarget?: string | null;
  onFocusHandled?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const query = useQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });

  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{
    slug?: string;
    name?: string;
  }>({});
  const [created, setCreated] = useState<CreatedWorkspace | null>(null);
  const createdRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // 한 번만 보이는 값의 규칙(웹훅 발급 카드와 같다). 이 카드는 만들기 폼 **아래**에 서서 접힌 곳에
  // 뜰 수 있고, 그 순간이 새 ID를 볼 수 있는 유일한 순간이다: 나타나는 즉시 초점을 옮기고 화면
  // 안으로 가져온다.
  useEffect(() => {
    if (created && createdRef.current) {
      createdRef.current.focus({ preventScroll: true });
      createdRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [created]);

  function dismissCreated() {
    setCreated(null);
    nameInputRef.current?.focus();
  }

  const create = useMutation({
    mutationFn: () => createWorkspace(normalizeSlug(slug), name.trim()),
    onSuccess: (result) => {
      setCreated(result);
      setSlug("");
      setName("");
      setFieldErrors({});
    },
    onError: (error) => {
      if (isSlugConflict(error)) {
        setFieldErrors({ slug: formatMessage("settings.workspace.slugTaken") });
      }
    },
  });

  const creating = create.isPending;

  // 카드가 떠 있는 동안, 그리고 요청이 날아가는 동안에도 Esc는 아무 일도 하지 않는다. 삼키지 않으면
  // 설정 셸이 그 Esc로 라우트를 닫고, 다시 볼 수 없는 ID가 확인 한 번 없이 사라진다(웹훅 발급 카드
  // R2 신규 H와 같은 실패). 요청 중에 닫으면 워크스페이스는 만들어졌는데 카드는 한 번도 그려지지
  // 않는다(design-review 2차 M-A, 실측). 나가는 길은 이 카드가 이름으로 갖고 있다: 「닫기」.
  useEscapeGuard(created !== null || creating);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    // 잠금이 `aria-disabled` 라 클릭도 Enter 도 막지 않는다 (그것이 요점이다 —
    // 초점을 잃지 않는다). 막는 일은 핸들러가 지고, 버튼이 아니라 폼이 지는
    // 이유는 슬러그 칸에서 누른 Enter 도 같은 쓰기를 내기 때문이다 (#1541).
    if (offline || creating) return;
    const errors = {
      slug: slugError(slug) ?? undefined,
      name: workspaceNameError(name) ?? undefined,
    };
    setFieldErrors(errors);
    if (errors.slug || errors.name) return;
    setCreated(null);
    create.mutate();
  }

  return (
    <div className="flex min-w-0 flex-col gap-8" data-testid="workspace-page">
      <SettingsSection
        title={formatMessage("settings.workspace.generalTitle")}
        description={formatMessage("settings.workspace.generalDescription")}
        testId="workspace-card"
      >
        {query.isPending && (
          <CardBody>
            <Skeleton ready={false} rows={3} />
          </CardBody>
        )}
        {query.isError && (
          <CardBody>
            <InlineBanner
              message={formatMessage(errorMessageKey(query.error))}
              actionLabel={formatMessage("common.action.retry")}
              onAction={() => void query.refetch()}
              separator={false}
              className="px-0"
              testId="workspace-error"
            />
          </CardBody>
        )}
        {query.data && (
          <>
            <WorkspaceRenameField
              workspaceId={workspaceId}
              name={query.data.name}
              updatedAtMs={query.data.updatedAtMs}
              offline={offline}
            />
            <WorkspaceAvatarField
              workspaceId={workspaceId}
              avatarUrl={query.data.avatarUrl}
              offline={offline}
            />
            <SettingsRow label={formatMessage("settings.workspace.slugLabel")} keep>
              <span
                className="min-w-0 break-all font-mono text-body text-ink-muted"
                data-numeric=""
              >
                {query.data.slug}
              </span>
            </SettingsRow>
            <WorkspaceIdRow
              id={query.data.id}
              valueTestId="workspace-id"
              copyTestId="workspace-id-copy"
            />
          </>
        )}
        {/* 조회가 성공하면 워크스페이스 ID 바로 다음 줄이다(설명이 가리키는 ID). 읽는 중 · 실패에도 선다. */}
        <ServerAddressRow />
      </SettingsSection>

      <WordFilterCard workspaceId={workspaceId} offline={offline} />

      <WorkspaceUnfurlSetting workspaceId={workspaceId} offline={offline} />

      <TeamAiSetting workspaceId={workspaceId} offline={offline} />

      <AgentInitiativeSetting workspaceId={workspaceId} offline={offline} />

      <MemberRegistrationSetting
        workspaceId={workspaceId}
        offline={offline}
        focusOnReady={focusTarget === "member-registration"}
        onFocusHandled={onFocusHandled}
      />

      {query.data && (
        <WorkspaceDefaultAppearanceCard
          workspaceId={workspaceId}
          defaultAppearance={query.data.defaultAppearance}
          offline={offline}
        />
      )}

      {query.data && (
        <RoleLabelsEditor
          workspaceId={workspaceId}
          labels={query.data.roleLabels}
          offline={offline}
        />
      )}

      {query.data && (
        <WelcomeKickoffEditor
          workspaceId={workspaceId}
          agentMemberId={query.data.welcomeAgentMemberId}
          prompt={query.data.welcomePrompt}
          offline={offline}
        />
      )}

      <SettingsSection
        title={formatMessage("settings.workspace.createTitle")}
        // 레일 「+」 창의 만들기 걸음과 같은 문장이다(같은 사전 키, #5785).
        description={formatMessage("workspace.create.lead")}
        testId="workspace-create-card"
      >
        {create.isError && isOperatorDenied(create.error) ? (
          <CardBody>
            <OperatorNotice
              bare
              who={formatMessage("workspace.create.operatorOnly")}
              contact={formatMessage("settings.workspace.createContact")}
            />
          </CardBody>
        ) : (
          <form
            className="flex min-w-0 flex-col divide-y divide-line"
            onSubmit={submit}
            data-testid="workspace-create-form"
          >
            <div className="px-4 py-3">
              <Field
                label={formatMessage("settings.workspace.nameLabel")}
                htmlFor="workspace-name"
                hint={formatMessage("settings.workspace.createNameHint")}
                error={fieldErrors.name}
              >
                <Input
                  id="workspace-name"
                  name="name"
                  ref={nameInputRef}
                  value={name}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  aria-describedby={
                    fieldErrors.name ? "workspace-name-error" : undefined
                  }
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
            </div>
            <div className="px-4 py-3">
              <Field
                label={formatMessage("settings.workspace.slugLabel")}
                htmlFor="workspace-slug"
                hint={formatMessage("workspace.create.slugHint")}
                error={fieldErrors.slug}
              >
                <Input
                  id="workspace-slug"
                  name="slug"
                  value={slug}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={fieldErrors.slug ? true : undefined}
                  aria-describedby={
                    fieldErrors.slug ? "workspace-slug-error" : undefined
                  }
                  onChange={(e) => setSlug(e.target.value)}
                />
              </Field>
            </div>
            {offline && (
              <div className="px-4 py-3">
                <p
                  className="text-meta text-ink-muted"
                  data-testid="workspace-create-offline"
                >
                  <BlockedReason frame="createWorkspace" />
                </p>
              </div>
            )}
            {create.isError && !isSlugConflict(create.error) && (
              <div className="px-4 py-3">
                <p className="text-meta text-danger" role="alert">
                  {formatMessage(errorMessageKey(create.error))}
                </p>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
              {/* 낱말을 갈면서 그 낱말을 native `disabled` 로 함께 흐리고 있었다
                  (#1541) — 만들기를 누른 사람 앞에서 「만드는 중」이 opacity-50
                  아래로 들어가고, 방금 Enter 를 누른 손에서 초점이 <body> 로
                  떨어졌다. 진행은 `aria-busy` 와 낱말이, 잠금은 오프라인 하나가
                  진다. 프로필의 「워크스페이스 나가기」와 같은 문법이다. */}
              <Button
                type="submit"
                size="sm"
                aria-disabled={offline || undefined}
                aria-busy={creating || undefined}
                className={cn(offline && "opacity-50")}
                data-testid="workspace-create"
              >
                {creating ? formatMessage("common.state.creating") : formatMessage("settings.workspace.createSubmit")}
              </Button>
            </div>
          </form>
        )}
      </SettingsSection>

      {created && (
        <div
          ref={createdRef}
          tabIndex={-1}
          role="group"
          aria-label={formatMessage("settings.workspace.created", { name: created.name })}
          className="-my-1 rounded-lg py-1 focus-visible:focus-ring"
          data-testid="workspace-created"
        >
          <SettingsSection
            title={formatMessage("settings.workspace.created", { name: created.name })}
            description={formatMessage(NEW_WORKSPACE_ID_ONCE_NOTICE_KEY)}
          >
            <WorkspaceIdRow
              id={created.workspaceId}
              valueTestId="workspace-created-id"
              copyTestId="workspace-created-copy"
              strong
            />
            <SettingsRow label={formatMessage("settings.workspace.slugLabel")} keep>
              <span
                className="min-w-0 break-all font-mono text-meta text-ink-muted"
                data-numeric=""
              >
                {created.slug}
              </span>
            </SettingsRow>
            {/* 방법은 값 뒤, 경고(카드 위 설명)는 값 앞: 레일 패널과 같은 자리다. */}
            <div
              className="break-keep px-4 py-3 text-meta text-ink-muted"
              data-testid="workspace-created-guide"
            >
              {formatNewWorkspaceEntryGuide(formatMessage)}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
              <Button
                type="button"
                size="sm"
                className="tap-target"
                onClick={dismissCreated}
                data-testid="workspace-created-done"
              >
                {formatMessage("common.action.close")}
              </Button>
            </div>
          </SettingsSection>
        </div>
      )}
    </div>
  );
}
