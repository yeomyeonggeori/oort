import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, LogOut, Plus } from "lucide-react";
import { agentNameParts, isOthersPersonalAgent } from "@momo/core/features/agents/agentOwner";
import { removableDmAgents } from "@momo/core/features/agents/dmAdmission";
import {
  callDmAgent,
  canAddDmAgent,
  dmAgentCallErrorKey,
  dmAgentPicks,
  dmAgentsWaiting,
  dmAnswerSwitch,
  dmSpeakerErrorKey,
  dmSpeakerErrorNeedsRefresh,
  dmSpeakerNoticeText,
  fetchDmAgentSeats,
  setDmAnswerSwitch,
  setDmSpeaker,
} from "@momo/core/features/agents/dmAgents";
import { agentInviteJosa } from "@momo/core/features/hostedAgents/agentInvite";
import { removeDmAgent, uuidEq, type Channel, type Message, type RosterMember } from "@momo/core/lib/api";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { type DialogFocusTarget } from "@/design/ui/dialog";
import { Switch } from "@/design/ui/switch";
import { AgentPickList, AgentsPanelRow } from "@/features/agents/AgentPickList";
import { DmAgentTag } from "@/features/common/DmAgentTag";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useOpenDm } from "@/features/directory/useOpenDm";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  cancelWorkspaceChannelsRefresh,
  scheduleDmSeatsRefresh,
} from "@/features/workspace/DmMembersLiveSync";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// 대표 얼굴과 수를 누르면 단추 아래에 뜨는 판 (#8126, ADR-0217 증보 4).
//   에이전트마다 한 줄   얼굴 · 이름 · 「1:1 열기」 · 내보내기(그 자리에서 한 번 묻는다)
//   에이전트 추가        고르는 목록이 이 판에서 펴지고, 고르면 끝이다. 글 없이 부르는 길이 없는 서버면 입력칸에 `@이름`을 남긴다
//   태그 없이도 답하기   에이전트가 여럿이어도 하나이고 모두에게 적용된다. 바꿀 수 없는 대화와 옛 서버에는 없다
//
// 채널은 기존 멤버 추가 창의 에이전트 탭을 연다. DM의 스위치와 내보내기는 없다.
// =============================================================================

/** ⋮ 메뉴가 쥐는 손. 고르는 목록을 바로 열고, 닫히면 초점이 `opener` 로 돌아간다. */
export interface DmAgentsDoor {
  openPick: (opener: DialogFocusTarget | null) => void;
}

type Stage = { kind: "agents" } | { kind: "pick" } | { kind: "remove"; agent: RosterMember };
const AGENTS: Stage = { kind: "agents" };

