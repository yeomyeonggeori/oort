import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronRight, UserPlus } from "lucide-react";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import { LOCAL_AGENT_REENTRY_PATH } from "@momo/core/features/commands/registry";
import { LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import {
  IDENTITY_NAME_KEY,
  numberedIdentitySeed,
} from "@momo/core/features/hostedAgents/externalPresets";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { ListRow } from "@/design/ui/list-row";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { ToolMarkTile } from "@/features/aiHub/tools/toolCardParts";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useOffline } from "@/features/common/useOffline";
import { CallComettoBand } from "@/features/defaultIdentity/CallComettoBand";
import { ComettoTile } from "@/features/defaultIdentity/ComettoTile";
import { useCallCometto } from "@/features/defaultIdentity/useCallCometto";
import { AgentBrandTile } from "@/features/hostedAgents/AgentBrandTile";
import { HostedAgentWizard } from "@/features/hostedAgents/HostedAgentWizard";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { IssuedInviteCard } from "@/features/settings/IssuedInviteCard";
import { INVITE_CREATE_BUSY_KEY, INVITE_CREATE_LABEL_KEY } from "@/features/settings/inviteLabels";
import { inviteIssueErrorCopy } from "@/features/settings/inviteIssueError";
import { useIssueInvite } from "@/features/settings/useIssueInvite";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// 멤버 화면의 「멤버 추가」 (#8124, 시안 1-5 owner 확정 2026-12-22): 사람 / 에이전트.
//
// 새 길을 만들지 않고 지금 있는 길로 잇는다.
//   사람      초대 링크(설정 › 멤버와 초대와 같은 발급). 멤버 역할, 7일, 열 명까지. 소유자 · 관리자만.
//   에이전트  코메토 부르기(없는 곳의 소유자 · 관리자에게만, #8182) / 내 컴퓨터의 Claude Code → 에이전트 연결 장 / 그록봇 · 다른 에이전트 → 연결 창(소유자 · 관리자만).
//
// 시안의 Hermes 줄은 여기 없다: 채널을 고르지 않고 Hermes를 부르는 초대가 이 서버에 아직 없다(#8079).
// =============================================================================

type Kind = "people" | "agents";

const INVITE_DAYS = 7;
const INVITE_MAX_USES = 10;
const DAY_MS = 86_400_000;

/** 이 사람에게 「멤버 추가」가 서는가. 게스트와 역할을 아직 모르는 사람에게는 서지 않는다. */
function canOpenAddMember(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

export function AddMemberButton({
  role,
  members,
}: {
  role: MembershipRole | undefined;
  members: readonly RosterMember[];
}) {
  const t = useFormatMessage();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [launch, setLaunch] = useState<HostedWizardLaunch | null>(null);
  if (!canOpenAddMember(role)) return null;

  const connect = (presetId: HostedPresetId) => {
    const { number, ...identity } = numberedIdentitySeed(presetId, t(IDENTITY_NAME_KEY[presetId]), members);
    setOpen(false);
    setLaunch({ presetId, ...identity, seedNumber: number, autoAdvance: "create" });
  };

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        size="sm"
        className="shrink-0"
        onClick={() => setOpen(true)}
        data-testid="directory-add-member"
      >
        <UserPlus aria-hidden="true" />
        {t("channels.memberAdd.title")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && (
          <AddMemberPanel
            admin={role === "owner" || role === "admin"}
            opener={triggerRef.current}
            onClose={() => setOpen(false)}
            onConnect={connect}
          />
        )}
      </Dialog>
      <HostedAgentWizard
        open={launch !== null}
        onOpenChange={(next) => {
          if (!next) setLaunch(null);
        }}
        opener={triggerRef.current}
        launch={launch}
      />
    </>
  );
}

function AddMemberPanel({
  admin,
  opener,
  onClose,
  onConnect,
}: {
  admin: boolean;
  opener: DialogFocusTarget | null;
  onClose: () => void;
  onConnect: (presetId: HostedPresetId) => void;
}) {
  const t = useFormatMessage();
  const [kind, setKind] = useState<Kind>("people");
  // 발급한 링크는 한 번만 보인다. 「에이전트」를 보고 돌아와도 남도록 여기서 든다.
  const { workspaceId } = useSession();
  const invite = useIssueInvite(workspaceId);
  return (
    <DialogContent opener={opener} aria-describedby={undefined} data-testid="add-member-dialog">
      <DialogHeader icon={<UserPlus aria-hidden="true" />} title={t("channels.memberAdd.title")} />
      <div className="shrink-0 px-6 pt-3">
        <SegmentedControl<Kind>
          legend={t("hostedAgents.quickAdd.tabsLabel")}
          value={kind}
          onValueChange={setKind}
          options={[
            { value: "people", label: t("hostedAgents.quickAdd.tabPeople") },
            { value: "agents", label: t("hostedAgents.quickAdd.tabAgents") },
          ]}
          className="w-fit"
          testId="add-member-kind"
        />
      </div>
      <DialogBody>
        {kind === "people" ? (
          <PeoplePane admin={admin} workspaceId={workspaceId} invite={invite} />
        ) : (
          <AgentsPane admin={admin} onClose={onClose} onConnect={onConnect} />
        )}
      </DialogBody>
      <DialogFooter
        cancelLabel={t("common.action.close")}
        onCancel={onClose}
        cancelTestId="add-member-dialog-close"
      />
    </DialogContent>
  );
}

