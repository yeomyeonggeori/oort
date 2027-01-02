import { useId, useState, type ReactNode } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Cpu } from "lucide-react";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { answersWithHermes, modelChosenOutside } from "@momo/core/features/agents/agentModelLine";
import { MODEL_CARD_ANCHOR } from "@momo/core/features/inbox/keyAttention";
import {
  fetchProviderDefaultAi,
  putProviderDefaultAi,
  type TeamDefaultRowId,
} from "@momo/core/features/settings/defaultAi";
import {
  agentModelErrorKey,
  agentModelState,
  keysErrorKey,
  modelChoices,
  PROVIDER_KEYS_QUERY_KEY,
  saveAgentModel,
  type AgentModelChange,
  type AgentModelState,
  type ModelChoice,
  type ProviderKey,
  type ProviderKeys,
} from "@momo/core/features/settings/providerKeys";
import { TEAM_AI_QUERY_KEYS } from "@momo/core/features/settings/teamAiStageModel";
import { isDefaultIdentity } from "@momo/core/features/workspace/avatar";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { ListboxTrigger } from "@/design/ui/listbox-select";
import { Picker } from "@/design/ui/picker";
import { Switch } from "@/design/ui/switch";
import { BlockedReason } from "@/features/common/BlockedReason";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { memoryKeys } from "@/features/memory/useMemory";
import { readAgentProfile } from "@/features/routing/useAgentProfile";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import "./teamKeys.css";

// Reading this as: admin settings card (which model answers) for the install operator on web + Tauri, density 6/10, motion 1/10.

/** 팀의 키로 답하는 에이전트만. 밖에서 붙은 에이전트와 같은 서버의 Hermes, 개인 키를 쓰는 에이전트의 모델은 여기서 정하지 않는다. */
function picksHere(member: RosterMember): boolean {
  return (
    member.kind === "agent" && member.status === "active" && member.brain !== "personal_key" && member.brain !== "external" &&
    !modelChosenOutside(member) && !answersWithHermes(member)
  );
}

interface AgentRow {
  readonly member: RosterMember;
  readonly state: AgentModelState | null;
  /** 서버가 이 사람에게 그 에이전트의 설정을 보여 주지 않았다. */
  readonly denied: boolean;
}

/** 모델 카드와 키 목록이 함께 읽는 사실: 팀 줄의 저장값과 에이전트마다 고른 모델. */
export function useModelRows(workspaceId: string, roster: readonly RosterMember[] | undefined, enabled: boolean) {
  const defaults = useGuardedCachedQuery({ queryKey: TEAM_AI_QUERY_KEYS.providerDefaultAi, queryFn: fetchProviderDefaultAi, retry: false, enabled });
  const members = (roster ?? []).filter(picksHere).sort((a, b) => Number(isDefaultIdentity(b)) - Number(isDefaultIdentity(a)));
  const profiles = useQueries({
    queries: members.map((member) => ({
      queryKey: ["agent-profile", workspaceId.toLowerCase(), member.id.toLowerCase()],
      queryFn: () => readAgentProfile(workspaceId, member.id),
      retry: false,
      staleTime: 30_000,
      enabled,
    })),
  });
  const agents = members.map((member, index): AgentRow => {
    const read = profiles[index]!;
    const denied = read.error instanceof ApiError && read.error.status === 403;
    return { member, denied, state: read.isPending ? null : agentModelState(read.data ?? null, member) };
  });
  return { defaults, agents };
}

export type ModelRows = ReturnType<typeof useModelRows>;

/** 저장된 자리와 이름이 가리키는 선택지. 키의 차례가 바뀌어 자리가 달라졌으면 이름으로 찾는다. */
function chosen(choices: readonly ModelChoice[], id: string | null, position?: number): ModelChoice | null {
  const same = choices.filter((choice) => choice.id === id);
  return same.find((choice) => choice.linkPosition === position) ?? same[0] ?? null;
}

/** 이 키로 답하던 것의 이름들. 저장된 줄이 아직 없으면 팀 기본은 지금 쓰이는 키를 쓴다. */
export function keyUsers(formatMessage: ReturnType<typeof useFormatMessage>, list: ProviderKeys, rows: ModelRows, key: ProviderKey): string[] {
  const out: string[] = [];
  const { teamAgent, summary } = rows.defaults.data ?? { teamAgent: null, summary: null };
  const uses = (model: string | null, position?: number) => {
    const choice = model === null ? null : chosen(modelChoices(formatMessage, list, null), model, position);
    return choice?.linkPosition == null ? key.inUse : choice.linkPosition === key.linkPosition;
  };
  if (uses(teamAgent?.modelId ?? null, teamAgent?.linkPosition)) out.push(formatMessage("aiHub.keyList.teamRow"));
  if (uses(summary?.modelId ?? teamAgent?.modelId ?? null, summary?.linkPosition)) out.push(formatMessage("aiHub.keyList.summaryRow"));
  for (const { member, state } of rows.agents) if (state?.model && uses(state.model)) out.push(member.displayName);
  return out;
}

