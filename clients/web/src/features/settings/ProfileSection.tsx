import { useEffect, useRef, useState, type FocusEvent, type FormEvent } from "react";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useQueryClient } from "@tanstack/react-query";
import { changeMyProfile } from "@momo/core/lib/api";
import {
  displayNameFieldError,
  displayNameSaveMessage,
  handleFieldError,
  handleSaveMessage,
  normalizeHandle,
} from "@momo/core/features/settings/model";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { InlineBanner } from "@/features/common/States";
import { HandleField } from "@/features/profile/shared/HandleField";
import { SaveFailedLine } from "@/features/profile/shared/SaveFailedLine";
import {
  isField400,
  isHandleTaken,
} from "@/features/profile/shared/identityCopy";
import { recordOwnerOnboardingSettingsSave } from "@/features/profile/shared/onboardingSettingsSave";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { LeaveWorkspaceRow } from "./LeaveWorkspaceRow";
import { Field, SaveButton } from "./SettingsFields";
import { ProfileHero } from "./shell/ProfileHero";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";
import { LanguageRow } from "./LanguageRow";
import { BlockedReason } from "@/features/common/BlockedReason";

// Design Read: settings / Profile for internal team users on web+Tauri,
// density 7/10, motion 2/10.
//
// 프로필과 계정은 한 페이지다(#3578 S2, owner 결재 2026-10-07): 히어로(얼굴·이름·사진),
// 프로필 폼 카드, 계정 정보 카드, 로그인 카드, 맨 아래 워크스페이스 나가기 위험 행.
// 옛 「계정」 페이지(`?section=account`)는 이 페이지의 별칭이다(`settingsNav`).
//
// 표시 이름과 핸들(E2)을 S1과 같이 한 폼·한 PATCH로 저장한다. 아바타는
// 사진은 별도 저장 단추 없이 고르는 즉시 올리고(ProfileAvatarField, #3277),
// 이름·핸들 폼과 독립이다. 검증은 제출/blur.
// 성공 시에만 roster와 세션을 갱신한다 (낙관 갱신 없음).

