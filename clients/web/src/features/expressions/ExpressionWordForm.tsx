import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { Channel, Message } from "@momo/core/lib/api";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { upsertChannel } from "@momo/core/features/directory/model";
import { buildMakeRequest, MAKE_DEFAULT_SIZE, MOTION_PRESETS, STILL_MOTION, type MotionChoice } from "@momo/core/features/expressions/make";
import { AI_SETTINGS_PATH } from "@momo/core/features/expressions/photo";
import { expressionTagsForName } from "@momo/core/features/expressions/suggestMeaning";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { Select } from "@/design/ui/select";
import { BlockedReason } from "@/features/common/BlockedReason";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { EmptyInvite, Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useExpressions } from "./context";
import { MakeStepError, makeFailureKey, resumeAttempt, runMakeAttempt, wordsRefusedIn, type MakeAttempt } from "./makeFlow";
import type { MakeAsk } from "./makeAsks";
import { useMakeAgents } from "./useMakeAgents";

// =============================================================================
// 찾는 이모티콘이 없을 때 그 말로 바로 만드는 양식 (#8136, 시안 「없을 때」). 이름 · 움직임 하나 · 꼬리표를 보고 「부탁하기」를 누른다.
//
// 누르기 전에는 쓰던 글이 나가지 않고, 나가는 것은 이 칸에 보이는 것뿐이다(`buildMakeRequest`). 보내는 길은 사진 양식과 같은 `makeFlow`다.
// 보낸 뒤에는 쓰던 자리에 남는다: 결과는 `onAsked`를 받은 입력창 위로 돌아온다(`ComposerMakeAsk`).
// =============================================================================

/** 표시 이름의 한도(ADR-0218 부록 B). */
const NAME_MAX = 40;
const CHOICES: readonly { id: MotionChoice; labelKey: PlainMessageKey }[] = [...MOTION_PRESETS, STILL_MOTION];

