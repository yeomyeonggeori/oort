import { useCallback, useRef, useState, type ReactNode } from "react";
import { nextNumberedIdentity, outsideAgentSeed, type AssistantKind } from "@momo/core/features/hostedAgents/externalPresets";
import { agentInviteFallbackPreset } from "@momo/core/features/hostedAgents/agentInvite";
import type { HostedAgentConnection } from "@momo/core/features/hostedAgents/model";
import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";
import { useSession } from "@/app/session";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import { AgentConnectGuideDialog } from "@/features/hostedAgents/AgentConnectGuideDialog";
import type { AgentInviteLaunch } from "@/features/hostedAgents/AgentInviteDialog";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import { AgentInviteDialog } from "@/features/hostedAgents/LazyAgentInviteDialog";
import { HostedAgentWizard } from "@/features/hostedAgents/LazyHostedAgentWizard";
import { OauthConnectDialog } from "@/features/hostedAgents/LazyOauthConnectDialog";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AddChannelMemberDialog } from "./LazyAddChannelMemberDialog";
import {
  AddChannelMemberOpenContext,
  AddChannelMemberOpenStateContext,
  AgentInviteOpenContext,
  type AddChannelMemberTarget,
  type AgentInviteRequest,
} from "./useAddChannelMember";

/**
 * Holds the one add-member dialog for the whole signed-in shell and hands its
 * entry points the verb that opens it, with the channel they mean. Mirrors
 * CreateChannelProvider: one dialog, one piece of state, no entry point can go
 * stale.
 */
