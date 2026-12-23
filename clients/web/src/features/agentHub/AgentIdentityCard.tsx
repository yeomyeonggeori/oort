import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { renameAgent, type RosterMember } from "@momo/core/lib/api";
import { visibleCustomStatus } from "@momo/core/features/presence/customStatus";
import { AI_AGENTS_PANE_KEYS } from "@momo/core/features/ai/aiHubModel";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { Input } from "@/design/ui/input";
import { useSession } from "@/app/session";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { renameDraftState, renameErrorCopy } from "./identityCardModel";
import { BlockedReason } from "@/features/common/BlockedReason";

// 에이전트 › 프로필 탭 맨 위 「프로필 카드」 (#3821). 사진 · 표시 이름 · 소개 · 상태 문구를
// 한 판에 둔다. 이름은 소유자와 admin이 여기서 바꾼다(`PATCH /agents/{agent}`).
// 사진 · 소개 · 상태 문구를 사람이 바꾸는 서버 경로는 아직 없어(#3823) 읽기 전용이고,
// 그 사실을 편집할 수 있는 사람에게만 한 줄로 말한다. 비어 있는 값은 칸을 비우지 않고
// 왜 비었는지 말한다.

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
  brainLabel,
  profileChangeNotice,
}: {
  agent: RosterMember;
  canEdit: boolean;
  offline: boolean;
  /** 「쓰는 AI」: 팀 API 키 · 개인 구독 · 외부 서비스. 아직 모르면(읽는 중) 줄이 서지 않는다. */
  brainLabel?: string | null;
  profileChangeNotice?: TeamProfileChangeNoticeView;
}) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  // 편집이 끝나면 입력이 사라지므로 포커스를 열었던 버튼으로 돌려 준다(키보드 길).
  const editButton = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const retryFocusRef = useRef(false);
  const noticeStatus = profileChangeNotice?.status ?? "hidden";
  useEffect(() => {
    if (!retryFocusRef.current || noticeStatus === "loading") return;
    retryFocusRef.current = false;
    if (noticeStatus === "ready") noticeRef.current?.focus();
    else if (noticeStatus === "error") noticeRef.current?.querySelector("button")?.focus();
    else (editButton.current ?? cardRef.current)?.focus();
  }, [noticeStatus]);
  const closeEditor = () => {
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.focus());
  };
  const [draft, setDraft] = useState(agent.displayName);
  const rename = useMutation({
    mutationFn: (name: string) => renameAgent(workspaceId, agent.id, name),
    onSuccess: (member) => {
      client.setQueryData<RosterMember[]>(rosterQueryKey(workspaceId), (rows) =>
        rows?.map((row) =>
          row.id.toLowerCase() === agent.id.toLowerCase()
            ? { ...row, displayName: member.displayName }
            : row
        )
      );
      closeEditor();
    },
  });
  const state = renameDraftState(draft, agent.displayName);
  const status = visibleCustomStatus(agent, Date.now());
  const tagline = agent.tagline?.trim() ?? "";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!state.savable || rename.isPending || offline) return;
    rename.mutate(state.name);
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
          {editing ? (
            <form onSubmit={submit} className="flex flex-col gap-2" noValidate>
              <label className="text-meta text-ink-muted" htmlFor="agent-identity-name">
                표시 이름
              </label>
              <Input
                id="agent-identity-name"
                value={draft}
                maxLength={100}
                autoFocus
                aria-invalid={rename.isError || undefined}
                aria-describedby={rename.isError ? "agent-identity-error" : undefined}
                onChange={(event) => setDraft(event.target.value)}
                data-testid="agent-identity-name-input"
              />
              <p className="text-meta text-ink-muted">
                멘션 이름(@{agent.handle})은 그대로예요.
              </p>
              {offline && (
                <p className="text-meta text-ink-muted">
                  <BlockedReason frame="saveIt" />
                </p>
              )}
              {rename.isError && (
                <InlineBanner
                  separator={false}
                  message={renameErrorCopy(rename.error)}
                  messageId="agent-identity-error"
                  testId="agent-identity-error"
                />
              )}
              <ButtonRow>
                <Button
                  type="submit"
                  size="sm"
                  disabled={!state.savable || rename.isPending || offline}
                  aria-busy={rename.isPending || undefined}
                  data-testid="agent-identity-save"
                >
                  {rename.isPending ? "저장 중" : "이름 저장"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={rename.isPending}
                  onClick={() => {
                    rename.reset();
                    setDraft(agent.displayName);
                    closeEditor();
                  }}
                >
                  취소
                </Button>
              </ButtonRow>
            </form>
          ) : (
            <>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <h3
                  className="min-w-0 break-words text-heading font-semibold text-ink"
                  data-testid="agent-identity-name"
                >
                  {agent.displayName}
                </h3>
                <span className="text-meta text-ink-muted">@{agent.handle}</span>
              </div>
              {canEdit && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  ref={editButton}
                  className="self-start"
                  disabled={offline}
                  onClick={() => {
                    setDraft(agent.displayName);
                    setEditing(true);
                  }}
                  data-testid="agent-identity-edit"
                >
                  이름 바꾸기
                </Button>
              )}
              {offline && canEdit && (
                <p className="text-meta text-ink-muted">
                  <BlockedReason frame="changeIt" />
                </p>
              )}
            </>
          )}
        </div>
      </div>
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
        <div className="grid grid-cols-3 gap-2">
          <dt className="min-w-0 text-ink-muted">소개</dt>
          <dd
            className="col-span-2 min-w-0 whitespace-pre-wrap break-words text-ink"
            data-testid="agent-identity-tagline"
          >
            {tagline !== "" ? tagline : "아직 소개가 없어요."}
          </dd>
        </div>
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
      {canEdit && (
        <p className="text-meta text-ink-muted" data-testid="agent-identity-readonly-note">
          사진, 소개, 상태 문구는 아직 에이전트가 직접 바꿔요. 사람이 바꾸는 기능은 준비 중이에요.
        </p>
      )}
    </section>
  );
}
