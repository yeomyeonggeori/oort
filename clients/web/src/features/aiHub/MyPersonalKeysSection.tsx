import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@momo/core/lib/api";
import { Bot, KeyRound, Tag, User } from "lucide-react";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { StatusChip } from "@/design/ui/status-chip";
import { Input } from "@/design/ui/input";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFacts,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  DialogNote,
  type DialogFactItem,
} from "@/design/ui/dialog";
import { cn } from "@/design/lib/cn";
import { useSession } from "@/app/session";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { AI_PILL_CHIP_TONE } from "./tools/toolCardTone";
import { rosterQueryKey, useDirectory } from "@/features/workspace/useWorkspace";
import {
  createPersonalKeyAgent,
  isPersonalKeyForbidden,
  listMyPersonalKeys,
  PERSONAL_KEY_AGENT_DIALOG_KEYS as AGENT_KEYS,
  PERSONAL_KEY_MINE_KEYS as KEYS,
  PERSONAL_KEY_MODEL_PLACEHOLDER_KEYS,
  PERSONAL_KEY_STATUS_KEYS,
  PERSONAL_KEYS_OPERATOR_KEYS,
  personalAgentDefaults,
  personalAgentHandleValid,
  personalKeyAgentCreated,
  personalKeyErrorKey,
  personalKeyHasAgent,
  personalKeyIssuedOn,
  personalKeyRevokeBody,
  personalKeyRevokeTitle,
  personalKeyRevokedAt,
  revokePersonalKey,
  type PersonalKey,
} from "@momo/core/features/ai/personalKeys";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { companyOfKey, keyDate, personalKeysQueryKey, personalKeysQueryPrefix } from "./personalKeysShared";
import { PersonalKeyRevokeDialog } from "./PersonalKeyRevokeDialog";

// =============================================================================
// 「받은 개인 키」 (#3469). AI › 내 AI 계정 아래. 운영자가 나에게 발급한 키만 보인다
// (`GET …/personal-keys/mine`: 서버가 보는 사람을 정한다). 줄마다 「이 키로 에이전트
// 만들기」(내 전용 에이전트, 한 사람에 하나)와 「회수」(내 키는 내가 회수할 수 있다).
// 키 값은 어디에도 없다: 이 화면은 값을 받지도 보여 주지도 않는다.
// =============================================================================

const PERSONAL_AGENT_FORM_ID = "ai-my-personal-agent-form";

type CreatingKeySeed = Pick<PersonalKey, "id" | "format" | "label">;