export function ExpressionWordForm({ word, onPhoto, onAsked, onClose }: {
  word: string;
  /** 사진으로 만드는 양식으로 간다. */
  onPhoto: () => void;
  onAsked: (ask: MakeAsk) => void;
  onClose?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const client = useQueryClient();
  const { store, offline } = useExpressions();
  const { roster, agents, agent, agentId, setAgentId, retry } = useMakeAgents();
  const uid = useId();
  const ids = { name: `${uid}-name`, nameLine: `${uid}-name-line`, agent: `${uid}-agent`, offline: `${uid}-offline` };
  const [name, setName] = useState(word);
  const [tags, setTags] = useState(() => expressionTagsForName(word));
  const [motion, setMotion] = useState<MotionChoice>(MOTION_PRESETS[0].id);
  const [invalid, setInvalid] = useState<PlainMessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainMessageKey | null>(null);
  const [refused, setRefused] = useState(() => store !== null && wordsRefusedIn(store.workspaceId));
  const lock = useRef(false);
  const alive = useRef(true);
  const attempt = useRef<MakeAttempt | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const agentRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  if (!store) return null;

  function sent({ channel, message }: { channel: Channel; message: Message }, label: string, agentName: string, body: string) {
    client.setQueryData<Channel[]>(["channels", store!.workspaceId], (current) => current ? upsertChannel(current, channel) : [channel]);
    void client.invalidateQueries({ queryKey: ["channels", store!.workspaceId] });
    onAsked({ messageId: message.id, seq: message.seq, channelId: channel.id, agentId, agentName, name: label, body });
    onClose?.();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    // 이 양식은 컴포저 폼의 React 자손일 수 있다(포털 이벤트는 React 트리로 오른다).
    event.stopPropagation();
    if (!store || lock.current || offline) return;
    const label = name.trim();
    if (label === "") { setInvalid("expressions.make.nameMissing"); nameRef.current?.focus(); return; }
    if (agent === null) { setInvalid("expressions.make.agentMissing"); agentRef.current?.focus(); return; }
    lock.current = true; setBusy(true); setInvalid(null); setError(null);
    const still = motion === STILL_MOTION.id;
    const body = buildMakeRequest({ photo: false, name: label, tags, presets: still ? [] : [motion], still, size: MAKE_DEFAULT_SIZE });
    const current = resumeAttempt(attempt.current, { agentId, file: null, body });
    attempt.current = current;
    try {
      // 보내기 전에 창을 닫으면 보내지 않는다. 이미 보낸 것은 창이 닫혀도 입력창 위에서 결과를 본다.
      const outcome = await runMakeAttempt(store.workspaceId, current, { step: () => {}, uploading: () => {}, cancelled: () => !alive.current });
      if (outcome !== "cancelled") sent(outcome, label, agent.displayName, body);
    } catch (cause) {
      if (!alive.current) return;
      if (wordsRefusedIn(store.workspaceId)) setRefused(true);
      else setError(makeFailureKey(cause instanceof MakeStepError ? cause.step : "send", cause instanceof MakeStepError ? cause.cause : cause));
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }

  if (refused) return <EmptyInvite headline={formatMessage("expressions.make.wordsUnsupported")} className="px-0 py-3" testId="expression-word-refused" actions={<Button type="button" variant="secondary" onClick={onPhoto}>{formatMessage("expressions.make.withPhoto")}</Button>} />;
  if (roster.kind === "loading") return <Skeleton ready={false} rows={4} />;
  if (roster.kind === "error") return <LoadFailureNote titleKey={CONNECTION_KEYS.loadAgentRosterTitle} cause={loadCauseOf(roster.error)} onRetry={retry} separator={false} className="px-0" testId="expression-word-roster-error" />;
  if (agents.length === 0) return <EmptyInvite headline={formatMessage("expressions.make.noPictureAgent")} detail={formatMessage("expressions.make.noPictureAgentDetail")} className="px-0 py-3" testId="expression-word-no-agent" actions={<Button type="button" variant="secondary" onClick={() => { navigate(AI_SETTINGS_PATH); onClose?.(); }}>{formatMessage("expressions.photo.noModelManage")}</Button>} />;

  return <form className="flex min-h-0 flex-col gap-3 overflow-y-auto" aria-label={formatMessage("expressions.make.word", { word })} noValidate data-testid="expression-word-form" onSubmit={(event) => void submit(event)}>
    <div className="flex flex-col gap-1">
      <label htmlFor={ids.name} className="text-meta text-ink-muted">{formatMessage("expressions.make.name")}</label>
      <Input ref={nameRef} id={ids.name} value={name} maxLength={NAME_MAX} disabled={busy} aria-invalid={invalid === "expressions.make.nameMissing" ? true : undefined} aria-describedby={ids.nameLine}
        onChange={(event) => { setName(event.target.value); setInvalid(null); }}
        onBlur={() => { if (name.trim() !== "" && name.trim() !== tags[0]) setTags(expressionTagsForName(name)); }} data-testid="expression-word-name" />
    </div>
    <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
      <legend className="p-0 text-meta text-ink-muted">{formatMessage("expressions.make.motion")}</legend>
      <div className="flex flex-wrap gap-2">
        {CHOICES.map((choice) => <Button key={choice.id} type="button" size="sm" variant={choice.id === motion ? "default" : "secondary"} aria-pressed={choice.id === motion} disabled={busy} onClick={() => setMotion(choice.id)}>{formatMessage(choice.labelKey)}</Button>)}
      </div>
    </fieldset>
    {tags.length > 0 && <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
      <legend className="p-0 text-meta text-ink-muted">{formatMessage("expressions.make.tags")}</legend>
      <div className="flex flex-wrap gap-2">
        {tags.map((tag) => <Button key={tag} type="button" size="sm" variant="secondary" aria-label={formatMessage("expressions.make.tagRemove", { tag })} disabled={busy} onClick={() => setTags((items) => items.filter((item) => item !== tag))}>{tag}<X className="size-3" aria-hidden="true" /></Button>)}
      </div>
    </fieldset>}
    {agents.length > 1 && <div className="flex flex-col gap-1">
      <label htmlFor={ids.agent} className="text-meta text-ink-muted">{formatMessage("expressions.make.agent")}</label>
      <Select ref={agentRef} id={ids.agent} value={agentId} disabled={busy} aria-invalid={invalid === "expressions.make.agentMissing" ? true : undefined} onChange={(event) => { setAgentId(event.target.value); setInvalid(null); }} data-testid="expression-word-agent">
        <option value="">{formatMessage("expressions.make.agentPlaceholder")}</option>
        {agents.map((entry) => <option key={entry.id} value={entry.id}>{entry.displayName}</option>)}
      </Select>
    </div>}
    <p id={ids.nameLine} role="alert" className={cn("break-keep text-meta text-danger", invalid === null && error === null && "sr-only")} data-testid="expression-word-error">{invalid !== null ? formatMessage(invalid) : error !== null ? formatMessage(error) : ""}</p>
    {offline && <p id={ids.offline} role="status" className="break-keep text-meta text-ink-muted"><BlockedReason frame="sendRequestLater" /></p>}
    <Button type="submit" className="self-end" disabled={offline} busy={busy} aria-describedby={offline ? ids.offline : undefined} data-testid="expression-word-submit">{busy ? formatMessage("expressions.make.sending") : agent === null ? formatMessage("expressions.make.askAnyone") : formatMessage("expressions.make.ask", { agent: agent.displayName })}</Button>
  </form>;
}
