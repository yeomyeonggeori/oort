import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "@/app/session";
import { ChevronRight, Globe, Lock, Users } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip } from "@/design/ui/status-chip";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { AI_AGENTS_PANE_KEYS as KEYS } from "@momo/core/features/ai/aiHubModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import type { CreatedAgent } from "@momo/core/lib/api";
import { CreateAgentDialog } from "@/features/agentHub/CreateAgentDialog";
import { EMPTY_AGENT_DRAFT, type AgentDraft } from "@/features/agentHub/createModel";
import { HostedAgentWizard } from "@/features/hostedAgents/HostedAgentWizard";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { hostedOauthAvailableQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { OauthConnectDialog } from "@/features/hostedAgents/OauthConnectDialog";
import { useMuseInvite } from "@/features/hostedAgents/useMuseInvite";
import { agentInviteChannelReasonKey } from "@momo/core/features/hostedAgents/agentInvite";
import { externalPresetSeed, nextNumberedIdentity, outsideAgentSeed } from "@momo/core/features/hostedAgents/externalPresets";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { ExternalPresetPicker } from "./ExternalPresetPicker";
import { createKindOptions, type CreateKindId, type CreateKindOption } from "./aiAgentsModel";

// =============================================================================
// 「에이전트 만들기」 2종 선택 (AIH-7, #3428, 플랜 §1·§8-7; 구독 종류는 ADR-0198 T3로 걷었다).
//
// 새 서버 길이 없다. 고른 종류가 이미 있는 창을 연다:
//   팀 에이전트       → CreateAgentDialog (팀 AI 키로 답하는 멤버를 만든다)
//   다른 곳에서 도는 에이전트 → ExternalPresetPicker(닷츠 · 그록봇 · 그 밖 · 뮤즈) → HostedAgentWizard (연결 값 발급, #3523)
//     닷츠는 서버의 문이 열렸을 때만 고를 수 있고, 연결 값 대신 주소 연결 창으로 간다(#8092).
//     뮤즈는 서버가 초대를 받을 때만 서고, 셸의 초대 창으로 간다(`useMuseInvite`).
// 잠긴 종류는 숨기지 않고 사유를 보여 준다.
// =============================================================================

const isExternalProvided = () => isSurfaceProvided("hostedAgentPairing");

const KIND_ICON: Record<CreateKindId, typeof Users> = { team: Users, external: Globe };

/**
 * 고르는 카드 하나(시안 10 H6): 아이콘 칸 36 · 이름 · 한 줄 설명 · ›. 못 고르는 카드는 흐리게 두고 까닭을 카드 안에 적는다.
 * 카드 전체가 단추 하나다(손 단추: 아이콘 칸 · 두 줄 글 · 까닭 줄을 한 초점 고리로 감싸는 큰 선택 면은 공용 `Button` 알약이 그리지 못한다).
 */
function KindRow({
  option,
  onChoose,
}: {
  option: CreateKindOption;
  onChoose: (id: CreateKindId) => void;
}) {
  const formatMessage = useFormatMessage();
  const reasonId = useId();
  const locked = option.state === "locked";
  const Icon = KIND_ICON[option.id];
  return (
    <li className="min-w-0">
      <button
        type="button"
        // 잠긴 버튼도 포커스를 받아야 사유를 들을 수 있다: disabled 대신 aria-disabled.
        // 눌림 효과는 누를 수 있는 카드에만 있다. 사유는 버튼 안에 있어 포커스 링이 한 덩어리로 감싼다.
        aria-disabled={locked || undefined}
        aria-describedby={option.reason ? reasonId : undefined}
        onClick={() => {
          if (!locked) onChoose(option.id);
        }}
        data-testid={`create-kind-${option.id}`}
        data-state={option.state}
        className={cn(
          "tap-target flex w-full min-w-0 items-center gap-3 rounded-lg bg-sheet px-card py-3 text-left focus-visible:focus-ring",
          locked ? "cursor-not-allowed" : "hover:bg-surface-hover active:bg-surface-pressed"
        )}
      >
        <span
          aria-hidden="true"
          data-kind-icon=""
          className={cn(
            "flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-surface-muted [&_svg]:size-4",
            locked ? "text-ink-muted" : "text-ink"
          )}
        >
          <Icon />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className={cn("break-keep text-body font-semibold", locked ? "text-ink-muted" : "text-ink")}>
              {option.title}
            </span>
            {locked && <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />}
            {option.desktopHint && (
              <StatusChip tone="neutral" testId={`create-kind-${option.id}-desktop-hint`}>
                {formatMessage(KEYS.create.desktopHint)}
              </StatusChip>
            )}
          </span>
          <span className={cn("break-keep text-meta", locked ? "text-ink-faint" : "text-ink-muted")}>
            {option.description}
          </span>
          {option.reason && (
            <span
              id={reasonId}
              className="break-keep text-meta text-ink-muted"
              data-testid={`create-kind-${option.id}-reason`}
            >
              {option.reason}
            </span>
          )}
        </span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
      </button>
    </li>
  );
}

/**
 * 고르는 창 + 고른 뒤의 창들. `open` 은 고르는 창이다. 한 번에 창은 하나만 선다.
 * 부르는 쪽은 소유자·관리자일 때만 이 흐름을 열어 준다(`mayCreate`).
 */
export function CreateAgentFlow({
  open,
  onOpenChange,
  mayCreate,
  opener,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mayCreate: boolean;
  /** 고르는 창을 연 단추. 닫으면 포커스가 여기로 돌아온다(마우스로 눌러 포커스가 body 일 때도). */
  opener?: HTMLElement | null;
  onCreated?: (created: CreatedAgent) => void;
}) {
  const formatMessage = useFormatMessage();
  const [flow, setFlow] = useState<CreateKindId | null>(null);
  const [draft, setDraft] = useState<AgentDraft>(EMPTY_AGENT_DRAFT);
  const [externalLaunch, setExternalLaunch] = useState<HostedWizardLaunch | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const externalProvided = isExternalProvided();
  // 서버가 주소 연결을 쓸 수 있다고 알려 준 때만 새 흐름이 선다. 모르거나 못 쓰면 지금 흐름 그대로다.
  const { session, workspaceId } = useSession();
  const { directory } = useDirectory(workspaceId);
  const viewer = memberFor(directory, session.member.id);
  const owner = viewer ?? session.member;
  /** 그록봇은 주인의 이름으로 채워 두고(#8092), 그 밖은 사람이 짓는다. */
  const externalLaunchOf = (presetId: HostedPresetId): HostedWizardLaunch => {
    if (presetId !== "grok") return { presetId, ...externalPresetSeed(presetId) };
    const { number, ...identity } = outsideAgentSeed(presetId, formatMessage, owner, directory.members);
    return { presetId, ...identity, seedNumber: number };
  };
  // 목록과 같은 캐시를 읽는다: 목록이 이미 있으면 요청 0(#6952).
  const oauthQuery = useQuery({
    ...hostedOauthAvailableQuery(workspaceId),
    enabled: (open || flow === "external") && mayCreate && externalProvided,
    // 목록이 이미 있으면 그 값을 쓴다(낡았다고 다시 읽지 않는다). 다시 읽는 길은 X-1d의 「다시 확인」 하나다.
    staleTime: Infinity,
  });
  // 읽는 중이면 X-1b, 읽지 못했으면 X-1d로 새 창을 연다(#6952). 못 쓴다고 읽었거나, 오프라인이라
  // 읽기가 멈춰 있으면 지금 흐름(연결 값) 그대로다.
  // 읽지 못한 뒤 「다시 확인」하는 동안은 X-1d 그대로 둔다(띠의 단추가 돌고, 초점이 사라지지 않게).
  // (다시 읽기가 시작되면 react-query는 값 없는 쿼리의 오류를 지우므로, 한 번이라도 실패했는지는 errorUpdateCount로 본다.)
  const oauthCheck = oauthQuery.data === true ? "ready"
    : oauthQuery.data === undefined && (oauthQuery.isError || oauthQuery.errorUpdateCount > 0) ? "failed"
    : oauthQuery.data === undefined && oauthQuery.isFetching ? "reading" : "off";
  const [oauth, setOauth] = useState(false);
  const [dots, setDots] = useState(false);
  // 뮤즈는 채널에서 쓰는 그 초대 창으로 간다. 채널을 아직 모르면 고를 수 있는지도 몰라서 줄이 없다.
  const { open: museOpen, start: museStart, bring: bringMuse } = useMuseInvite();
  const museChannel = museStart !== null && "channel" in museStart ? museStart.channel : null;
  const options = createKindOptions(formatMessage, { mayCreate, externalProvided });

  const choose = (id: CreateKindId) => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    onOpenChange(false);
    setOauth(false);
    setFlow(id);
  };
  const oauthOpen = flow === "external" && oauth && oauthQuery.data !== false;
  // 읽기가 「못 씀」으로 끝나면 X-1c: 방법 창은 내려가고, 고르던 「그 밖」의 연결 값 흐름이 선다.
  useEffect(() => {
    if (!oauth || oauthQuery.data !== false) return;
    setOauth(false);
    setExternalLaunch({ presetId: "generic", ...externalPresetSeed("generic") });
  }, [oauth, oauthQuery.data]);

  return (
    <>
      <Dialog open={open && flow === null} onOpenChange={onOpenChange}>
        <DialogContent opener={opener} data-testid="create-agent-chooser">
          <DialogHeader
            title={formatMessage(KEYS.create.title)}
            description={formatMessage(KEYS.create.description)}
          />
          <DialogBody>
            <ul aria-label={formatMessage(KEYS.create.title)} className="flex min-w-0 flex-col gap-2">
              {options.map((option) => (
                <KindRow key={option.id} option={option} onChoose={choose} />
              ))}
            </ul>
          </DialogBody>
          <DialogFooter
            leading={<PermissionIndicator scope="workspaceAdmin" canChange={viewer?.role === undefined ? null : mayCreate} testId="create-agent-permission" />}
            cancelLabel={formatMessage(KEYS.create.cancel)}
            onCancel={() => onOpenChange(false)}
          />
        </DialogContent>
      </Dialog>

      <CreateAgentDialog
        open={flow === "team"}
        onOpenChange={(next) => {
          if (!next) setFlow(null);
        }}
        draft={draft}
        setDraft={setDraft}
        opener={opener}
        onCreated={(created) => onCreated?.(created)}
      />
      <ExternalPresetPicker
        open={flow === "external" && !oauthOpen && !dots && externalLaunch === null}
        onOpenChange={(next) => {
          if (!next) setFlow(null);
        }}
        onChoose={(id) => {
          if (id === "dots") setDots(true);
          // 그 밖의 에이전트만 방법을 묻는다: 서버가 주소 연결을 쓸 수 있으면 주소와 연결 값 가운데 고른다.
          else if (id === "generic" && oauthCheck !== "off") setOauth(true);
          else if (id !== "muse") setExternalLaunch(externalLaunchOf(id));
          else if (museChannel !== null) {
            setFlow(null);
            bringMuse(museChannel, null, opener ?? openerRef.current);
          }
        }}
        opener={opener ?? openerRef.current}
        dots={oauthCheck === "ready" ? "open" : oauthCheck === "reading" ? "checking" : "closed"}
        muse={
          museOpen && museStart !== null
            ? { blocked: "reason" in museStart ? agentInviteChannelReasonKey(museStart.reason) : null }
            : null
        }
      />
      <OauthConnectDialog
        open={flow === "external" && dots}
        onOpenChange={(next) => {
          if (next) return;
          setFlow(null);
          setDots(false);
        }}
        dots={{
          seed: outsideAgentSeed("dots", formatMessage, owner, directory.members),
          next: (seed) => nextNumberedIdentity(seed, directory.members),
        }}
        opener={opener ?? openerRef.current}
      />
      <OauthConnectDialog
        open={oauthOpen}
        check={oauthCheck === "ready" ? undefined : oauthCheck === "failed" ? "failed" : "reading"}
        onRecheck={() => void oauthQuery.refetch()}
        rechecking={oauthCheck === "failed" && oauthQuery.isFetching}
        onOpenChange={(next) => {
          if (!next) setFlow(null);
        }}
        onCredential={() => {
          setOauth(false);
          setExternalLaunch(externalLaunchOf("generic"));
        }}
        opener={opener ?? openerRef.current}
      />
      <HostedAgentWizard
        open={flow === "external" && externalLaunch !== null}
        onOpenChange={(next) => {
          if (!next) {
            setFlow(null);
            setExternalLaunch(null);
          }
        }}
        launch={externalLaunch}
        opener={opener ?? openerRef.current}
      />
    </>
  );
}
