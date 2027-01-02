import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { renameAgent, type RosterMember } from "@momo/core/lib/api";
import { visibleCustomStatus } from "@momo/core/features/presence/customStatus";
import { AI_AGENTS_PANE_KEYS } from "@momo/core/features/ai/aiHubModel";
import { isDefaultIdentity } from "@momo/core/features/workspace/avatar";
import { Card } from "@/design/ui/card";
import { Input } from "@/design/ui/input";
import { useSession } from "@/app/session";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { SaveFailedLine } from "@/features/profile/shared/SaveFailedLine";
import { SaveButton } from "@/features/settings/SettingsFields";
import { ProfileAvatarField } from "@/features/settings/ProfileAvatarField";
import { AgentProductRow } from "@/features/hostedAgents/AgentProductChoice";
import { hostedWorkspaceQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { renameDraftState, renameErrorCopy } from "./identityCardModel";
import { BlockedReason } from "@/features/common/BlockedReason";

// 에이전트 › 프로필 탭 맨 위 「프로필 카드」 (#3821, 확정 시안 3 A). 얼굴과 이름 아래에, 이름을 바꿀 수 있는 사람
// (소유자와 admin)에게는 열린 칸과 「프로필 저장」이 선다(`PATCH /agents/{agent}`). 사진은 서버가
// 받을 때만 내 사진과 같은 부품으로 바꾸고(#8092), 한 줄 소개 · 상태 문구를 사람이 바꾸는 서버 경로는 아직 없어(#3823) 보이기만 한다. 비어 있는 값은 칸을 비우지 않고 왜 비었는지 말한다.

function expiryLabel(expiresAtMs: number): string {
  return new Date(expiresAtMs).toLocaleString("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export type TeamProfileChangeNoticeView =
  | { status: "hidden" }
  | { status: "empty" }
  | { status: "loading" }
  | { status: "ready"; summaryLine: string }
  | { status: "error"; retry: () => void };

export function AgentIdentityCard({
  agent,
  canEdit,
  offline,
  ownerName,
  brainLabel,
  profileChangeNotice,
}: {
  agent: RosterMember;
  canEdit: boolean;
  offline: boolean;
  /** 관리하는 사람. 팀이 함께 쓰는 기본 신원이거나 모르면 없다. */
  ownerName?: string | null;
  /** 「쓰는 AI」: 팀 API 키 · 개인 구독 · 외부 서비스. 아직 모르면(읽는 중) 줄이 서지 않는다. */
  brainLabel?: string | null;
  profileChangeNotice?: TeamProfileChangeNoticeView;
}) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  // 코메토의 얼굴은 배포 묶음의 것이라 여기서 바꾸지 않는다.
  const photoEditable = useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.agentAvatarEditable === true && !isDefaultIdentity(agent);
  const nameInput = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const retryFocusRef = useRef(false);
  const noticeStatus = profileChangeNotice?.status ?? "hidden";
  useEffect(() => {
    if (!retryFocusRef.current || noticeStatus === "loading") return;
    retryFocusRef.current = false;
    if (noticeStatus === "ready") noticeRef.current?.focus();
    else if (noticeStatus === "error") noticeRef.current?.querySelector("button")?.focus();
    else (nameInput.current ?? cardRef.current)?.focus();
  }, [noticeStatus]);
  /** `null` 이면 손대지 않았다: 명부의 이름이 바뀌면 칸도 따라간다. */
  const [draft, setDraft] = useState<string | null>(null);
  // 단추의 누르기와 폼의 제출이 한 번에 둘 다 온다. 상태가 다시 그려지기 전의 둘째를 막는다.
  const sending = useRef(false);
  const rename = useMutation({
    mutationFn: (name: string) => renameAgent(workspaceId, agent.id, name),
    onSettled: () => {
      sending.current = false;
    },
    onSuccess: (member) => {
      client.setQueryData<RosterMember[]>(rosterQueryKey(workspaceId), (rows) =>
        rows?.map((row) =>
          row.id.toLowerCase() === agent.id.toLowerCase()
            ? { ...row, displayName: member.displayName }
            : row
        )
      );
      setDraft(null);
    },
  });
  const state = renameDraftState(draft ?? agent.displayName, agent.displayName);
  const canSave = state.savable && !offline;
  const refused = rename.isError ? renameErrorCopy(rename.error) : null;
  const status = visibleCustomStatus(agent, Date.now());
  const tagline = agent.tagline?.trim() ?? "";

  function save() {
    if (!canSave || sending.current) return;
    sending.current = true;
    rename.mutate(state.name);
  }

  /** 「다시」는 누르면 사라진다. 초점이 문서로 떨어지지 않게 칸으로 먼저 옮긴다. */
  function retry() {
    nameInput.current?.focus();
    save();
  }

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      className="flex flex-col gap-3"
      aria-label="에이전트 프로필 카드"
      data-testid="agent-identity-card"
    >
      <div className="flex items-start gap-3">
        <MemberAvatar member={agent} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <h3
              className="min-w-0 break-words text-heading font-semibold text-ink"
              data-testid="agent-identity-name"
            >
              {agent.displayName}
            </h3>
            <span className="text-meta text-ink-muted">@{agent.handle}</span>
          </div>
          {ownerName ? (
            <p className="break-keep text-meta text-ink-muted" data-testid="agent-identity-owner">
              {formatMessage("chat.info.owner", { name: ownerName })}
            </p>
          ) : null}
          <AgentProductRow agent={agent} offline={offline} />
        </div>
      </div>
      {canEdit ? (
        <Card className="flex flex-col gap-4 p-4">
          {photoEditable && (
            <ProfileAvatarField
              workspaceId={workspaceId}
              me={agent}
              agentId={agent.id}
              offline={offline}
              offlineReasonId="agent-identity-offline"
            />
          )}
          <form
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              save();
            }}
            className="flex min-w-0 flex-col gap-4"
            noValidate
          >
            <div className="flex min-w-0 flex-col gap-1">
              <label className="text-meta text-ink-muted" htmlFor="agent-identity-name">
                {formatMessage("settings.profile.displayNameLabel")}
              </label>
              <Input
                ref={nameInput}
                id="agent-identity-name"
                value={draft ?? agent.displayName}
                maxLength={100}
                disabled={offline}
                readOnly={rename.isPending}
                autoComplete="off"
                aria-invalid={refused !== null || undefined}
                aria-describedby={
                  offline ? "agent-identity-offline" : refused !== null ? "agent-identity-error" : undefined
                }
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (rename.isError || rename.isSuccess) rename.reset();
                }}
                data-testid="agent-identity-name-input"
              />
            </div>
            {tagline !== "" ? (
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-meta text-ink-muted">{formatMessage("settings.profile.taglineLabel")}</p>
                <p className="min-w-0 whitespace-pre-wrap break-words text-body text-ink" data-testid="agent-identity-tagline">
                  {tagline}
                </p>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
              {offline ? (
                <p id="agent-identity-offline" className="text-meta text-ink-muted">
                  <BlockedReason frame="saveIt" />
                </p>
              ) : null}
              <div className="min-w-0">
                {rename.isError ? (
                  <SaveFailedLine
                    message={refused ?? formatMessage("settings.profile.saveFailed")}
                    messageId="agent-identity-error"
                    onRetry={refused === null && canSave ? retry : undefined}
                    testId="agent-identity-error"
                  />
                ) : null}
                <p role="status" className="text-meta text-ink-muted" data-testid="agent-identity-saved">
                  {rename.isSuccess ? formatMessage("settings.profile.saved") : null}
                </p>
              </div>
              <SaveButton
                label={formatMessage("settings.profile.save")}
                canSave={canSave}
                busy={rename.isPending}
                size="default"
                onSave={save}
                testId="agent-identity-save"
              />
            </div>
          </form>
        </Card>
      ) : null}
      {profileChangeNotice && (profileChangeNotice.status === "loading" || profileChangeNotice.status === "error" || profileChangeNotice.status === "ready") && (
        <div ref={noticeRef} tabIndex={-1} role="region" aria-label={formatMessage("directory.profileChangeNotice.regionLabel")} className="min-w-0 rounded-lg focus-visible:focus-ring" data-testid="agent-profile-change-notice-region">
          {profileChangeNotice.status === "loading" ? (
            <div role="status" data-testid="agent-profile-change-notice-loading">
              <span className="sr-only">{formatMessage("directory.profileChangeNotice.loading")}</span>
              <Skeleton ready={false} rows={1} />
            </div>
          ) : profileChangeNotice.status === "error" ? (
            <InlineBanner variant="band" tone="error" quiet message={formatMessage("directory.profileChangeNotice.loadFailed")} actionLabel={formatMessage("directory.profileChangeNotice.retry")} actionAriaLabel={formatMessage("directory.profileChangeNotice.retryLabel")} onAction={() => { retryFocusRef.current = true; profileChangeNotice.retry(); }} testId="agent-profile-change-notice-error" />
          ) : (
            <InlineBanner variant="band" tone="neutral" message={profileChangeNotice.summaryLine} testId="agent-profile-change-notice" />
          )}
        </div>
      )}
      <dl className="flex flex-col gap-2 text-body">
        {brainLabel !== undefined && (
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">{formatMessage(AI_AGENTS_PANE_KEYS.columns.brain)}</dt>
            <dd className="col-span-2 min-w-0 break-words text-ink" data-testid="agent-identity-brain">
              {brainLabel ?? formatMessage(AI_AGENTS_PANE_KEYS.unknownBrain)}
            </dd>
          </div>
        )}
        {canEdit ? null : (
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">{formatMessage("settings.profile.taglineLabel")}</dt>
            <dd
              className="col-span-2 min-w-0 whitespace-pre-wrap break-words text-ink"
              data-testid="agent-identity-tagline"
            >
              {tagline !== "" ? tagline : "아직 소개가 없어요."}
            </dd>
          </div>
        )}
        <div className="grid grid-cols-3 gap-2">
          <dt className="min-w-0 text-ink-muted">상태 문구</dt>
          <dd
            className="col-span-2 min-w-0 break-words text-ink"
            data-testid="agent-identity-status"
          >
            {status === null ? (
              "설정된 상태 문구가 없어요."
            ) : (
              <>
                {status.emoji !== undefined && (
                  <span aria-hidden="true">{status.emoji} </span>
                )}
                {status.text}
                {agent.statusExpiresAtMs !== undefined && (
                  <span className="block text-meta text-ink-muted">
                    {expiryLabel(agent.statusExpiresAtMs)}까지
                  </span>
                )}
              </>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}