export function ProfileSection({ offline }: { offline: boolean }) {
  const formatMessage = useFormatMessage();
  const { session, workspaceId, replaceSessionMember, logout } = useSession();
  const { directory } = useDirectory(workspaceId);
  const client = useQueryClient();
  const me = memberFor(directory, session.member.id);
  const savedName = session.member.displayName;
  const shownName = me?.displayName ?? savedName;
  const savedHandle = me?.handle ?? session.member.handle;
  const [draft, setDraft] = useState(savedName);
  const [handleDraft, setHandleDraft] = useState(savedHandle);
  const [busy, setBusy] = useState(false);
  const [displayError, setDisplayError] = useState<string | null>(null);
  const [handleError, setHandleError] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const saveStarted = useRef(false);
  // 서버가 거절한 핸들(정규화 값). 값이 그대로인 동안 blur의 로컬 검사가 서버 오류를 덮지 않는다.
  const serverRejectedHandle = useRef<string | null>(null);
  const displayInputRef = useRef<HTMLInputElement>(null);
  const handleInputRef = useRef<HTMLInputElement>(null);
  const failedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraft(savedName);
  }, [savedName]);

  useEffect(() => {
    setHandleDraft(savedHandle);
  }, [savedHandle]);

  useEffect(() => {
    if (!saveFailed) return;
    failedRef.current?.focus({ preventScroll: true });
  }, [saveFailed]);

  const displayDirty = draft !== savedName;
  const handleDirty = normalizeHandle(handleDraft) !== savedHandle;
  const dirty = displayDirty || handleDirty;
  const canSave = !offline && !busy && dirty;

  const handleDisplayBlur = (event: FocusEvent<HTMLInputElement>) => {
    if (!displayDirty) return;
    const next = event.relatedTarget;
    if (next instanceof HTMLElement && next.closest('[data-testid="profile-save"]')) {
      return;
    }
    setDisplayError(displayNameFieldError(draft));
  };

  const handleHandleBlur = (event: FocusEvent<HTMLInputElement>) => {
    if (!handleDirty) return;
    const next = event.relatedTarget;
    if (next instanceof HTMLElement && next.closest('[data-testid="profile-save"]')) {
      return;
    }
    if (handleError && serverRejectedHandle.current === normalizeHandle(handleDraft)) {
      return;
    }
    setHandleError(handleFieldError(handleDraft));
  };

  const focusFirstInvalid = (nextDisplay: string | null, nextHandle: string | null) => {
    if (nextDisplay) {
      displayInputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (nextHandle) {
      handleInputRef.current?.focus({ preventScroll: true });
    }
  };

  async function save() {
    if (!canSave || saveStarted.current) return;
    const nextDisplayError = displayDirty ? displayNameFieldError(draft) : null;
    const nextHandleError = handleDirty ? handleFieldError(handleDraft) : null;
    setDisplayError(nextDisplayError);
    setHandleError(nextHandleError);
    setSaveFailed(false);
    setSaved(false);
    if (nextDisplayError || nextHandleError) {
      focusFirstInvalid(nextDisplayError, nextHandleError);
      return;
    }
    saveStarted.current = true;
    setBusy(true);
    try {
      const patch: { displayName?: string; handle?: string } = {};
      if (displayDirty) patch.displayName = draft.trim();
      if (handleDirty) patch.handle = normalizeHandle(handleDraft);
      const member = await changeMyProfile(workspaceId, patch);
      await client.invalidateQueries({ queryKey: ["roster", workspaceId] });
      replaceSessionMember(member);
      setDraft(member.displayName);
      setHandleDraft(member.handle);
      setSaved(true);
      recordOwnerOnboardingSettingsSave("profile");
    } catch (failure) {
      if (
        isHandleTaken(failure) ||
        (isField400(failure) && failure.message.toLowerCase().includes("handle"))
      ) {
        serverRejectedHandle.current = normalizeHandle(handleDraft);
        setHandleError(handleSaveMessage(failure));
        handleInputRef.current?.focus({ preventScroll: true });
        return;
      }
      if (
        isField400(failure) &&
        failure.message.toLowerCase().includes("displayname")
      ) {
        setDisplayError(displayNameSaveMessage(failure));
        displayInputRef.current?.focus({ preventScroll: true });
        return;
      }
      setSaveFailed(true);
    } finally {
      saveStarted.current = false;
      setBusy(false);
    }
  }

  /** 「다시」는 누르면 사라진다. 초점이 문서로 떨어지지 않게 고친 칸으로 먼저 옮긴다. */
  const retry = () => {
    (displayDirty ? displayInputRef : handleInputRef).current?.focus({ preventScroll: true });
    void save();
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void save();
  };

  return (
    <>
      <ProfileHero
        workspaceId={workspaceId}
        me={me ?? null}
        name={shownName}
        handle={savedHandle}
        offline={offline}
      />
      {offline ? (
        <InlineBanner
          tone="neutral"
          message={<BlockedReason frame="changeProfile" />}
          messageId="profile-offline-reason"
          testId="profile-offline-banner"
        />
      ) : null}
      <SettingsSection
        title={formatMessage("settings.profile.title")}
        description={formatMessage("settings.profile.description")}
        testId="profile-card"
      >
        <LanguageRow />
        <form className="flex min-w-0 flex-col divide-y divide-line" onSubmit={handleSubmit}>
          <div className="px-4 py-3">
            <Field
              label={formatMessage("settings.profile.displayNameLabel")}
              htmlFor="profile-display-name"
              error={displayError}
              reserveError
            >
              <Input
                ref={displayInputRef}
                id="profile-display-name"
                name="displayName"
                value={draft}
                autoComplete="nickname"
                disabled={offline}
                aria-invalid={displayError ? true : undefined}
                aria-describedby={
                  [
                    offline ? "profile-offline-reason" : null,
                    displayError ? "profile-display-name-error" : null,
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
                data-testid="profile-display-name"
                onChange={(event) => {
                  setDraft(event.currentTarget.value);
                  setDisplayError(null);
                  setSaveFailed(false);
                }}
                onBlur={handleDisplayBlur}
              />
            </Field>
          </div>
          <div className="px-4 py-3">
            <HandleField
              id="profile-handle"
              value={handleDraft}
              onChange={(value) => {
                setHandleDraft(value);
                setHandleError(null);
                setSaveFailed(false);
              }}
              onBlur={handleHandleBlur}
              error={handleError}
              errorId="profile-handle-error"
              describedBy={offline ? "profile-offline-reason" : undefined}
              testId="profile-handle"
              errorTestId="profile-handle-error"
              previewTestId="profile-handle-preview"
              offline={offline}
              inputRef={handleInputRef}
              reserveErrorSlot
              label={<span className="text-meta text-ink-muted">{formatMessage("settings.profile.handleLabel")}</span>}
            />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 px-4 py-3">
            <div className="min-w-0">
              {saveFailed ? (
                <div ref={failedRef} tabIndex={-1} className="rounded-sm focus-visible:focus-ring">
                  <SaveFailedLine
                    message={formatMessage("settings.profile.saveFailed")}
                    onRetry={canSave ? retry : undefined}
                    testId="profile-save-error"
                  />
                </div>
              ) : null}
              <p role="status" className="text-meta text-ink-muted" data-testid="profile-saved">
                {saved && !dirty ? formatMessage("settings.profile.saved") : null}
              </p>
            </div>
            <SaveButton
              label={formatMessage("settings.profile.save")}
              busyLabel={formatMessage("common.state.saving")}
              canSave={canSave}
              busy={busy}
              size="default"
              onSave={() => {
                void save();
              }}
              testId="profile-save"
            />
          </div>
        </form>
      </SettingsSection>

      <SettingsSection
        title={formatMessage("settings.profile.accountTitle")}
        description={formatMessage("settings.profile.accountDescription")}
        testId="profile-account-card"
      >
        <SettingsRow label={formatMessage("settings.profile.workspaceIdLabel")} stack>
          <p className="min-w-0 break-all font-mono text-meta text-ink-muted" data-numeric="">
            {workspaceId}
          </p>
        </SettingsRow>
        <SettingsRow label={formatMessage("settings.profile.memberIdLabel")} stack>
          <p className="min-w-0 break-all font-mono text-meta text-ink-muted" data-numeric="">
            {session.member.id}
          </p>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title={formatMessage("settings.profile.loginTitle")} testId="profile-login-card">
        <SettingsRow
          label={formatMessage("settings.profile.logoutLabel")}
          description={formatMessage("settings.profile.logoutDescription")}
        >
          <Button
            variant="secondary"
            size="sm"
            className="tap-target"
            onClick={() => logout()}
            data-testid="logout"
          >
            {formatMessage("settings.profile.logoutLabel")}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title={formatMessage("settings.profile.leaveTitle")} testId="profile-danger-card">
        <LeaveWorkspaceRow workspaceId={workspaceId} offline={offline} />
      </SettingsSection>
    </>
  );
}