function PeoplePane({
  admin,
  workspaceId,
  invite,
}: {
  admin: boolean;
  workspaceId: string;
  invite: ReturnType<typeof useIssueInvite>;
}) {
  const t = useFormatMessage();
  const offline = useOffline();
  const workspace = useGuardedCachedQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });
  const { issued, issuedRef, create } = invite;
  if (!admin) {
    return (
      <p className="break-keep text-body text-ink-muted" data-testid="add-member-invite-locked">
        {t("settings.invite.operatorOnly")}
      </p>
    );
  }
  if (issued) {
    return (
      <div className="overflow-hidden rounded-lg bg-sheet">
        <IssuedInviteCard
          bare
          copyMode="single"
          issued={issued}
          workspaceName={workspace.data?.name ?? "oort"}
          issuedRef={issuedRef}
        />
      </div>
    );
  }
  const failure = create.isError ? inviteIssueErrorCopy(create.error) : null;
  const locked = offline;
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="break-keep text-body text-ink-muted">{t("memberList.add.inviteScope")}</p>
      <Button
        type="button"
        aria-disabled={locked || undefined}
        aria-describedby={locked ? "add-member-invite-offline" : undefined}
        aria-busy={create.isPending || undefined}
        className={cn(locked && "opacity-50")}
        onClick={() => {
          if (locked || create.isPending) return;
          create.mutate({
            role: "member",
            maxUses: INVITE_MAX_USES,
            expiresAtMs: Date.now() + INVITE_DAYS * DAY_MS,
          });
        }}
        data-testid="add-member-invite"
      >
        {t(create.isPending ? INVITE_CREATE_BUSY_KEY : INVITE_CREATE_LABEL_KEY)}
      </Button>
      {locked ? (
        <p id="add-member-invite-offline" className="break-keep text-meta text-ink-muted">
          <BlockedReason frame="createInviteLink" />
        </p>
      ) : null}
      {failure ? (
        <p className="break-keep text-meta text-danger" role="alert" title={failure.detail}>
          {failure.key ? t(failure.key) : failure.message}
        </p>
      ) : null}
    </div>
  );
}

function AgentsPane({
  admin,
  onClose,
  onConnect,
}: {
  admin: boolean;
  onClose: () => void;
  onConnect: (presetId: HostedPresetId) => void;
}) {
  const t = useFormatMessage();
  const navigate = useNavigate();
  const hosted = [
    { id: "grok", badge: "grokbot", label: t("hostedAgents.quickAdd.guideGrokName") },
    { id: "generic", badge: null, label: t("hostedAgents.quickAdd.guideGenericName") },
  ] as const;
  const chevron = <ChevronRight className="size-4 shrink-0 text-icon" aria-hidden="true" />;
  const call =
    useCallCometto({
      onAttach: () => {
        onClose();
        navigate(aiHubSection("teamKeys").path);
      },
    }) ?? null;
  const [called, setCalled] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      {call !== null && called ? <CallComettoBand call={call} takeFocus /> : null}
      <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-lg bg-sheet">
        {call !== null && !called ? (
          <ListRow
            leading={<ComettoTile className="size-admin-tile" />}
            title={<span className="min-w-0 truncate font-semibold">{t("directory.callCometto.call")}</span>}
            onClick={() => {
              setCalled(true);
              call.act();
            }}
            data-testid="add-member-call-cometto"
          />
        ) : null}
        <ListRow
          leading={<ToolMarkTile tool="claude" mark="C" />}
          title={<span className="min-w-0 truncate font-semibold">{LOCAL_TOOL_NAME.claude}</span>}
          trailing={chevron}
          onClick={() => {
            onClose();
            navigate(LOCAL_AGENT_REENTRY_PATH);
          }}
          data-testid="add-member-agent-local"
        />
        {hosted.map((row) => (
          <ListRow
            key={row.id}
            leading={
              <span className="flex size-admin-tile items-center justify-center">
                <AgentBrandTile verifiedBrandBadge={row.badge} size="sm" />
              </span>
            }
            title={<span className="min-w-0 truncate font-semibold">{row.label}</span>}
            trailing={chevron}
            aria-disabled={!admin || undefined}
            aria-describedby={admin ? undefined : "add-member-agent-admin-only"}
            className={cn(!admin && "cursor-default text-ink-muted")}
            onClick={() => {
              if (admin) onConnect(row.id);
            }}
            data-testid={`add-member-agent-${row.id}`}
          />
        ))}
      </ul>
      {!admin ? (
        <p id="add-member-agent-admin-only" className="break-keep text-meta text-ink-muted">
          {t("hostedAgents.quickAdd.guideAdminOnly")}
        </p>
      ) : null}
    </div>
  );
}
