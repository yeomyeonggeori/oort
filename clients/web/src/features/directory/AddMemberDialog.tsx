import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronRight, UserPlus } from "lucide-react";
import { uuidEq, type MembershipRole, type RosterMember } from "@momo/core/lib/api";
import { LOCAL_AGENT_REENTRY_PATH } from "@momo/core/features/commands/registry";
import { LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import type { VerifiedAgentBrandBadge } from "@momo/core/features/hostedAgents/brand";
import { nextNumberedIdentity, outsideAgentSeed } from "@momo/core/features/hostedAgents/externalPresets";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { inviteInput, type IssuedInvite } from "@momo/core/features/settings/inviteShare";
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
import { hostedOauthAvailableQuery } from "@/features/hostedAgents/hostedCredentialScope";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { OauthConnectDialog } from "@/features/hostedAgents/LazyOauthConnectDialog";
import { IssuedInviteCard } from "@/features/settings/IssuedInviteCard";
import { InviteHandoverButtons } from "@/features/settings/InviteShareCard";
import { INVITE_CREATE_BUSY_KEY, INVITE_CREATE_LABEL_KEY } from "@/features/settings/inviteLabels";
import { inviteIssueErrorCopy } from "@/features/settings/inviteIssueError";
import { useInviteHandover } from "@/features/settings/useInviteHandover";
import { useInviteMaker, useIssueInvite } from "@/features/settings/useIssueInvite";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// 멤버 화면의 「멤버 추가」 (#8124, 시안 1-5 owner 확정 2026-12-22): 사람 / 에이전트.
//
// 새 길을 만들지 않고 지금 있는 길로 잇는다.
//   사람      초대 링크(설정 › 멤버와 초대와 같은 발급). 멤버 역할, 7일, 열 명까지. 소유자 · 관리자만.
//   에이전트  코메토 부르기(없는 곳의 소유자 · 관리자에게만, #8182) / 닷츠(서버가 문을 열었을 때) · 그록봇 / 내 컴퓨터의 Claude Code → 에이전트 연결 장 / 다른 에이전트 → 연결 창(소유자 · 관리자만).
//
// 시안의 Hermes 줄은 여기 없다: 채널을 고르지 않고 Hermes를 부르는 초대가 이 서버에 아직 없다(#8079).
// =============================================================================

type Kind = "people" | "agents";

const INVITE_DAYS = 7;
const INVITE_MAX_USES = 10;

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
  const { session } = useSession();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [launch, setLaunch] = useState<HostedWizardLaunch | null>(null);
  const [dots, setDots] = useState(false);
  if (!canOpenAddMember(role)) return null;

  const ownerOf = () => members.find((member) => uuidEq(member.id, session.member.id)) ?? session.member;
  const connect = (presetId: HostedPresetId) => {
    const { number, ...identity } = outsideAgentSeed(presetId, t, ownerOf(), members);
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
            onBringDots={() => {
              setOpen(false);
              setDots(true);
            }}
          />
        )}
      </Dialog>
      <OauthConnectDialog
        open={dots}
        onOpenChange={setDots}
        opener={triggerRef.current}
        dots={dots ? {
          seed: outsideAgentSeed("dots", t, ownerOf(), members),
          next: (seed) => nextNumberedIdentity(seed, members),
        } : null}
      />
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
  onBringDots,
}: {
  admin: boolean;
  opener: DialogFocusTarget | null;
  onClose: () => void;
  onConnect: (presetId: HostedPresetId) => void;
  onBringDots: () => void;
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
      {kind === "people" ? (
        <PeoplePane admin={admin} workspaceId={workspaceId} invite={invite} onClose={onClose} />
      ) : (
        <>
          <DialogBody>
            <AgentsPane admin={admin} onClose={onClose} onConnect={onConnect} onBringDots={onBringDots} />
          </DialogBody>
          <PaneFooter onClose={onClose} />
        </>
      )}
    </DialogContent>
  );
}

/** 바닥 줄. 「닫기」가 먼저고, 이 칸의 주 단추가 오른쪽 끝이다. */
function PaneFooter({ onClose, children }: { onClose: () => void; children?: ReactNode }) {
  const t = useFormatMessage();
  return (
    <DialogFooter cancelLabel={t("common.action.close")} onCancel={onClose} cancelTestId="add-member-dialog-close">
      {children}
    </DialogFooter>
  );
}