export function ModelsCard({ workspaceId, list, rows, offline, summaryResting }: {
  workspaceId: string;
  list: ProviderKeys;
  rows: ModelRows;
  offline: boolean;
  /** 팀 기억은 켜져 있는데 요약이 쉬고 있다(기억 탭과 같은 판정). */
  summaryResting: boolean;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const { defaults, agents } = rows;
  const team = defaults.data ?? null;
  const teamChoice = team?.teamAgent?.modelId ? chosen(modelChoices(formatMessage, list, team.teamAgent.modelId), team.teamAgent.modelId, team.teamAgent.linkPosition) : null;
  const teamLabel = teamChoice?.label ?? formatMessage("aiHub.keyList.modelDefault");
  const empty = list.models.length === 0;

  async function saveTeam(row: TeamDefaultRowId, choice: ModelChoice | null) {
    await putProviderDefaultAi(row, choice === null || choice.linkPosition === null ? null : { linkPosition: choice.linkPosition, modelId: choice.id });
    await client.invalidateQueries({ queryKey: TEAM_AI_QUERY_KEYS.providerDefaultAi });
    // 팀 기본이 바뀌면 지금 쓰이는 키도 달라질 수 있다.
    void client.invalidateQueries({ queryKey: PROVIDER_KEYS_QUERY_KEY });
    void client.invalidateQueries({ queryKey: memoryKeys.notice(workspaceId) });
  }
  async function saveAgent(member: RosterMember, change: AgentModelChange) {
    const profile = await saveAgentModel(workspaceId, member.id, change);
    client.setQueryData(["agent-profile", workspaceId.toLowerCase(), member.id.toLowerCase()], profile);
    void client.invalidateQueries({ queryKey: ["roster", workspaceId] });
  }

  const teamRow = (id: TeamDefaultRowId) => {
    const saved = team?.[id] ?? null;
    const first = id === "teamAgent";
    return (
      <ModelRow
        testId={`team-model-${id}`}
        name={formatMessage(first ? "aiHub.keyList.teamRow" : "aiHub.keyList.summaryRow")}
        hint={first ? formatMessage("aiHub.keyList.teamRowHint") : null}
        list={list}
        model={saved?.modelId ?? null}
        position={saved?.linkPosition}
        unset={formatMessage(first ? "aiHub.keyList.modelDefault" : "aiHub.keyList.followTeam")}
        warning={
          !first && summaryResting
            ? formatMessage("aiHub.modelsKeys.summaryRestingReason")
            : saved && !saved.linkResolved
              ? formatMessage("aiHub.keyList.linkMoved")
              : null
        }
        locked={offline || empty}
        onPick={(choice) => saveTeam(id, choice)}
        errorText={(error) => formatMessage(keysErrorKey(error))}
      />
    );
  };

  return (
    <Card role="group" aria-labelledby={MODEL_CARD_ANCHOR} className="flex min-w-0 scroll-mt-4 flex-col gap-2 p-card" data-testid="ai-models-card">
      <CardHead icon={<Cpu aria-hidden="true" />} title={formatMessage("aiHub.keyList.modelsTitle")} titleId={MODEL_CARD_ANCHOR} />
      {defaults.isPending ? (
        <Skeleton ready={false} rows={3} className="py-3" />
      ) : defaults.isError || team === null ? (
        <InlineBanner
          message={formatMessage("aiHub.overview.chipReadFailed")}
          actionLabel={formatMessage("aiHub.teamKeys.retry")}
          onAction={() => void defaults.refetch()}
          testId="ai-models-error"
        />
      ) : (
        <>
          {offline ? (
            <p className="break-keep text-meta text-ink-muted"><BlockedReason frame="changeAiLink" /></p>
          ) : empty ? (
            <p className="break-keep text-label text-ink-muted" data-testid="ai-models-empty">{formatMessage("aiHub.keyList.modelsEmpty")}</p>
          ) : null}
          <ul className="flex min-w-0 flex-col">
            {teamRow("teamAgent")}
            {teamRow("summary")}
            {agents.map(({ member, state, denied }) => (
              <ModelRow
                key={member.id}
                testId={`team-model-${member.handle}`}
                lead={<MemberAvatar member={member} size="md" />}
                name={member.displayName}
                hint={null}
                list={list}
                model={state?.model ?? null}
                unset={formatMessage("aiHub.keyList.followTeam")}
                unsetNote={teamLabel}
                warning={denied ? formatMessage("aiHub.keyList.agentForbidden") : null}
                locked={offline || empty || denied || state === null}
                only={state?.only ?? null}
                onOnly={(only) => saveAgent(member, { only })}
                onPick={(choice) => saveAgent(member, { model: choice?.id ?? null })}
                errorText={(error) => formatMessage(agentModelErrorKey(error))}
              />
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function ModelRow({ testId, lead, name, hint, list, model, position, unset, unsetNote, warning, locked, only = null, onOnly, onPick, errorText }: {
  testId: string;
  lead?: ReactNode;
  name: string;
  hint: string | null;
  list: ProviderKeys;
  /** 고른 모델의 이름. `null`이면 고르지 않았다. */
  model: string | null;
  position?: number;
  /** 고르지 않았을 때의 말(「팀 기본 따라가기」). */
  unset: string;
  unsetNote?: string;
  warning: string | null;
  locked: boolean;
  /** 「이 모델로만 답하기」. `null`이면 이 서버에 없는 스위치다. */
  only?: boolean | null;
  onOnly?: (only: boolean) => Promise<void>;
  onPick: (choice: ModelChoice | null) => Promise<void>;
  errorText: (error: unknown) => string;
}) {
  const formatMessage = useFormatMessage();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const choices = modelChoices(formatMessage, list, model);
  const now = chosen(choices, model, position);
  const UNSET = "unset";

  async function save(send: () => Promise<void>) {
    if (saving) return;
    setSaving(true);
    setProblem(null);
    try {
      await send();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  const note = problem ?? now?.blocked ?? warning;
  return (
    <li className="team-model" data-testid={testId}>
      <div className="team-model-who">
        {lead}
        <span className="flex min-w-0 flex-col">
          <b id={`${id}-name`} className="break-keep text-body font-semibold text-ink wrap-anywhere">{name}</b>
          {hint && <span className="break-keep text-meta text-ink-muted">{hint}</span>}
        </span>
      </div>
      <div className="team-model-pick">
        <Picker
          open={open && !locked}
          onOpenChange={(next) => setOpen(next && !locked && !saving)}
          align="end"
          label={formatMessage("aiHub.keyList.pickModel")}
          value={[now?.key ?? UNSET]}
          items={[
            { id: UNSET, label: unset, ...(unsetNote ? { note: unsetNote } : {}) },
            ...choices.map((choice) => ({
              id: choice.key,
              label: choice.label,
              ...(choice.note ? { note: choice.note } : {}),
              ...(choice.group ? { group: choice.group } : {}),
              ...(choice.blocked ? { locked: choice.blocked } : {}),
            })),
          ]}
          onPick={(key) => void save(() => onPick(choices.find((choice) => choice.key === key) ?? null))}
          foot={
            only !== null && onOnly ? (
              <div className="flex min-w-0 items-center gap-3 border-t border-line px-3 py-2">
                <span className="flex min-w-0 flex-1 flex-col">
                  <b id={`${id}-only`} className="break-keep text-label font-semibold text-ink">{formatMessage("aiHub.keyList.only")}</b>
                  <span id={`${id}-only-hint`} className="break-keep text-meta text-ink-muted">{formatMessage("aiHub.keyList.onlyHint")}</span>
                </span>
                <Switch checked={only} onCheckedChange={(next) => void save(() => onOnly(next))} labelledBy={`${id}-only`} describedBy={`${id}-only-hint`} testId={`${testId}-only`} />
              </div>
            ) : undefined
          }
          trigger={
            <ListboxTrigger
              open={open}
              displayText={now?.label ?? unset}
              hasValue
              aria-labelledby={`${id}-name ${id}-value`}
              aria-describedby={note ? `${id}-note` : undefined}
              aria-disabled={locked || undefined}
              aria-busy={saving || undefined}
              data-testid={`${testId}-pick`}
            />
          }
        />
        <span id={`${id}-value`} className="sr-only">{now?.label ?? unset}</span>
        {note && (
          <span id={`${id}-note`} role={problem ? "alert" : undefined} className={problem ? "break-keep text-meta text-danger" : "break-keep text-meta text-warn"} data-testid={`${testId}-note`}>
            {note}
          </span>
        )}
      </div>
    </li>
  );
}