export function MyPersonalKeysSection({ offline }: { offline: boolean }) {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const keys = useQuery({
    queryKey: personalKeysQueryKey(workspaceId, "mine"),
    queryFn: () => listMyPersonalKeys(workspaceId),
    retry: false,
  });
  const directory = useDirectory(workspaceId);
  const myAgent =
    (directory.data ?? []).find(
      (member) =>
        member.kind === "agent" &&
        member.brain === "personal_key" &&
        member.ownerHumanId?.toLowerCase() === session.member.id.toLowerCase()
    ) ?? null;

  const [creating, setCreating] = useState<CreatingKeySeed | null>(null);
  const [revoking, setRevoking] = useState<PersonalKey | null>(null);
  const [createdHandle, setCreatedHandle] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  const revoke = useMutation({
    mutationFn: (keyId: string) => revokePersonalKey(workspaceId, keyId),
    onSuccess: () => {
      setRevoking(null);
      void client.invalidateQueries({ queryKey: personalKeysQueryPrefix(workspaceId) });
    },
    onError: (error) => {
      if (!(error instanceof ApiError)) void client.invalidateQueries({ queryKey: personalKeysQueryPrefix(workspaceId) });
    },
  });

  const list = keys.data ?? [];
  const latestCreating = creating ? (list.find((item) => item.id === creating.id) ?? null) : null;
  const creatingKey = latestCreating ?? creating;
  const creatingStatus = latestCreating?.status ?? null;
  const createdMsg = createdHandle ? personalKeyAgentCreated(createdHandle) : null;
  const revokeTitleRef = revoking
    ? personalKeyRevokeTitle(session.member.displayName, companyOfKey(revoking))
    : null;
  const revokeBodyRef = revoking ? personalKeyRevokeBody(session.member.displayName) : null;
  return (
    // 「받은 개인 키」 카드(시안 10 H8): 카드 머리 · 「나만」 칩 · 한 줄 설명. 키 줄 사이만 옅은 선이다.
    <Card
      role="region"
      aria-labelledby="ai-my-personal-keys-title"
      className="flex min-w-0 flex-col gap-admin-card-gap p-card"
      data-testid="ai-my-personal-keys"
    >
      <CardHead
        icon={<KeyRound aria-hidden="true" />}
        iconTone="agent"
        as="h3"
        titleId="ai-my-personal-keys-title"
        title={formatMessage(KEYS.heading)}
        chip={
          <StatusChip tone="agent" testId="ai-my-personal-keys-scope">
            {formatMessage(KEYS.scope)}
          </StatusChip>
        }
      />
      <p className="max-w-2xl break-keep text-label text-ink-muted">{formatMessage(KEYS.body)}</p>
      {createdMsg && (
        <p className="break-keep pt-2 text-meta text-ink" role="status" data-testid="ai-my-personal-keys-created">
          {formatMessage(createdMsg.key, createdMsg.values)}
        </p>
      )}
      {keys.isPending ? (
        <Skeleton ready={false} rows={1} className="py-3" />
      ) : keys.isError && isPersonalKeyForbidden(keys.error) ? (
        <p className="break-keep px-2 py-3 text-body text-ink-muted" role="status" data-testid="ai-my-personal-keys-forbidden">
          {formatMessage(KEYS.notMember)}
        </p>
      ) : keys.isError ? (
        <InlineBanner
          message={formatMessage(KEYS.loadFailed)}
          actionLabel={formatMessage(KEYS.retry)}
          onAction={() => void keys.refetch()}
          testId="ai-my-personal-keys-error"
        />
      ) : list.length === 0 ? (
        <p className="px-2 py-3 text-body text-ink-muted" data-testid="ai-my-personal-keys-empty">
          {formatMessage(KEYS.empty)}
        </p>
      ) : (
        <ul
          className="flex min-w-0 flex-col divide-y divide-line"
          aria-label={formatMessage(KEYS.heading)}
          data-testid="ai-my-personal-keys-list"
        >
          {list.map((key) => {
            const dateRef =
              key.revokedAtMs !== null
                ? personalKeyRevokedAt(keyDate(key.revokedAtMs, formatMessage))
                : personalKeyIssuedOn(keyDate(key.issuedAtMs, formatMessage));
            const agentRef = myAgent?.handle ? personalKeyHasAgent(myAgent.handle) : null;
            return (
              <li
                key={key.id}
                className="flex min-w-0 flex-col gap-2 py-3"
                data-testid="ai-my-personal-key-row"
                data-status={key.status}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="text-body font-semibold text-ink">{companyOfKey(key)}</span>
                  <StatusChip
                    tone={AI_PILL_CHIP_TONE[key.status === "active" ? "ok" : "mute"]}
                    data-tone={key.status === "active" ? "ok" : "mute"}
                  >
                    {formatMessage(PERSONAL_KEY_STATUS_KEYS[key.status])}
                  </StatusChip>
                  <span className="text-meta text-ink-muted">
                    {formatMessage(dateRef.key, dateRef.values)}
                  </span>
                </div>
                {key.label && <span className="break-keep text-meta text-ink-muted [overflow-wrap:anywhere]">{key.label}</span>}
                {key.status === "active" && (
                  <div className="flex flex-wrap items-center gap-2">
                    {myAgent ? (
                      <span className="break-keep text-meta text-ink-muted" data-testid="ai-my-personal-key-agent">
                        {agentRef
                          ? formatMessage(agentRef.key, agentRef.values)
                          : formatMessage(KEYS.hasAgentUnnamed)}
                      </span>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        aria-haspopup="dialog"
                        className={cn("tap-target", offline && "opacity-50 hover:opacity-50")}
                        aria-disabled={offline || undefined}
                        onClick={(event) => {
                          if (offline) return;
                          opener.current = event.currentTarget;
                          setCreating({ id: key.id, format: key.format, label: key.label });
                        }}
                        data-testid="ai-my-personal-key-create-agent"
                      >
                        {formatMessage(KEYS.createAgent)}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-haspopup="dialog"
                      className="tap-target bg-surface text-danger shadow-sm"
                      onClick={(event) => {
                        opener.current = event.currentTarget;
                        revoke.reset();
                        setRevoking(key);
                      }}
                      data-testid="ai-my-personal-key-revoke"
                    >
                      {formatMessage(KEYS.revoke)}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={creatingKey !== null} onOpenChange={(open) => !open && setCreating(null)}>
        {creatingKey && (
          <DialogContent opener={opener.current} data-testid="ai-my-personal-agent-dialog">
            <AgentForm
              key={creatingKey.id}
              keyRow={creatingKey}
              keyStatus={creatingStatus}
              memberName={session.member.displayName}
              memberHandle={session.member.handle}
              workspaceId={workspaceId}
              offline={offline}
              onClose={() => setCreating(null)}
              onCreated={(handle) => {
                setCreatedHandle(handle);
                setCreating(null);
                void client.invalidateQueries({ queryKey: personalKeysQueryPrefix(workspaceId) });
                void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
              }}
            />
          </DialogContent>
        )}
      </Dialog>
      <PersonalKeyRevokeDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        opener={opener}
        title={revokeTitleRef ? formatMessage(revokeTitleRef.key, revokeTitleRef.values) : ""}
        body={revokeBodyRef ? formatMessage(revokeBodyRef.key, revokeBodyRef.values) : ""}
        busy={revoke.isPending}
        offline={offline}
        error={revoke.isError ? formatMessage(personalKeyErrorKey(revoke.error, "revoke")) : null}
        onConfirm={() => {
          if (revoking && !revoke.isPending && !offline) revoke.mutate(revoking.id);
        }}
      />
    </Card>
  );
}

function AgentForm({
  keyRow,
  keyStatus,
  memberName,
  memberHandle,
  workspaceId,
  offline,
  onClose,
  onCreated,
}: {
  keyRow: CreatingKeySeed;
  keyStatus: PersonalKey["status"] | null;
  memberName: string;
  memberHandle: string;
  workspaceId: string;
  offline: boolean;
  onClose: () => void;
  onCreated: (handle: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const company = companyOfKey(keyRow);
  const initial = personalAgentDefaults({ memberName, memberHandle, company, format: keyRow.format });
  const [displayName, setDisplayName] = useState(initial.displayName);
  const [handle, setHandle] = useState(initial.handle);
  const [model, setModel] = useState("");
  const [attempted, setAttempted] = useState(false);
  const create = useMutation({
    mutationFn: (input: { displayName: string; handle: string; model: string }) =>
      createPersonalKeyAgent(workspaceId, keyRow.id, input),
    onSuccess: (agent) => onCreated(agent.handle),
    onError: (error) => {
      if (!(error instanceof ApiError)) void client.invalidateQueries({ queryKey: personalKeysQueryPrefix(workspaceId) });
    },
  });
  const nameBad = displayName.trim() === "";
  const handleBad = !personalAgentHandleValid(handle);
  const modelBad = model.trim() === "";
  const locked = offline || create.isPending;

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (locked || nameBad || handleBad || modelBad) return;
    create.mutate({ displayName: displayName.trim(), handle: handle.trim().toLowerCase(), model: model.trim() });
  }

  const keyFacts: DialogFactItem[] = [
    {
      key: "holder",
      icon: <User aria-hidden="true" />,
      label: formatMessage(PERSONAL_KEYS_OPERATOR_KEYS.columns.holder),
      value: memberName,
    },
    {
      key: "company",
      icon: <KeyRound aria-hidden="true" />,
      label: formatMessage(PERSONAL_KEYS_OPERATOR_KEYS.columns.company),
      value: company,
      chip:
        keyStatus !== null ? (
          <StatusChip
            tone={AI_PILL_CHIP_TONE[keyStatus === "active" ? "ok" : "mute"]}
            data-tone={keyStatus === "active" ? "ok" : "mute"}
            testId="ai-my-personal-agent-key-status"
          >
            {formatMessage(PERSONAL_KEY_STATUS_KEYS[keyStatus])}
          </StatusChip>
        ) : undefined,
    },
    ...(keyRow.label
      ? [
          {
            key: "label",
            icon: <Tag aria-hidden="true" />,
            label: formatMessage(PERSONAL_KEYS_OPERATOR_KEYS.form.label),
            value: keyRow.label,
          },
        ]
      : []),
  ];

  return (
    <>
      <DialogHeader
        icon={<Bot aria-hidden="true" />}
        iconTone="agent"
        title={formatMessage(AGENT_KEYS.title)}
        chip={
          <StatusChip tone="agent">
            {formatMessage(KEYS.scope)}
          </StatusChip>
        }
        description={formatMessage(AGENT_KEYS.body)}
      />
      <DialogBody>
        <DialogFacts data-testid="ai-my-personal-agent-facts" items={keyFacts} />
        <form
          id={PERSONAL_AGENT_FORM_ID}
          onSubmit={submit}
          noValidate
          className="flex min-w-0 flex-col gap-4"
          data-testid="ai-my-personal-agent-form"
        >
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="ai-my-personal-agent-name" className="text-meta font-semibold text-ink">
              {formatMessage(AGENT_KEYS.displayName)}
            </label>
            <Input
              id="ai-my-personal-agent-name"
              value={displayName}
              maxLength={100}
              autoComplete="off"
              onChange={(event) => setDisplayName(event.target.value)}
              aria-invalid={attempted && nameBad ? true : undefined}
              data-testid="ai-my-personal-agent-name"
            />
            {attempted && nameBad && (
              <p className="break-keep text-meta text-danger" role="alert">
                {formatMessage(AGENT_KEYS.nameRequired)}
              </p>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="ai-my-personal-agent-handle" className="text-meta font-semibold text-ink">
              {formatMessage(AGENT_KEYS.handle)}
            </label>
            <Input
              id="ai-my-personal-agent-handle"
              value={handle}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setHandle(event.target.value)}
              aria-invalid={attempted && handleBad ? true : undefined}
              data-testid="ai-my-personal-agent-handle"
            />
            {attempted && handleBad ? (
              <p className="break-keep text-meta text-danger" role="alert">
                {formatMessage(AGENT_KEYS.handleInvalid)}
              </p>
            ) : (
              <p className="break-keep text-meta text-ink-muted">{formatMessage(AGENT_KEYS.handleHint)}</p>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="ai-my-personal-agent-model" className="text-meta font-semibold text-ink">
              {formatMessage(AGENT_KEYS.model)}
            </label>
            <Input
              id="ai-my-personal-agent-model"
              value={model}
              autoComplete="off"
              spellCheck={false}
              placeholder={formatMessage(PERSONAL_KEY_MODEL_PLACEHOLDER_KEYS[keyRow.format])}
              onChange={(event) => setModel(event.target.value)}
              aria-invalid={attempted && modelBad ? true : undefined}
              data-testid="ai-my-personal-agent-model"
            />
            {attempted && modelBad ? (
              <p className="break-keep text-meta text-danger" role="alert">
                {formatMessage(AGENT_KEYS.modelRequired)}
              </p>
            ) : (
              <p className="break-keep text-meta text-ink-muted">{formatMessage(AGENT_KEYS.modelHint)}</p>
            )}
          </div>
          {create.isError && (
            <p className="break-keep text-meta text-danger" role="alert" data-testid="ai-my-personal-agent-error">
              {formatMessage(personalKeyErrorKey(create.error, "agent"))}
            </p>
          )}
        </form>
        {offline && (
          <DialogGroup divided={false}>
            <DialogNote kind="wait">{formatMessage(KEYS.offlineForm)}</DialogNote>
          </DialogGroup>
        )}
      </DialogBody>
      <DialogFooter
        cancelLabel={formatMessage(AGENT_KEYS.cancel)}
        onCancel={onClose}
        cancelTestId="ai-my-personal-agent-cancel"
      >
        <Button
          type="submit"
          form={PERSONAL_AGENT_FORM_ID}
          className={cn(offline && !create.isPending && "opacity-50 hover:opacity-50")}
          aria-disabled={locked || undefined}
          aria-busy={create.isPending || undefined}
          data-testid="ai-my-personal-agent-submit"
        >
          {formatMessage(create.isPending ? AGENT_KEYS.submitting : AGENT_KEYS.submit)}
        </Button>
      </DialogFooter>
    </>
  );
}