export function DmAgentsButton({
  workspaceId,
  channel,
  directory,
  selfId,
  messages,
  membershipRevision,
  agents,
  locked = false,
  onAddChannel,
  onChanged,
  onSeedMention,
  focusComposer,
  focusMenu,
  doorRef,
}: {
  workspaceId: string;
  channel: Channel;
  directory: Directory;
  selfId: string;
  /** 읽어 둔 글. 허락을 기다리는 부름을 여기서 읽는다. */
  messages: readonly Message[];
  /** 들어옴 · 나감 · 답하는 방식이 바뀐 줄들. 값이 바뀌면 스위치를 다시 읽는다. */
  membershipRevision: string;
  agents: readonly RosterMember[];
  /** 막힌 1:1(차단): 부르기는 서버가 늘 거절하니 더하는 문을 세우지 않는다(ADR-0241). */
  locked?: boolean;
  onAddChannel?: (opener: HTMLButtonElement, onClose: () => void) => void;
  /** 명단이 바뀌었다. 대화와 명부를 다시 읽는다. */
  onChanged: () => Promise<unknown>;
  /** 옛 서버: 입력칸에 부름을 남긴다. */
  onSeedMention: (agent: RosterMember) => void;
  /** 부름을 입력칸에 남겼거나, 마지막 에이전트를 내보내 이 판이 사라질 때 초점이 갈 곳. */
  focusComposer: () => void;
  /** 판을 연 채로 마지막 에이전트가 나가 판이 닫혔을 때 초점이 갈 곳: ⋮ 단추. */
  focusMenu: () => void;
  doorRef?: Ref<DmAgentsDoor>;
}) {
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(false);
  const [stage, setStage] = useState<Stage>(AGENTS);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<ReadonlyMap<string, string>>(new Map());
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [wantedSpeaker, setWantedSpeaker] = useState<{ id: string | null } | null>(null);
  const speakerLock = useRef(false);
  const openFetch = useRef<Promise<unknown> | null>(null);
  const mounted = useRef(true);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const content = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const focusNext = useRef<string | null>(null);
  const toComposer = useRef(false);
  // ⋮ 메뉴로 열었으면 온 곳. 「뒤로」와 Esc가 앞 단계가 아니라 그리로 돌아간다.
  const [opener, setOpener] = useState<DialogFocusTarget | null>(null);
  const switchId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [addingChannel, setAddingChannel] = useState(false);
  const isDm = channel.kind === "dm";
  const dm = useOpenDm();

  const removable = useMemo(() => removableDmAgents(channel, directory), [channel, directory]);
  // 판을 열기 전에 읽어 둔다: 연 뒤에 줄이 끼어들어 판이 움직이지 않게. 아픈 서버면 스위치만 서지 않는다.
  const seats = useGuardedCachedQuery({
    queryKey: ["dm-agent-seats", workspaceId, channel.id],
    queryFn: () => fetchDmAgentSeats(workspaceId, channel.id),
    enabled: isDm && agents.length > 0,
    keepPrevious: true,
    retry: false,
  });
  // 명단이나 방식이 바뀌면 다시 읽는다. 그동안에는 보이던 값 그대로다.
  const queryClient = useQueryClient();
  const { refetch: readSeats } = seats;
  const readAt = useRef(membershipRevision);
  useEffect(() => {
    if (!isDm || readAt.current === membershipRevision) return;
    readAt.current = membershipRevision;
    const owner = Symbol("dm-agents-panel-seats");
    scheduleDmSeatsRefresh(queryClient, workspaceId, channel.id, owner);
    return () => cancelWorkspaceChannelsRefresh(queryClient, workspaceId, owner);
  }, [isDm, membershipRevision, queryClient, workspaceId, channel.id]);
  const speaker = isDm ? seats.data?.speaker : undefined;
  const activeSpeakerId = speaker === undefined ? null : wantedSpeaker !== null ? wantedSpeaker.id : speaker.agentMemberId;
  const answers = isDm && speaker === undefined ? wanted ?? dmAnswerSwitch(seats.data) : null;
  const onlyMeLabel = formatMessage("hostedAgents.invite.scopePersonal");
  const picks = useMemo(
    () => isDm ? dmAgentPicks(channel, directory, selfId, dmAgentsWaiting(messages, Date.now(), sent), onlyMeLabel) : [],
    [isDm, channel, directory, selfId, messages, sent, onlyMeLabel]
  );

  const canAdd = isDm ? !locked && canAddDmAgent(picks) : onAddChannel !== undefined;
  const addChannel = () => {
    if (!trigger.current || !onAddChannel) return;
    setOpen(false);
    setAddingChannel(true);
    onAddChannel(trigger.current, () => setAddingChannel(false));
  };

  // 판 안에서 단계가 바뀌거나 부른 줄이 글로 바뀌면 누르던 단추가 사라진다. 초점을 다음 자리로 옮긴다(내보내기의 확인은 스스로 취소를 잡는다).
  useEffect(() => {
    const selector = focusNext.current;
    focusNext.current = null;
    if (selector === null) return;
    const next = content.current?.querySelector<HTMLElement>(selector) ?? content.current?.querySelector<HTMLElement>("button");
    next?.focus({ preventScroll: true });
  }, [stage, picks]);
  const goTo = (next: Stage, focus: string | null = null) => {
    focusNext.current = focus;
    setError(null);
    setStage(next);
  };
  // 묻는 사이 그 에이전트가 나갔으면 물을 것이 없다.
  const leftWhileAsking = stage.kind === "remove" && busy === null && !agents.some((agent) => uuidEq(agent.id, stage.agent.id));
  useEffect(() => {
    if (leftWhileAsking) goTo(AGENTS, "button");
  }, [leftWhileAsking]);
  // 보여 줄 것이 없어지면(마지막 에이전트나 상대가 나갔다) 빈 판을 남기지 않고 바로 걷는다. 판을 연 단추가 사라지므로 초점은 ⋮로 보낸다.
  // 다른 대화로 옮긴 것이면 이 판이 통째로 바뀌어 여기에 오지 않는다: 초점을 끌어오지 않는다.
  const empty = stage.kind === "pick" ? picks.length === 0 : agents.length === 0;
  useEffect(() => {
    if (!empty || !open) return;
    setOpen(false);
    if (opener === null) focusMenu();
  }, [empty, open, opener, focusMenu]);
  useImperativeHandle(
    doorRef,
    () => ({
      openPick: (from) => {
        toComposer.current = false;
        setError(null);
        setStage({ kind: "pick" });
        setOpener(from);
        setOpen(true);
      },
    }),
    []
  );
  const back = () => {
    if (busy !== null) return;
    if (opener !== null || agents.length === 0) {
      setOpen(false);
      return;
    }
    goTo(AGENTS, stage.kind === "remove" ? `[data-evict="${stage.agent.id}"]` : '[data-testid="dm-agents-add"]');
  };

  async function add(agent: RosterMember) {
    setBusy(agent.id);
    setError(null);
    try {
      const call = await callDmAgent(workspaceId, channel.id, agent.id);
      if (call.status === "absent") {
        onSeedMention(agent);
        toComposer.current = true;
        setOpen(false);
        return;
      }
      // 부른 줄에 초점을 남긴다: 바뀐 상태(「승인 기다리는 중」)가 그 자리에서 읽힌다.
      focusNext.current = `[data-pick-settled="${agent.id}"]`;
      if (call.admissionId !== null && call.status === "waiting")
        setSent((current) => new Map(current).set(call.admissionId!, agent.id));
      if (call.status === "joined") await onChanged();
    } catch (failure) {
      setError(formatMessage(dmAgentCallErrorKey(failure)));
    } finally {
      setBusy(null);
    }
  }

  async function remove(agent: RosterMember) {
    setBusy(agent.id);
    setError(null);
    try {
      await removeDmAgent(workspaceId, channel.id, agent.id);
      if (agents.every((other) => uuidEq(other.id, agent.id))) {
        toComposer.current = true;
        setOpen(false);
        await onChanged();
        return;
      }
      await onChanged();
      goTo(AGENTS, "button");
    } catch {
      setError(formatMessage("chat.dmAgents.removeFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function answer(next: boolean) {
    if (wanted !== null) return;
    setWanted(next);
    setError(null);
    try {
      await setDmAnswerSwitch(workspaceId, channel.id, seats.data?.agents ?? [], next);
    } catch {
      setError(formatMessage("chat.dmAgents.answerFailed"));
    }
    await readSeats();
    setWanted(null);
  }

  const sameSpeaker = (a: string | null, b: string | null) =>
    a === null || b === null ? a === b : uuidEq(a, b);

  async function pickSpeaker(nextId: string | null) {
    if (speaker === undefined || speakerLock.current || sameSpeaker(activeSpeakerId, nextId)) return;
    speakerLock.current = true;
    setWantedSpeaker({ id: nextId });
    setError(null);
    try {
      const updated = await setDmSpeaker(workspaceId, channel.id, nextId);
      if (openFetch.current !== null) await openFetch.current.catch(() => undefined);
      queryClient.setQueryData(["dm-agent-seats", workspaceId, channel.id], updated);
    } catch (failure) {
      if (mounted.current) setError(formatMessage(dmSpeakerErrorKey(failure)));
      if (dmSpeakerErrorNeedsRefresh(failure)) await readSeats();
    } finally {
      speakerLock.current = false;
      if (mounted.current) setWantedSpeaker(null);
    }
  }

  const nameOf = (agent: RosterMember) => agentNameParts(directory, agent, { viewerId: selfId, onlyMeLabel });
  const speakerOptions: ReadonlyArray<{ id: string | null; label: string; member: RosterMember | null }> =
    speaker === undefined
      ? []
      : [
          { id: null, label: formatMessage("chat.dmAgents.speakerNone"), member: null },
          ...speaker.candidates.map((id) => {
            const member = agents.find((agent) => uuidEq(agent.id, id)) ?? memberFor(directory, id) ?? null;
            return {
              id,
              label: member === null ? formatMessage("chat.timeline.agentFallback") : nameOf(member).name,
              member,
            };
          }),
        ];
  const checkedSpeakerIndex = Math.max(
    0,
    speakerOptions.findIndex((option) => sameSpeaker(activeSpeakerId, option.id))
  );
  const failure = error ?? dm.error?.message ?? null;
  const addLabel = formatMessage("hostedAgents.quickAdd.mentionAddRow");

  const plus = agents.length === 0;
  const label = plus ? addLabel : formatMessage("chat.dmAgents.count", { count: agents.length });
  const buttonClass = "head-agents hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring";
  if (plus && !canAdd && !open) return null;
  const direct = plus && !isDm;
  const button = (
    <button
      type="button"
      ref={trigger}
      data-testid={direct ? "add-channel-agent" : plus ? "dm-agents-plus" : "dm-agents-trigger"}
      className={buttonClass}
      aria-label={label}
      {...(direct && { "aria-expanded": addingChannel, onClick: addChannel })}
    >
      {plus ? <Plus aria-hidden="true" /> : <DmAgentTag agents={agents} />}
    </button>
  );
  if (direct) return button;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        // 앞에 열었을 때의 단계와 실패는 다음 열기까지 따라오지 않는다. 닫히는 동안에는 보이던 그대로다.
        if (next) {
          toComposer.current = false;
          goTo(plus ? { kind: "pick" } : AGENTS);
          setOpener(null);
          dm.clearError();
          if (isDm && !plus) {
            // 회사가 바뀐 것은 알림이 없어 판을 열 때 한 번 다시 읽는다. 읽는 동안은 보이던 값 그대로다.
            const pending = readSeats();
            openFetch.current = pending;
            void pending.finally(() => {
              if (openFetch.current === pending) openFetch.current = null;
            });
          }
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      {!empty && (
        <PopoverContent
          ref={content}
          align="start"
          sideOffset={14}
          opener={opener}
          aria-label={!plus && opener === null ? formatMessage("chat.dmAgents.panel") : addLabel}
          data-testid="dm-agents-panel"
          data-stage={stage.kind}
          className={stage.kind === "remove" ? "agents-panel p-0" : "agents-panel p-2"}
          onEscapeKeyDown={(event) => {
            if (stage.kind === "agents" || plus || opener !== null) {
              if (busy !== null) event.preventDefault();
              return;
            }
            event.preventDefault();
            back();
          }}
          onInteractOutside={(event) => {
            if (busy !== null) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (addingChannel) event.preventDefault();
            if (toComposer.current) {
              toComposer.current = false;
              event.preventDefault();
              focusComposer();
              return;
            }
            // 밖을 눌러 닫았으면 초점은 방금 누른 곳에 있다. ⋮로 빼앗지 않는다.
            const now = document.activeElement;
            if (opener !== null && now !== null && now !== document.body && !content.current?.contains(now)) event.preventDefault();
          }}
        >
          {stage.kind === "remove" ? (
            <ConfirmStage
              key={stage.agent.id}
              title={formatMessage("hostedAgents.invite.evictTitle", {
                name: stage.agent.displayName,
                josa: agentInviteJosa(stage.agent.displayName),
              })}
              description={formatMessage("chat.dmAgents.removeBody")}
              confirmLabel={formatMessage("hostedAgents.invite.evict")}
              busyLabel={formatMessage("hostedAgents.invite.evicting")}
              cancelLabel={formatMessage("common.action.cancel")}
              tone="destructive"
              busy={busy !== null}
              error={error}
              onConfirm={() => void remove(stage.agent)}
              onCancel={back}
              testId="dm-agent-evict"
            />
          ) : stage.kind === "pick" ? (
            <>
              <AgentsPanelRow onClick={back} data-testid="dm-agents-pick-back" className="font-semibold">
                <ChevronLeft className="size-4 shrink-0 text-icon" aria-hidden="true" />
                {addLabel}
              </AgentsPanelRow>
              <AgentPickList
                picks={picks}
                label={addLabel}
                actionLabel={formatMessage("chat.dmAgents.call")}
                actionAria={(name) => formatMessage("chat.dmAgents.callAria", { name })}
                pendingId={busy}
                onPick={(agent) => void add(agent)}
              />
            </>
          ) : (
            <>
              <ul>
                {agents.map((agent) => {
                  const { name, handle } = nameOf(agent);
                  // 주인만 부르는 남의 비서는 1:1을 열어도 답하지 않는다. 길 대신 누구만 부르는지를 적는다.
                  const ownerOnly = isOthersPersonalAgent(agent, selfId);
                  const said = ownerOnly && handle ? formatMessage("aiHub.labels.onlyOwnerNamed", { owner: handle }) : handle;
                  const who = (
                    <>
                      <MemberAvatar member={agent} size="pair" />
                      <span className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden">
                        <span className="max-w-full shrink-0 truncate font-semibold">{name}</span>
                        {said && <span className="min-w-0 truncate text-meta text-ink-muted">{said}</span>}
                      </span>
                    </>
                  );
                  return (
                    <li key={agent.id} className="flex items-center" data-testid="dm-agents-row" data-member-id={agent.id}>
                      {ownerOnly ? (
                        <div className="agents-panel-row min-w-0 flex-1">{who}</div>
                      ) : (
                        <AgentsPanelRow
                          aria-busy={dm.pendingMemberId === agent.id || undefined}
                          onClick={() => {
                            if (dm.pendingMemberId === null) void dm.openDm(agent);
                          }}
                          className="min-w-0 flex-1"
                        >
                          {who}
                          <span className="shrink-0 text-meta font-semibold text-signal-text">{formatMessage("chat.dmAgents.openDm")}</span>
                        </AgentsPanelRow>
                      )}
                      {isDm && removable.some((other) => uuidEq(other.id, agent.id)) && (
                        <IconButton
                          label={formatMessage("hostedAgents.invite.evictAria", { name: handle ? `${name} ${handle}` : name })}
                          tooltip={formatMessage("hostedAgents.invite.evict")}
                          data-testid="dm-agents-evict"
                          data-evict={agent.id}
                          onClick={() => goTo({ kind: "remove", agent })}
                          className="tap-target text-icon"
                        >
                          <LogOut className="size-4" aria-hidden="true" />
                        </IconButton>
                      )}
                    </li>
                  );
                })}
              </ul>
              {canAdd && (
                <AgentsPanelRow
                  data-testid="dm-agents-add"
                  onClick={!isDm ? addChannel : () => goTo({ kind: "pick" }, '[data-testid="dm-agents-pick-back"]')}
                  className="font-medium"
                >
                  <span aria-hidden="true" className="flex size-control-sm shrink-0 items-center justify-center rounded-full bg-surface-muted text-ink">
                    <Plus className="size-4" />
                  </span>
                  {addLabel}
                </AgentsPanelRow>
              )}
              {speaker !== undefined ? (
                <>
                  <div className="mx-2 my-1 border-t border-line" />
                  <div className="px-2 py-2" data-testid="dm-agents-speaker">
                    <p className="mb-2 text-meta font-semibold text-ink-muted">
                      {formatMessage("chat.dmAgents.speakerTitle")}
                    </p>
                    <div
                      role="radiogroup"
                      aria-label={formatMessage("chat.dmAgents.speakerTitle")}
                      className="flex flex-wrap gap-2"
                      data-testid="dm-agents-speaker-group"
                    >
                      {speakerOptions.map((option, index) => {
                        const checked = sameSpeaker(activeSpeakerId, option.id);
                        return (
                          <Button
                            key={option.id ?? "none"}
                            variant={checked ? "default" : "secondary"}
                            size="sm"
                            ref={(node) => {
                              radioRefs.current[index] = node;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            tabIndex={index === checkedSpeakerIndex ? 0 : -1}
                            data-testid={option.id === null ? "dm-agents-speaker-none" : "dm-agents-speaker-option"}
                            data-member-id={option.id ?? undefined}
                            onClick={() => void pickSpeaker(option.id)}
                            onKeyDown={(event) => {
                              let nextIndex: number | null = null;
                              if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                                nextIndex = (index + 1) % speakerOptions.length;
                              } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                                nextIndex = (index - 1 + speakerOptions.length) % speakerOptions.length;
                              } else if (event.key === "Home") {
                                nextIndex = 0;
                              } else if (event.key === "End") {
                                nextIndex = speakerOptions.length - 1;
                              }
                              if (nextIndex === null) return;
                              event.preventDefault();
                              radioRefs.current[nextIndex]?.focus();
                              void pickSpeaker(speakerOptions[nextIndex]!.id);
                            }}
                            className={cn("tap-target gap-1", option.member !== null ? "pl-2 pr-3" : "px-3")}
                          >
                            {option.member !== null && <MemberAvatar member={option.member} size="tag" />}
                            <span>{option.label}</span>
                          </Button>
                        );
                      })}
                    </div>
                    {activeSpeakerId !== null && (
                      <p className="mt-2 break-keep text-meta text-ink-muted" data-testid="dm-agents-speaker-note">
                        {dmSpeakerNoticeText(speaker.company, formatMessage)}
                      </p>
                    )}
                  </div>
                </>
              ) : answers !== null ? (
                <>
                  <div className="mx-2 my-1 border-t border-line" />
                  <label htmlFor={switchId} className="agents-panel-row justify-between">
                    <span id={`${switchId}-label`}>{formatMessage("chat.dmAgents.answerAll")}</span>
                    <Switch
                      id={switchId}
                      checked={answers}
                      onCheckedChange={(next) => void answer(next)}
                      labelledBy={`${switchId}-label`}
                      testId="dm-agents-answer-all"
                    />
                  </label>
                </>
              ) : null}
            </>
          )}
          {stage.kind !== "remove" && failure !== null && (
            <p role="alert" className="px-2 py-1 text-meta text-danger" data-testid="dm-agents-error">
              {failure}
            </p>
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}