function PeoplePane({
  admin,
  workspaceId,
  invite,
  onClose,
}: {
  admin: boolean;
  workspaceId: string;
  invite: ReturnType<typeof useIssueInvite>;
  onClose: () => void;
}) {
  const t = useFormatMessage();
  const offline = useOffline();
  const workspace = useGuardedCachedQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });
  const maker = useInviteMaker(workspaceId);
  const { issued, issuedRef, create } = invite;
  if (!admin) {
    return (
      <>
        <DialogBody>
          <p className="break-keep text-body text-ink-muted" data-testid="add-member-invite-locked">
            {t("settings.invite.operatorOnly")}
          </p>
        </DialogBody>
        <PaneFooter onClose={onClose} />
      </>
    );
  }
  if (issued) {
    return (
      <IssuedPane
        issued={issued}
        workspaceName={workspace.data?.name ?? "oort"}
        makerName={maker.name}
        issuedRef={issuedRef}
        onClose={onClose}
      />
    );
  }
  const failure = create.isError ? inviteIssueErrorCopy(create.error) : null;
  const locked = offline;
  return (
    <>
      <DialogBody>
        <p className="break-keep text-body text-ink-muted">{t("memberList.add.inviteScope")}</p>
        {locked ? (
          <p id="add-member-invite-offline" className="break-keep text-meta text-ink-muted">
            <BlockedReason frame="createInviteLink" />
          </p>
        ) : null}
        {failure ? (
          <p className="break-keep text-meta text-danger" role="alert" title={failure.detail}>
            {t(failure.key)}
          </p>
        ) : null}
      </DialogBody>
      <PaneFooter onClose={onClose}>
        <Button
          type="button"
          aria-disabled={locked || undefined}
          aria-describedby={locked ? "add-member-invite-offline" : undefined}
          aria-busy={create.isPending || undefined}
          className={cn(locked && "opacity-50")}
          onClick={() => {
            if (locked || create.isPending) return;
            create.mutate(inviteInput("member", INVITE_MAX_USES, INVITE_DAYS));
          }}
          data-testid="add-member-invite"
        >
          {t(create.isPending ? INVITE_CREATE_BUSY_KEY : INVITE_CREATE_LABEL_KEY)}
        </Button>
      </PaneFooter>
    </>
  );
}

/** 만든 초대. 카드와 QR은 본문에, 건네는 단추는 바닥 줄에 선다: 좁은 창에서 본문이 길어도 단추가 가려지지 않는다. */
function IssuedPane({
  issued,
  workspaceName,
  makerName,
  issuedRef,
  onClose,
}: {
  issued: IssuedInvite;
  workspaceName: string;
  makerName: string;
  issuedRef: RefObject<HTMLDivElement>;
  onClose: () => void;
}) {
  const handover = useInviteHandover(issued, workspaceName);
  return (
    <>
      <DialogBody>
        <IssuedInviteCard
          place="dialog"
          issued={issued}
          workspaceName={workspaceName}
          makerName={makerName}
          issuedRef={issuedRef}
          handover={handover}
        />
      </DialogBody>
      <PaneFooter onClose={onClose}>
        <InviteHandoverButtons handover={handover} admin={issued.invite.role === "admin"} footer />
      </PaneFooter>
    </>
  );
}

interface HostedRow {
  id: "dots" | HostedPresetId;
  badge: VerifiedAgentBrandBadge | null;
  label: string;
  go: () => void;
}

function AgentsPane({
  admin,
  onClose,
  onConnect,
  onBringDots,
}: {
  admin: boolean;
  onClose: () => void;
  onConnect: (presetId: HostedPresetId) => void;
  onBringDots: () => void;
}) {
  const t = useFormatMessage();
  const navigate = useNavigate();
  const { workspaceId } = useSession();
  // 닷츠는 로그인으로 들어온다. 서버가 그 문을 열었을 때만 선다(관리자만 읽는다).
  const dotsOpen = useGuardedCachedQuery({ ...hostedOauthAvailableQuery(workspaceId), enabled: admin }).data === true;
  const awake: HostedRow[] = [
    ...(dotsOpen ? [{ id: "dots", badge: "dots", label: t("hostedAgents.quickAdd.guideDotsName"), go: onBringDots } as const] : []),
    { id: "grok", badge: "grokbot", label: t("hostedAgents.quickAdd.guideGrokName"), go: () => onConnect("grok") },
  ];
  const other: HostedRow = { id: "generic", badge: null, label: t("hostedAgents.quickAdd.guideGenericName"), go: () => onConnect("generic") };
  const chevron = <ChevronRight className="size-4 shrink-0 text-icon" aria-hidden="true" />;
  const call =
    useCallCometto({
      onAttach: () => {
        onClose();
        navigate(aiHubSection("teamKeys").path);
      },
    }) ?? null;
  const [called, setCalled] = useState(false);
  const hostedRow = (row: HostedRow) => (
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
        if (admin) row.go();
      }}
      data-testid={`add-member-agent-${row.id}`}
    />
  );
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
        {awake.map(hostedRow)}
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
        {hostedRow(other)}
      </ul>
      {!admin ? (
        <p id="add-member-agent-admin-only" className="break-keep text-meta text-ink-muted">
          {t("hostedAgents.quickAdd.guideAdminOnly")}
        </p>
      ) : null}
    </div>
  );
}