export function AddChannelMemberProvider({ children }: { children: ReactNode }) {
  const { session, workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const { directory, isPending: rosterPending } = useDirectory(workspaceId);
  const viewer = memberFor(directory, session.member.id);

  const [target, setTarget] = useState<AddChannelMemberTarget | null>(null);
  const [guideTarget, setGuideTarget] = useState<AddChannelMemberTarget | null>(null);
  // 안내 창에서 고른 에이전트의 연결 창. 화면을 옮기지 않고 이 채널 위에서 끝까지 간다(#8037).
  const [connecting, setConnecting] = useState<{
    target: AddChannelMemberTarget;
    launch: HostedWizardLaunch;
  } | null>(null);
  // 초대 한 장(시안 W2 · W3 · W5). 멤버 추가 창을 닫고 같은 자리에 선다.
  const [inviting, setInviting] = useState<{
    target: AddChannelMemberTarget;
    launch: AgentInviteLaunch;
  } | null>(null);
  // 닷츠의 주소 연결 창(#8092). 초대와 같은 자리에 선다. 채널은 승인 화면에서 고른다.
  const [dots, setDots] = useState<{
    target: AddChannelMemberTarget;
    resume: HostedAgentConnection | null;
    again: boolean;
  } | null>(null);
  const [openSeq, setOpenSeq] = useState(0);
  const openSeqRef = useRef(0);
  const addedHandleRef = useRef<string | undefined>(undefined);
  const open = target !== null;
  const openAddMember = useCallback((next: AddChannelMemberTarget) => {
    openSeqRef.current += 1;
    setOpenSeq(openSeqRef.current);
    addedHandleRef.current = undefined;
    // 이 창에서 초대를 고르면 바로 그 창이 서게, 멤버 추가를 여는 동안 받아 둔다.
    void AgentInviteDialog.preload();
    setGuideTarget(null);
    setConnecting(null);
    setInviting(null);
    setDots(null);
    // 이 창에서 이어지는 창(에이전트 초대 · 연결 안내 · 연결)도 닫히면 처음 연 자리로 돌아간다. 부른 쪽이 말하지 않으면 지금 초점이 있는 자리다.
    const active = document.activeElement;
    setTarget({
      ...next,
      opener: next.opener ?? (active instanceof HTMLElement && active !== document.body ? active : null),
    });
  }, []);
  const openAgentInvite = useCallback(({ launch, opener }: AgentInviteRequest) => {
    openSeqRef.current += 1;
    setTarget(null);
    setGuideTarget(null);
    setConnecting(null);
    setDots(null);
    setInviting({ target: { ...launch.channel, opener }, launch });
  }, []);
  const onOpenChange = useCallback(
    (next: boolean) => {
      // 열림 상태만 여기서 되돌린다. 검색어와 진행 중 상태는 패널이 열려 있는
      // 동안에만 존재하도록 열릴 때만 마운트한다(`AddChannelMemberDialog`).
      if (!next) {
        openSeqRef.current += 1;
        const closing = target;
        const addedAgentHandle = addedHandleRef.current;
        addedHandleRef.current = undefined;
        setTarget(null);
        closing?.onAfterClose?.(
          addedAgentHandle === undefined ? {} : { addedAgentHandle }
        );
      }
    },
    [target]
  );

  const onOpenGuide = useCallback(() => {
    if (!target) return;
    openSeqRef.current += 1;
    const current = target;
    // 안내에서 고르면 바로 연결 창이 서게, 안내를 여는 동안 받아 둔다.
    void HostedAgentWizard.preload();
    setTarget(null);
    setGuideTarget(current);
  }, [target]);

  const connect = (channelTarget: AddChannelMemberTarget, presetId: HostedPresetId, kind: HostedPresetId | AssistantKind = presetId) => {
    const { number, ...identity } = outsideAgentSeed(kind, formatMessage, viewer ?? session.member, directory.members);
    setConnecting({
      target: channelTarget,
      launch: {
        presetId,
        ...identity,
        seedNumber: number,
        autoAdvance: "create",
        startChannelId: channelTarget.id,
      },
    });
  };
  const onConnect = (presetId: HostedPresetId, kind?: AssistantKind) => {
    if (!guideTarget) return;
    connect(guideTarget, presetId, kind);
    setGuideTarget(null);
  };
  /** 멤버 추가 창이나 안내에서 닷츠를 골랐다. 그 창을 닫고 같은 자리에 선다. */
  const onBringDots = (bring: { resume: HostedAgentConnection | null; again: boolean }) => {
    const from = target ?? guideTarget;
    if (!from) return;
    openSeqRef.current += 1;
    setTarget(null);
    setGuideTarget(null);
    setDots({ target: from, ...bring });
  };

  const onAgentInvite = (launch: AgentInviteLaunch) => {
    if (!target) return;
    openSeqRef.current += 1;
    setTarget(null);
    setInviting({ target, launch });
  };
  // 「불러 보기」로 끝났으면 입력 칸이 이미 @이름을 들고 초점을 받는다. 연 자리를 되돌리는 일은 하지 않는다.
  const openedChannelRef = useRef(false);

  return (
    <AddChannelMemberOpenContext.Provider value={openAddMember}>
      <AddChannelMemberOpenStateContext.Provider value={open || guideTarget !== null || connecting !== null || inviting !== null || dots !== null}>
        <AgentInviteOpenContext.Provider value={openAgentInvite}>{children}</AgentInviteOpenContext.Provider>
      </AddChannelMemberOpenStateContext.Provider>
      <AddChannelMemberDialog
        target={target}
        openSeq={openSeq}
        onOpenChange={onOpenChange}
        onOpenGuide={onOpenGuide}
        onAgentInvite={onAgentInvite}
        onBringDots={onBringDots}
        onAgentAdded={(handle) => {
          if (openSeqRef.current === openSeq) {
            addedHandleRef.current = handle;
          }
        }}
      />
      <AgentConnectGuideDialog
        open={guideTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            const closing = guideTarget;
            setGuideTarget(null);
            closing?.onAfterClose?.({});
          }
        }}
        canConnect={canCreateAgentNow(!rosterPending, session.member.kind, viewer?.role)}
        onConnect={onConnect}
        onBringDots={onBringDots}
        opener={guideTarget?.opener ?? null}
      />
      <AgentInviteDialog
        launch={inviting?.launch ?? null}
        opener={inviting?.target.opener ?? null}
        onClose={() => {
          const closing = inviting;
          setInviting(null);
          closing?.target.onAfterClose?.({});
        }}
        onFallback={(kind) => {
          if (!inviting) return;
          setInviting(null);
          connect(inviting.target, agentInviteFallbackPreset(kind), kind === "hermes" ? "generic" : kind);
        }}
      />
      <OauthConnectDialog
        open={dots !== null}
        onOpenChange={(next) => {
          if (next) return;
          const closing = dots;
          setDots(null);
          closing?.target.onAfterClose?.({});
        }}
        opener={dots?.target.opener ?? null}
        resume={dots?.resume ?? null}
        dots={
          dots && {
            seed: outsideAgentSeed("dots", formatMessage, viewer ?? session.member, directory.members),
            next: (seed) => nextNumberedIdentity(seed, directory.members),
            again: dots.again,
          }
        }
      />
      <HostedAgentWizard
        open={connecting !== null}
        onOpenChange={(next) => {
          if (next) return;
          const closing = connecting;
          setConnecting(null);
          if (!openedChannelRef.current) closing?.target.onAfterClose?.({});
          openedChannelRef.current = false;
        }}
        opener={connecting?.target.opener ?? null}
        launch={connecting?.launch ?? null}
        onOpenedChannel={() => {
          openedChannelRef.current = true;
        }}
      />
    </AddChannelMemberOpenContext.Provider>
  );
}
